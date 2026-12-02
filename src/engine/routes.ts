// 进路联锁引擎：进路定义校验、原子申请（同时设岔与授予车串通行）、
// 整路/分段释放（以整串最后一车清出为准）、取消语义、挂脱待重核与占用/持锁检查。
// 所有裁决先校验、后整体提交；失败不留下半条锁。
import {
  Cell,
  GameState,
  Level,
  RouteBlocker,
  RouteCellInspection,
  RouteGrant,
  RouteReleaseMode,
  RouteRecheck,
  RouteSpec,
  SwitchCell,
} from './types';
import { buildCellIndex, cellById, cellsConnected } from './grid';
import { buildChainGraph, Chain } from './chains';

export interface RoutePlanError {
  ok: false;
  code:
    | 'ROUTE_NOT_FOUND'
    | 'ROUTE_BAD_PATH'
    | 'ROUTE_DUP_GRANT'
    | 'ROUTE_CELL_OCCUPIED'
    | 'ROUTE_SWITCH_LOCKED'
    | 'ROUTE_RESOURCE_LOCKED'
    | 'ROUTE_NO_LOCO'
    | 'ROUTE_SWITCH_OCCUPIED';
  message: string;
  cellId?: string;
  vehicleId?: string;
  routeId?: string;
  blockers?: RouteBlocker[];
}

export interface RoutePlan {
  ok: true;
  spec: RouteSpec;
  chain: Chain;
  grant: RouteGrant;
  /** 需要实际扳动的道岔（当前岔位与要求不符且未被占用） */
  switchesToSet: { cell: SwitchCell; choice: 'A' | 'B' }[];
}

// ---------------- 进路定义静态校验 ----------------

/** 校验进路定义：入口在路径中、路径格存在、相邻接通且不重复；岔位要求指向道岔 */
export function validateRouteSpec(cells: Cell[], spec: RouteSpec): RoutePlanError | null {
  const index = buildCellIndex(cells);
  if (!spec.path || spec.path.length === 0) {
    return { ok: false, code: 'ROUTE_BAD_PATH', routeId: spec.id, message: `进路 ${spec.name} 没有连续格路径` };
  }
  if (new Set(spec.path).size !== spec.path.length) {
    return { ok: false, code: 'ROUTE_BAD_PATH', routeId: spec.id, message: `进路 ${spec.name} 的路径存在重复格：联锁进路每格至多出现一次` };
  }
  if (spec.entryCellId !== spec.path[0]) {
    return { ok: false, code: 'ROUTE_BAD_PATH', routeId: spec.id, cellId: spec.entryCellId, message: `进路 ${spec.name} 的入口必须是路径第 0 格` };
  }
  for (const cid of spec.path) {
    if (!cellById(cells, cid)) {
      return { ok: false, code: 'ROUTE_BAD_PATH', routeId: spec.id, cellId: cid, message: `进路 ${spec.name} 引用了不存在的轨道格 ${cid}` };
    }
  }
  for (let i = 0; i < spec.path.length - 1; i++) {
    const a = cellById(cells, spec.path[i])!;
    const b = cellById(cells, spec.path[i + 1])!;
    if (!cellsConnected(index, a, b)) {
      return { ok: false, code: 'ROUTE_BAD_PATH', routeId: spec.id, cellId: b.id, message: `进路 ${spec.name} 的路径在 ${a.id} → ${b.id} 之间不相邻接通，必须是连续格路径` };
    }
  }
  for (const req of spec.switchReqs) {
    const c = cellById(cells, req.cellId);
    if (!c || c.kind !== 'switch') {
      return { ok: false, code: 'ROUTE_BAD_PATH', routeId: spec.id, cellId: req.cellId, message: `进路 ${spec.name} 的岔位要求 ${req.cellId} 不是道岔格` };
    }
    if (!spec.path.includes(req.cellId)) {
      return { ok: false, code: 'ROUTE_BAD_PATH', routeId: spec.id, cellId: req.cellId, message: `进路 ${spec.name} 要求的道岔 ${req.cellId} 不在连续格路径内` };
    }
  }
  const resourceSet = new Set(spec.resources);
  for (const cid of spec.path) {
    if (!resourceSet.has(cid)) {
      return { ok: false, code: 'ROUTE_BAD_PATH', routeId: spec.id, cellId: cid, message: `进路 ${spec.name} 的冲突资源未覆盖路径格 ${cid}` };
    }
  }
  if (spec.segments) {
    const flat = spec.segments.flat();
    if (new Set(flat).size !== flat.length || flat.length !== spec.resources.length) {
      return { ok: false, code: 'ROUTE_BAD_PATH', routeId: spec.id, message: `进路 ${spec.name} 的资源段必须对全部冲突资源做不重不漏的划分` };
    }
  }
  return null;
}

/** 默认资源段：每个道岔格自成一段，其余普通格并入最近的道岔段；无道岔时整路一段 */
export function defaultSegments(spec: RouteSpec, cells: Cell[]): string[][] {
  if (spec.segments && spec.segments.length > 0) return spec.segments.map((g) => [...g]);
  const switchIdx: number[] = [];
  spec.path.forEach((cid, i) => {
    const c = cellById(cells, cid);
    if (c?.kind === 'switch') switchIdx.push(i);
  });
  if (switchIdx.length === 0) return [[...spec.resources]];
  // 以每个道岔为段锚点：道岔前的普通格归前一段，道岔后的普通格归该段直到下一道岔
  const groups: string[][] = [];
  for (let s = 0; s < switchIdx.length; s++) {
    const start = s === 0 ? 0 : switchIdx[s];
    const end = s + 1 < switchIdx.length ? switchIdx[s + 1] : spec.path.length;
    const group = spec.path.slice(start, end);
    groups.push(group.filter((cid) => spec.resources.includes(cid)));
  }
  // 合并去重保险
  const seen = new Set<string>();
  const out = groups.map((g) => g.filter((cid) => !seen.has(cid) && seen.add(cid)));
  const covered = new Set(out.flat());
  const tail = spec.resources.filter((r) => !covered.has(r));
  if (tail.length) out.push(tail);
  return out;
}

// ---------------- 资源锁查询 ----------------

export function resourceLockIndex(grants: RouteGrant[]): Map<string, RouteGrant[]> {
  const m = new Map<string, RouteGrant[]>();
  for (const g of grants) {
    g.segments.forEach((seg, i) => {
      if (g.segmentStatus[i] === 'cleared') return; // 已清出段不再持锁
      for (const r of seg) {
        const arr = m.get(r) ?? [];
        arr.push(g);
        m.set(r, arr);
      }
    });
  }
  return m;
}

export function locksOnCell(state: GameState, cellId: string): RouteGrant[] {
  return resourceLockIndex(state.routeGrants).get(cellId) ?? [];
}

// ---------------- 申请规划（只裁决，不提交） ----------------

/**
 * 原子申请进路：
 * - 路径全部格未被其他车占用（申请车串自身只允许占入口格）；
 * - 要求道岔岔位可设置（未被占用、未被他人锁）；
 * - 全部冲突资源未被其他进路锁定。
 * 全部满足才返回可提交规划；成功时同时设岔并授予指定车串通行，失败不留半条锁。
 */
export function planRouteRequest(
  state: GameState,
  level: Level,
  routeId: string,
  vehicleId: string,
  release: RouteReleaseMode,
): RoutePlan | RoutePlanError {
  const spec = level.routes.find((r) => r.id === routeId);
  if (!spec) {
    return { ok: false, code: 'ROUTE_NOT_FOUND', routeId, message: `进路 ${routeId} 不存在于当前工程` };
  }
  const specErr = validateRouteSpec(state.cells, spec);
  if (specErr) return specErr;

  const graph = buildChainGraph(state.vehicles, state.links);
  const chain = graph.chainOf.get(vehicleId);
  if (!chain) {
    return { ok: false, code: 'ROUTE_NO_LOCO', routeId, vehicleId, message: `找不到车辆 ${vehicleId} 所属车串，无法申请进路` };
  }
  if (!chain.loco) {
    return {
      ok: false,
      code: 'ROUTE_NO_LOCO',
      routeId,
      message: `车串（${chain.vehicles.map((v) => v.label).join('→')}）没有机车：静止货车链不能取得进路通行权，须先由机车挂接`,
    };
  }

  const existing = state.routeGrants.find((g) => g.routeId === routeId);
  if (existing) {
    // 待重核授权（含挂/脱钩导致身份变化）允许用一次全新申请取代；其余情形为重复申请
    if (!existing.recheck) {
      return {
        ok: false,
        code: 'ROUTE_DUP_GRANT',
        routeId,
        message: `进路 ${spec.name} 已被 ${existing.name}（授权车串 ${existing.chainSignature.length} 节）持有，取消或待其清出后再申请`,
      };
    }
  }

  const blockers: RouteBlocker[] = [];
  const ownIds = new Set(chain.ids);
  const occAt = (cid: string) => state.vehicles.filter((v) => v.cellId === cid);

  // 1) 路径占格：他车占用一律拒绝；本车串只允许占据自入口起的连续路径前缀（与路径相容）
  let prefixLen = 0;
  for (let i = 0; i < spec.path.length; i++) {
    const cid = spec.path[i];
    const occ = occAt(cid);
    const foreign = occ.filter((v) => !ownIds.has(v.id));
    if (foreign.length > 0) {
      blockers.push({
        kind: 'occupied',
        cellId: cid,
        vehicleId: foreign[0].id,
        message: `路径格 ${cid} 被其他车 ${foreign.map((v) => v.label).join('、')} 占用`,
      });
      continue;
    }
    const ownHere = occ.some((v) => ownIds.has(v.id));
    if (ownHere && i === prefixLen) {
      prefixLen = i + 1; // 连续前缀延伸
    } else if (ownHere) {
      blockers.push({
        kind: 'occupied',
        cellId: cid,
        vehicleId: occ[0].id,
        message: `起始占格不相容：本车串在非连续前缀的路径格 ${cid} 有车；自身占格只能是自入口 ${spec.entryCellId} 起的连续路径前缀`,
      });
    }
  }

  const lockIdx = resourceLockIndex(state.routeGrants.filter((g) => g !== existing));
  const switchesToSet: RoutePlan['switchesToSet'] = [];

  // 2) 道岔岔位可设置
  for (const req of spec.switchReqs) {
    const sw = cellById(state.cells, req.cellId) as SwitchCell;
    const otherLocks = (lockIdx.get(req.cellId) ?? []).filter((g) => g.routeId !== routeId);
    if (otherLocks.length > 0) {
      blockers.push({ kind: 'switch', cellId: sw.id, routeId: otherLocks[0].routeId, message: `道岔 ${sw.id} 已被进路 ${otherLocks[0].name} 锁定` });
      continue;
    }
    if (sw.choice !== req.choice) {
      const occ = occAt(sw.id);
      if (occ.length > 0) {
        blockers.push({
          kind: 'switch',
          cellId: sw.id,
          vehicleId: occ[0].id,
          message: `道岔 ${sw.id} 需扳到 ${req.choice}，但正被 ${occ.map((v) => v.label).join('、')} 占用，占用道岔禁止扳动`,
        });
      } else {
        switchesToSet.push({ cell: sw, choice: req.choice });
      }
    }
  }

  // 3) 冲突资源未锁
  for (const r of spec.resources) {
    const holders = (lockIdx.get(r) ?? []).filter((g) => g.routeId !== routeId);
    if (holders.length > 0) {
      blockers.push({ kind: 'resource', cellId: r, routeId: holders[0].routeId, message: `冲突资源 ${r} 已被进路 ${holders[0].name} 锁定` });
    }
  }

  if (blockers.length > 0) {
    const first = blockers[0];
    const code =
      first.kind === 'occupied'
        ? 'ROUTE_CELL_OCCUPIED'
        : first.kind === 'switch'
          ? first.message.includes('占用')
            ? 'ROUTE_SWITCH_OCCUPIED'
            : 'ROUTE_SWITCH_LOCKED'
          : 'ROUTE_RESOURCE_LOCKED';
    return {
      ok: false,
      code,
      routeId,
      cellId: first.cellId,
      vehicleId: first.vehicleId,
      blockers,
      message: `进路 ${spec.name} 申请被拒（原子失败，未设岔、未加锁）：${blockers.map((b) => b.message).join('；')}`,
    };
  }

  const segments = release === 'whole' ? [[...spec.resources]] : defaultSegments(spec, state.cells);
  const chainCellIds = new Set(chain.vehicles.map((v) => v.cellId));
  const segmentEntered = segments.map((seg) => seg.some((cid) => chainCellIds.has(cid)));
  const baselinePathCells = chain.vehicles.filter((v) => spec.path.includes(v.cellId)).map((v) => v.cellId);
  const grant: RouteGrant = {
    routeId: spec.id,
    name: spec.name,
    release,
    chainSignature: [...chain.ids],
    locoId: chain.loco?.id ?? null,
    entryCellId: spec.entryCellId,
    path: [...spec.path],
    switchReqs: spec.switchReqs.map((r) => ({ ...r })),
    resources: [...spec.resources],
    segments,
    segmentStatus: segments.map(() => 'held'),
    segmentEntered,
    baselinePathCells,
    entered: false, // 是否真正进入以授权后移动为准（越过基线），取消语义据此区分
    recheck: null,
    halted: false,
    grantedSeq: 0, // 由 dispatch 填序号
  };

  return { ok: true, spec, chain, grant, switchesToSet };
}

// ---------------- 移动后维护：进入标记 / 分段清出 / 整路释放 ----------------

/**
 * 每次成功移动后刷新授权：
 * - 车串任一车辆落在路径上即标记 entered；
 * - 分段释放：某段内全部资源都不再被本串车辆占用（以整串最后一车清出为准）才置 cleared 并放锁；
 * - 整路释放：唯一资源段在整串完全离开路径后清出，授权随即移除。
 */
export function refreshGrantsAfterMove(state: GameState): string[] {
  const released: string[] = [];
  const graph = buildChainGraph(state.vehicles, state.links);
  const keep: RouteGrant[] = [];

  for (const grant of state.routeGrants) {
    const chain = (grant.locoId ? graph.chainOf.get(grant.locoId) : null)
      ?? graph.chainOf.get(grant.chainSignature[0])
      ?? null;
    const chainVehIds = new Set(chain ? chain.ids : grant.chainSignature);
    const onPath = state.vehicles.filter((v) => chainVehIds.has(v.id) && grant.path.includes(v.cellId));
    // 真正进入：授权后移动到基线之外的路径格（仅停在入口/基线前缀不算进入）
    const baseline = new Set(grant.baselinePathCells);
    if (!grant.entered && onPath.some((v) => !baseline.has(v.cellId))) {
      grant.entered = true;
    }

    grant.segments.forEach((seg, i) => {
      if (grant.segmentStatus[i] === 'cleared') return;
      const occupiedNow = state.vehicles.some((v) => chainVehIds.has(v.id) && seg.includes(v.cellId));
      if (occupiedNow) {
        grant.segmentEntered[i] = true; // 整串（含最后一车）仍在本段，保持持锁
      } else if (grant.segmentEntered[i]) {
        // 曾进入且当前整串无车占用：以整串最后一车清出为准，本段放锁
        grant.segmentStatus[i] = 'cleared';
      }
    });

    const fullyLeft = onPath.length === 0 && grant.entered;
    if (fullyLeft) {
      released.push(grant.routeId);
      continue; // 整串完全离开：移除授权、释放全部锁
    }
    keep.push(grant);
  }
  state.routeGrants = keep;
  return released;
}

// ---------------- 移动守卫 ----------------

export interface MoveGuard {
  allowed: boolean;
  code?: string;
  message?: string;
  cellId?: string;
}

/** 带目标格的移动守卫（dispatch 在 planMove 成功后、提交前调用） */
export function guardMoveWithTarget(
  state: GameState,
  chain: Chain,
  targetCellId: string,
): MoveGuard {
  const ownIds = new Set(chain.ids);
  const ownGrantIds = new Set(
    state.routeGrants.filter((g) => g.chainSignature.some((id) => chain.ids.includes(id))).map((g) => g.routeId),
  );

  // 通用资源锁：目标格被「非本车串持有」的进路锁锁定时，任何车串都不得进入
  const lockIdx = resourceLockIndex(state.routeGrants);
  const foreignHolders = (lockIdx.get(targetCellId) ?? []).filter((h) => !ownGrantIds.has(h.routeId));
  if (foreignHolders.length > 0) {
    return {
      allowed: false,
      code: 'ROUTE_RESOURCE_LOCKED',
      cellId: targetCellId,
      message: `目标格 ${targetCellId} 被进路 ${foreignHolders[0].name} 联锁锁定：竞争中不能沿用旧进路，须等其放锁或重新申请`,
    };
  }

  const grants = state.routeGrants.filter((g) => ownGrantIds.has(g.routeId));
  if (grants.length === 0) return { allowed: true };

  for (const g of grants) {
    if (g.recheck) {
      return { allowed: false, code: 'ROUTE_RECHECK_PENDING', cellId: g.entryCellId, message: `进路 ${g.name} 待重核，须重新申请后推进` };
    }
    if (g.halted) {
      return { allowed: false, code: 'ROUTE_HALTED', cellId: g.entryCellId, message: `进路 ${g.name} 已取消挂起，停止继续推进` };
    }

    const targetOnPath = g.path.includes(targetCellId);
    // 当前是否已占用进路路径（含授权时即停在入口/连续前缀的情形）
    const onPathNow = state.vehicles.some((v) => ownIds.has(v.id) && g.path.includes(v.cellId));

    if (targetOnPath) {
      if (!onPathNow) {
        // 从路径外首次进入：只能经入口格，不能从路径中部切入
        if (targetCellId !== g.entryCellId) {
          return {
            allowed: false,
            code: 'ROUTE_ENTRY_MISMATCH',
            cellId: targetCellId,
            message: `进路 ${g.name} 首次进入必须经入口格 ${g.entryCellId}，不能从路径中部 ${targetCellId} 切入；请先把车串退到入口外或重新申请`,
          };
        }
      } else {
        // 已在路径上：已清出段必在车串后方（段只可能先占用后清出），进入它即倒退，须重新申请
        const segIdx = g.segments.findIndex((seg) => seg.includes(targetCellId));
        if (segIdx >= 0 && g.segmentStatus[segIdx] === 'cleared') {
          return {
            allowed: false,
            code: 'ROUTE_ENTRY_MISMATCH',
            cellId: targetCellId,
            message: `目标格 ${targetCellId} 所属资源段已清出放锁：倒退回已释放区之前须重新申请进路，不能继续使用旧授权`,
          };
        }
      }
    } else if (onPathNow && !onAnyPathExitAllowed(state, g, chain, targetCellId)) {
      return {
        allowed: false,
        code: 'ROUTE_ENTRY_MISMATCH',
        cellId: targetCellId,
        message: `进路 ${g.name} 授权范围内的车串不能切到路径外格 ${targetCellId}；沿路径行驶或重新申请`,
      };
    }
  }
  return { allowed: true };
}

/** 已进入车串离开路径只允许沿路径端点外的自然延伸（整串正在退出），禁止中部切走 */
function onAnyPathExitAllowed(state: GameState, g: RouteGrant, chain: Chain, targetCellId: string): boolean {
  const ownIds = new Set(chain.ids);
  const leadVehicles = [chain.vehicles[0], chain.vehicles[chain.vehicles.length - 1]];
  // 只有车串端部当前落在路径首/末格时，向路径外移动才算合法退出
  for (const lead of leadVehicles) {
    if (!g.path.includes(lead.cellId)) continue;
    const atPathEnd = lead.cellId === g.path[0] || lead.cellId === g.path[g.path.length - 1];
    if (!atPathEnd) continue;
    const target = cellById(state.cells, targetCellId);
    const from = cellById(state.cells, lead.cellId);
    if (target && from) {
      const index = buildCellIndex(state.cells);
      if (cellsConnected(index, from, target)) return true;
    }
  }
  // 车串已完全不在本路径（正在其他授权下行驶）也放行
  if (!state.vehicles.some((v) => ownIds.has(v.id) && g.path.includes(v.cellId))) return true;
  return false;
}

// ---------------- 道岔操纵守卫 ----------------

export function guardSwitch(state: GameState, cellId: string): MoveGuard {
  const holders = locksOnCell(state, cellId);
  if (holders.length > 0) {
    return {
      allowed: false,
      code: 'ROUTE_SWITCH_LOCKED',
      cellId,
      message: `道岔 ${cellId} 已被进路 ${holders.map((h) => h.name).join('、')} 联锁锁定：列车完全离开并放锁前禁止扳动（占用道岔一律禁切）`,
    };
  }
  return { allowed: true };
}

// ---------------- 挂接 / 脱钩后的身份处理 ----------------

/** 挂接成功后：涉及车串持有的全部进路进入待重核 */
export function markRecheckOnCouple(state: GameState, a: string, b: string, seq: number): void {
  const graph = buildChainGraph(state.vehicles, state.links);
  const merged = graph.chainOf.get(a);
  const mergedIds = merged ? merged.ids : [a, b];
  const detail = `挂接后车串变为 ${mergedIds.length} 节（${merged?.vehicles.map((v) => v.label).join('→') ?? ''}），原进路授权暂停，重新申请方可继续`;
  for (const g of state.routeGrants) {
    if (g.chainSignature.includes(a) || g.chainSignature.includes(b)) {
      g.recheck = { reason: 'couple', currentSignature: [...mergedIds], sinceSeq: seq, detail } satisfies RouteRecheck;
      g.chainSignature = [...mergedIds];
      if (merged?.loco) g.locoId = merged.loco.id;
    }
  }
}

/**
 * 脱钩成功后：
 * - 机车侧车串的进路进入待重核（身份已变），锁保留至重核/取消/清出；
 * - 两侧都无机车，或授权主体落入分离出的无机车货车链时，撤销授权并放锁；
 * - 分离出的无机车货车链不自动获得任何通行权。
 */
export function handleUncouple(state: GameState, linkA: string, linkB: string, seq: number): string[] {
  const graph = buildChainGraph(state.vehicles, state.links);
  const sideA = graph.chainOf.get(linkA);
  const sideB = graph.chainOf.get(linkB);
  const revoked: string[] = [];
  const keep: RouteGrant[] = [];

  for (const g of state.routeGrants) {
    const touchesA = g.chainSignature.includes(linkA);
    const touchesB = g.chainSignature.includes(linkB);
    if (!touchesA && !touchesB) {
      keep.push(g);
      continue;
    }
    const locoSide = sideA?.loco ? sideA : sideB?.loco ? sideB : null;
    if (!locoSide) {
      // 两侧都无机车：授权不再有合法主体，撤销
      revoked.push(g.routeId);
      continue;
    }
    // 若授权机车锚点已不在任何含机车的车串（主体落入无机车分离链），撤销
    if (g.locoId && !locoSide.ids.includes(g.locoId)) {
      revoked.push(g.routeId);
      continue;
    }
    const detached = locoSide === sideA ? sideB : sideA;
    const detail =
      `脱钩后机车侧车串变为 ${locoSide.ids.length} 节（${locoSide.vehicles.map((v) => v.label).join('→')}）` +
      (detached ? `；分离出的 ${detached.ids.length} 节${detached.loco ? '' : '无机车'}货车链不自动继承通行权` : '') +
      '，本进路须重新申请';
    g.recheck = { reason: 'uncouple', currentSignature: [...locoSide.ids], sinceSeq: seq, detail };
    g.chainSignature = [...locoSide.ids];
    g.locoId = locoSide.loco?.id ?? g.locoId;
    g.halted = false;
    keep.push(g);
  }
  state.routeGrants = keep;
  return revoked;
}

// ---------------- 取消 ----------------

/** 未进入进路的取消直接释放全部锁；已进入的取消仅停止推进，锁保持至清出 */
export function cancelGrant(state: GameState, routeId: string): { removed: boolean; grant?: RouteGrant } {
  const idx = state.routeGrants.findIndex((g) => g.routeId === routeId);
  if (idx < 0) return { removed: false };
  const grant = state.routeGrants[idx];
  if (!grant.entered) {
    state.routeGrants.splice(idx, 1);
    return { removed: true, grant };
  }
  grant.halted = true;
  return { removed: false, grant };
}

// ---------------- 检查视图 ----------------

/** 进路逐格检查：谁占用、谁持锁、哪个段已清及阻塞原因（申请前/持有中均可查看） */
export function inspectRoute(state: GameState, level: Level, routeId: string): {
  spec: RouteSpec;
  cells: RouteCellInspection[];
  blockers: RouteBlocker[];
  grant: RouteGrant | null;
} | null {
  const spec = level.routes.find((r) => r.id === routeId);
  if (!spec) return null;
  const lockIdx = resourceLockIndex(state.routeGrants);
  const segments = defaultSegments(spec, state.cells);
  const grant = state.routeGrants.find((g) => g.routeId === routeId) ?? null;

  const cells: RouteCellInspection[] = spec.path.map((cid) => {
    const segIdx = grant ? grant.segments.findIndex((seg) => seg.includes(cid)) : segments.findIndex((seg) => seg.includes(cid));
    return {
      cellId: cid,
      occupantVehicleIds: state.vehicles.filter((v) => v.cellId === cid).map((v) => v.id),
      heldByRouteIds: (lockIdx.get(cid) ?? []).map((g) => g.routeId),
      segmentIndex: segIdx >= 0 ? segIdx : null,
      segmentCleared: grant && segIdx >= 0 ? grant.segmentStatus[segIdx] === 'cleared' : null,
    };
  });

  const blockers: RouteBlocker[] = [];
  const ownChain = grant ? buildChainGraph(state.vehicles, state.links).chainOf.get(grant.locoId ?? grant.chainSignature[0]) : null;
  const ownIds = new Set(ownChain?.ids ?? []);
  for (const cid of spec.path) {
    const foreign = state.vehicles.filter((v) => v.cellId === cid && !ownIds.has(v.id));
    if (foreign.length) blockers.push({ kind: 'occupied', cellId: cid, vehicleId: foreign[0].id, message: `${cid} 被 ${foreign.map((v) => v.label).join('、')} 占用` });
    const holders = (lockIdx.get(cid) ?? []).filter((g) => g.routeId !== routeId);
    if (holders.length) blockers.push({ kind: 'resource', cellId: cid, routeId: holders[0].routeId, message: `${cid} 资源被进路 ${holders[0].name} 锁定` });
  }
  return { spec, cells, blockers, grant };
}
