// 纯函数调车引擎：所有裁决先校验、后整体提交；动画只渲染已裁决的一步。
import {
  Action,
  Cell,
  Dir,
  GameState,
  Level,
  Link,
  LogEntry,
  MoveAnim,
  MoveEnd,
  Rejection,
  Vehicle,
} from './types';
import {
  activeBranch,
  buildCellIndex,
  cellById,
  cellsConnected,
  geometricConnection,
  resolveExit,
} from './grid';
import { buildChainGraph, Chain } from './chains';
import { evaluateGoals } from './goals';
import { DIR_LABEL, dirBetween, opposite } from './types';
import {
  cancelGrant,
  guardMoveWithTarget,
  guardSwitch,
  handleUncouple,
  markRecheckOnCouple,
  planRouteRequest,
  refreshGrantsAfterMove,
} from './routes';

let uidCounter = 0;
export function uid(prefix: string): string {
  uidCounter += 1;
  return `${prefix}-${Date.now().toString(36)}-${uidCounter}-${Math.random().toString(36).slice(2, 7)}`;
}

export function createGame(level: Level): GameState {
  return {
    levelId: level.id,
    cells: structuredClone(level.cells),
    vehicles: structuredClone(level.vehicles),
    links: structuredClone(level.links),
    seq: 0,
    log: [
      {
        seq: 0,
        ok: true,
        action: '载入关卡',
        message: `已载入「${level.name}」：${level.vehicles.length} 辆车、${level.cells.length} 个轨道格。`,
        time: Date.now(),
      },
    ],
    lastError: null,
    lastMove: null,
    won: false,
    routeGrants: [],
    routeReceiptSeq: 0,
  };
}

/** 兼容旧存档：补齐进路联锁运行态字段（老版本 IndexedDB session 没有这两项） */
export function ensureRouteState(s: GameState): GameState {
  if (!Array.isArray(s.routeGrants)) s.routeGrants = [];
  if (typeof s.routeReceiptSeq !== 'number') s.routeReceiptSeq = 0;
  return s;
}

export function actionLabel(a: Action): string {
  switch (a.type) {
    case 'move':
      return a.end === 'head' ? '向车串首端推进' : '向车串尾端推进';
    case 'switch':
      return '操纵道岔';
    case 'couple':
      return '挂接';
    case 'uncouple':
      return '脱钩';
    case 'routeRequest':
      return a.release === 'whole' ? '申请进路（整路锁）' : '申请进路（分段释放）';
    case 'routeCancel':
      return '取消进路';
  }
}

// ---------------- 移动规划（只裁决，不提交） ----------------

export interface PlanError {
  ok: false;
  code: Rejection['code'];
  message: string;
  cellId?: string;
  vehicleId?: string;
  detail?: Record<string, unknown>;
}

export interface MovePlan {
  ok: true;
  end: MoveEnd;
  chain: Chain;
  order: Vehicle[];
  lead: Vehicle;
  entryDir: Dir;
  exitDir: Dir;
  targetCell: Cell;
  /** vehicleId -> 新 cellId（整列一步迁移后的完整占格） */
  newCellId: Map<string, string>;
  anim: MoveAnim;
}

function err(code: PlanError['code'], message: string, extra?: Partial<PlanError>): PlanError {
  return { ok: false, code, message, ...extra };
}

/**
 * 规划一次端向移动。完整执行题目规则：
 * 1) 取所动车列与指定端的最前车辆；
 * 2) 由入口端口（车串内侧连接方向；单车用朝向）与当前岔位裁决唯一出口；
 * 3) 出口必须存在相邻且端口相对的轨道（禁跨空格）；
 * 4) 目标格不得被任何车辆占用；
 * 5) 预演迁移后每一对车辆仍沿相邻轨道连接、占格不冲突。
 * 任一不满足即返回错误，调用方不得改变状态。
 */
export function planMove(s: GameState, vehicleId: string, end: MoveEnd): MovePlan | PlanError {
  const index = buildCellIndex(s.cells);
  const graph = buildChainGraph(s.vehicles, s.links);
  const chain = graph.chainOf.get(vehicleId);
  if (!chain) {
    return err('VEHICLE_NOT_FOUND', `找不到车辆 ${vehicleId} 所属的车列`);
  }
  const order = chain.vehicles;
  const n = order.length;
  const lead = end === 'head' ? order[0] : order[n - 1];
  const leadCell = cellById(s.cells, lead.cellId);
  if (!leadCell) return err('CELL_NOT_FOUND', `车辆 ${lead.label} 所在格已不存在`, { vehicleId: lead.id });

  let entryDir: Dir;
  if (n >= 2) {
    const interior = end === 'head' ? order[1] : order[n - 2];
    const interiorCell = cellById(s.cells, interior.cellId);
    if (!interiorCell) {
      return err('CHAIN_BROKEN', `车串中 ${interior.label} 的占格丢失`, { vehicleId: interior.id });
    }
    const d = dirBetween(leadCell.x, leadCell.y, interiorCell.x, interiorCell.y);
    if (d === null || !cellsConnected(index, leadCell, interiorCell)) {
      return err(
        'CHAIN_BROKEN',
        `车串连接断裂：${lead.label} 与 ${interior.label} 不再通过相邻轨道端口相连`,
        { cellId: leadCell.id, vehicleId: lead.id },
      );
    }
    entryDir = d;
  } else {
    // 单车：首端推进以车头朝向为出口期望，入口取其反端；尾端推进反之。
    entryDir = end === 'head' ? opposite(lead.facing) : lead.facing;
  }

  const exitDir = resolveExit(leadCell, entryDir);
  if (exitDir === null) {
    if (leadCell.kind === 'switch') {
      const branch = activeBranch(leadCell);
      const [trunk] = [leadCell.trunk];
      return err(
        'SWITCH_INCOMPATIBLE',
        `道岔 ${leadCell.id} 当前接通 ${DIR_LABEL[trunk]}干端 ↔ ${DIR_LABEL[branch]}支端；` +
          `最前车辆 ${lead.label} 需从 ${DIR_LABEL[entryDir]} 端进入，岔位不相容，整列拒绝移动`,
        {
          cellId: leadCell.id,
          vehicleId: lead.id,
          detail: {
            switchId: leadCell.id,
            entryDir,
            choice: leadCell.choice,
            trunk,
            activeBranch: branch,
          },
        },
      );
    }
    if (leadCell.kind === 'buffer') {
      return err(
        'DEAD_END',
        `最前车辆 ${lead.label} 已抵达车挡尽头格 (${leadCell.x},${leadCell.y})，没有可用出口`,
        { cellId: leadCell.id, vehicleId: lead.id },
      );
    }
    return err('CHAIN_BROKEN', `轨道格 ${leadCell.id} 的端口配置无法裁决出口`, { cellId: leadCell.id });
  }

  const conn = geometricConnection(index, leadCell, exitDir);
  if (!conn) {
    return err(
      'NO_TRACK',
      `最前车辆 ${lead.label} 的 ${DIR_LABEL[exitDir]} 方向没有相邻且端口相对的轨道，禁止跨空格`,
      { cellId: leadCell.id, vehicleId: lead.id, detail: { exitDir } },
    );
  }
  const targetCell = conn.cell;

  const occupant = s.vehicles.find((v) => v.cellId === targetCell.id);
  if (occupant) {
    return err(
      'OCCUPIED',
      `目标格 (${targetCell.x},${targetCell.y}) 已被 ${occupant.label}（${occupant.kind === 'loco' ? '机车' : '货车'}）占用；` +
        '一步移动要求整列所有目标格同时可行，本次原子移动被取消，任何车辆都未移动',
      { cellId: targetCell.id, vehicleId: occupant.id, detail: { occupantLabel: occupant.label } },
    );
  }

  // 计算整列迁移后的占格映射
  const newCellId = new Map<string, string>();
  if (end === 'head') {
    newCellId.set(order[0].id, targetCell.id);
    for (let i = 1; i < n; i++) newCellId.set(order[i].id, order[i - 1].cellId);
  } else {
    newCellId.set(order[n - 1].id, targetCell.id);
    for (let i = 0; i < n - 1; i++) newCellId.set(order[i].id, order[i + 1].cellId);
  }

  // 校验迁移后每对车辆仍沿相邻轨道连接，且占格一一对应
  const destIds: string[] = [];
  for (let i = 0; i < n; i++) {
    const cid = newCellId.get(order[i].id)!;
    destIds.push(cid);
    if (!cellById(s.cells, cid)) {
      return err('CHAIN_BROKEN', `迁移目标格 ${cid} 不存在`, { cellId: cid });
    }
  }
  if (new Set(destIds).size !== destIds.length) {
    return err('CHAIN_BROKEN', '迁移后出现同格多车，拒绝移动');
  }
  for (let i = 0; i < n - 1; i++) {
    const ca = cellById(s.cells, newCellId.get(order[i].id)!)!;
    const cb = cellById(s.cells, newCellId.get(order[i + 1].id)!)!;
    if (!cellsConnected(index, ca, cb)) {
      return err(
        'CHAIN_BROKEN',
        `原子性校验失败：迁移后 ${order[i].label} 与 ${order[i + 1].label} 的占格不再沿轨道连接`,
        { cellId: ca.id },
      );
    }
  }

  const anim: MoveAnim = {
    seq: 0, // 由 dispatch 填序号
    end,
    moves: order.map((v) => {
      const from = cellById(s.cells, v.cellId)!;
      const to = cellById(s.cells, newCellId.get(v.id)!)!;
      return {
        vehicleId: v.id,
        fromCellId: from.id,
        toCellId: to.id,
        fx: from.x,
        fy: from.y,
        tx: to.x,
        ty: to.y,
      };
    }),
  };

  return { ok: true, end, chain, order, lead, entryDir, exitDir, targetCell, newCellId, anim };
}

// ---------------- 挂接校验（编辑器与试玩共用） ----------------

export type CoupleCheck =
  | { ok: true; link: Link }
  | (PlanError & { ok: false });

export function checkCouple(
  cells: Cell[],
  vehicles: Vehicle[],
  links: Link[],
  a: string,
  b: string,
  bornSeq?: number,
): CoupleCheck {
  const va = vehicles.find((v) => v.id === a);
  const vb = vehicles.find((v) => v.id === b);
  if (!va || !vb) return { ok: false, code: 'VEHICLE_NOT_FOUND', message: '挂接失败：指定车辆不存在' };
  if (a === b) return { ok: false, code: 'BAD_ACTION', message: '挂接失败：不能把车辆与自身连接' };

  const graph = buildChainGraph(vehicles, links);
  const ca = graph.chainOf.get(a);
  const cb = graph.chainOf.get(b);
  if (!ca || !cb) return { ok: false, code: 'VEHICLE_NOT_FOUND', message: '挂接失败：车列数据异常' };

  if (ca === cb) {
    return {
      ok: false,
      code: 'COUPLE_SAME_CHAIN',
      message: `挂接被拒绝：${va.label} 与 ${vb.label} 已在同一无环有序车列中；连接同一车列两端会形成环，本应用禁止`,
      vehicleId: a,
    };
  }

  const isEndpoint = (chain: Chain, id: string) => chain.ids[0] === id || chain.ids[chain.ids.length - 1] === id;
  if (!isEndpoint(ca, a) || !isEndpoint(cb, b)) {
    const mid = !isEndpoint(ca, a) ? va : vb;
    return {
      ok: false,
      code: 'NOT_ENDPOINT',
      message: `挂接被拒绝：只能在车列固定端部挂接，${mid.label} 位于车列中部（每辆车只能有两个连接端）`,
      vehicleId: mid.id,
    };
  }

  const index = buildCellIndex(cells);
  const cellA = cellById(cells, va.cellId)!;
  const cellB = cellById(cells, vb.cellId)!;
  if (!cellsConnected(index, cellA, cellB)) {
    return {
      ok: false,
      code: 'NOT_ADJACENT',
      message:
        `挂接被拒绝：${va.label}@(${cellA.x},${cellA.y}) 与 ${vb.label}@(${cellB.x},${cellB.y}) ` +
        '必须隔一条相邻轨道连接且两端端口相对；请先把两车端部开到相邻接通格',
      cellId: cellA.id,
      vehicleId: va.id,
    };
  }

  const locos = [...ca.vehicles, ...cb.vehicles].filter((v) => v.kind === 'loco');
  if (locos.length >= 2) {
    return {
      ok: false,
      code: 'TWO_LOCOMOTIVES',
      message:
        `挂接被拒绝：两个车列各含一台机车（${locos.map((l) => l.label).join('、')}）。` +
        '规则要求可动车列有且仅有一台机车，静止货车链不得含机车；两机车不能挂入同一列',
      vehicleId: locos[1].id,
      detail: { locomotiveIds: locos.map((l) => l.id) },
    };
  }

  return { ok: true, link: { id: uid('lk'), a, b, bornSeq } };
}

/** 按 linkId 或车辆对查找连接 */
export function findLink(links: Link[], action: { linkId?: string; a?: string; b?: string }): Link | undefined {
  if (action.linkId) return links.find((l) => l.id === action.linkId);
  if (action.a && action.b) {
    return links.find(
      (l) => (l.a === action.a && l.b === action.b) || (l.a === action.b && l.b === action.a),
    );
  }
  return undefined;
}

// ---------------- 统一派发 ----------------

export interface DispatchResult {
  state: GameState;
  ok: boolean;
  rejection?: Rejection;
}

function pushLog(s: GameState, entry: Omit<LogEntry, 'time'>): void {
  s.log.push({ ...entry, time: Date.now() });
  if (s.log.length > 600) s.log = s.log.slice(-600);
}

function finishWin(level: Level, s: GameState, seq: number): void {
  const ev = evaluateGoals(level, s);
  const wasWon = s.won;
  s.won = ev.allOk;
  if (ev.allOk && !wasWon) {
    s.winSeq = seq;
    pushLog(s, {
      seq,
      ok: true,
      action: '终点判定',
      message: '全部目标股道读格的货车身份/颜色与顺序正确，且全部货车入位 —— 关卡完成！',
    });
  }
}

export function dispatch(level: Level, prev: GameState, action: Action): DispatchResult {
  const s: GameState = structuredClone(prev);
  s.seq += 1;
  const seq = s.seq;
  const actLabel = actionLabel(action);

  type RejectInput = {
    code: Rejection['code'];
    message: string;
    cellId?: string;
    vehicleId?: string;
    detail?: Record<string, unknown>;
  };
  const reject = (e: RejectInput): DispatchResult => {
    const rejection: Rejection = { seq, ...e };
    s.lastError = rejection;
    pushLog(s, { seq, ok: false, action: actLabel, code: rejection.code, message: rejection.message });
    return { state: s, ok: false, rejection };
  };

  if (action.type === 'routeRequest') {
    return dispatchRouteRequest(level, s, seq, action, reject);
  }
  if (action.type === 'routeCancel') {
    return dispatchRouteCancel(s, seq, action, reject);
  }

  if (action.type === 'move') {
    const plan = planMove(s, action.vehicleId, action.end);
    if (!plan.ok) return reject(plan);

    // 进路联锁守卫：待重核/已挂起/入口不符/倒回已释放段/资源他锁均在提交前拒绝
    const guard = guardMoveWithTarget(s, plan.chain, plan.targetCell.id);
    if (!guard.allowed) {
      return reject({
        code: (guard.code as Rejection['code']) ?? 'ROUTE_NOT_AUTHORIZED',
        message: guard.message ?? '进路联锁拒绝本次移动',
        cellId: guard.cellId,
      });
    }

    for (const v of s.vehicles) {
      const cid = plan.newCellId.get(v.id);
      if (cid) v.cellId = cid;
    }
    // 首端推进时，机车车头朝向更新为本次裁决的出口方向（仅机车，货车外观按车串几何绘制）
    if (action.end === 'head') {
      const lead = plan.order[0];
      const sv = s.vehicles.find((v) => v.id === lead.id);
      if (sv && sv.kind === 'loco') sv.facing = plan.exitDir;
    }
    // 进路维护：进入标记、按尾车清出的分段放锁、整串离开后整路释放
    const releasedRoutes = refreshGrantsAfterMove(s);
    plan.anim.seq = seq;
    s.lastMove = plan.anim;
    s.lastError = null;

    const target = plan.targetCell;
    pushLog(s, {
      seq,
      ok: true,
      action: actLabel,
      message:
        `整列 ${plan.order.length} 节原子移动一格：最前 ${plan.lead.label} 经 ` +
        `${DIR_LABEL[plan.entryDir]}端入口、按当前岔位从${DIR_LABEL[plan.exitDir]}出口到 ` +
        `(${target.x},${target.y})；全部目标格与相邻连接校验通过` +
        (releasedRoutes.length ? `；进路 ${releasedRoutes.join('、')} 整串已清出，授权与锁释放` : ''),
    });
    finishWin(level, s, seq);
    return { state: s, ok: true };
  }

  if (action.type === 'switch') {
    const cell = cellById(s.cells, action.cellId);
    if (!cell) return reject({ code: 'CELL_NOT_FOUND', message: `道岔格 ${action.cellId} 不存在` });
    if (cell.kind !== 'switch') {
      return reject({ code: 'NOT_SWITCH', message: `格 ${action.cellId} 不是道岔，无法操纵` });
    }
    // 进路联锁：被授权进路锁定的道岔在放锁前禁止扳动（两种释放协议都禁止占用岔切换）
    const swGuard = guardSwitch(s, cell.id);
    if (!swGuard.allowed) {
      return reject({
        code: (swGuard.code as Rejection['code']) ?? 'ROUTE_SWITCH_LOCKED',
        cellId: swGuard.cellId,
        message: swGuard.message ?? '道岔被进路联锁锁定',
      });
    }
    const occupants = s.vehicles.filter((v) => v.cellId === cell.id);
    if (occupants.length > 0) {
      return reject({
        code: 'SWITCH_OCCUPIED',
        cellId: cell.id,
        vehicleId: occupants[0].id,
        detail: { occupants: occupants.map((v) => v.id) },
        message:
          `道岔 ${cell.id} 格正被 ${occupants.map((v) => v.label).join('、')} 占用：占用道岔格时禁止切岔，` +
          '须等车串完全离开该格后才能切换（已占据的车串路径不会因切岔重映射）',
      });
    }
    cell.choice = cell.choice === 'A' ? 'B' : 'A';
    const branch = activeBranch(cell);
    const [trunk] = [cell.trunk];
    s.lastMove = null;
    s.lastError = null;
    pushLog(s, {
      seq,
      ok: true,
      action: actLabel,
      message: `道岔 ${cell.id} 切换为 ${cell.choice}：当前接通 ${DIR_LABEL[trunk]}干端 ↔ ${DIR_LABEL[branch]}支端`,
    });
    finishWin(level, s, seq);
    return { state: s, ok: true };
  }

  if (action.type === 'couple') {
    const check = checkCouple(s.cells, s.vehicles, s.links, action.a, action.b, seq);
    if (!check.ok) return reject(check);
    s.links.push(check.link);
    s.lastMove = null;
    s.lastError = null;
    const va = s.vehicles.find((v) => v.id === action.a)!;
    const vb = s.vehicles.find((v) => v.id === action.b)!;
    const graph = buildChainGraph(s.vehicles, s.links);
    const merged = graph.chainOf.get(action.a);
    // 挂接改变车串身份：涉及车串的既有进路全部进入待重核，不自动给合并后整串放行
    markRecheckOnCouple(s, action.a, action.b, seq);
    const recheckCount = s.routeGrants.filter((g) => g.recheck?.sinceSeq === seq).length;
    pushLog(s, {
      seq,
      ok: true,
      action: actLabel,
      message:
        `挂接成功：${va.label} 与 ${vb.label} 由连接 ${check.link.id} 相连；` +
        `合并后车列共 ${merged?.ids.length ?? 2} 节（连接出生序号 #${seq}，可在日志中归因堵路）` +
        (recheckCount ? `；${recheckCount} 条进路因车串身份变化进入待重核，须重新申请` : ''),
    });
    finishWin(level, s, seq);
    return { state: s, ok: true };
  }

  // uncouple
  const link = findLink(s.links, action);
  if (!link) {
    return reject({
      code: 'NO_LINK',
      message:
        `脱空钩：指定的连接不存在（linkId=${action.linkId ?? '-'}，车辆对=${action.a ?? '-'}↔${action.b ?? '-'}）；` +
        '该钩可能已经脱开，状态保持不变',
    });
  }
  const la = s.vehicles.find((v) => v.id === link.a);
  const lb = s.vehicles.find((v) => v.id === link.b);
  s.links = s.links.filter((l) => l.id !== link.id);
  const graph = buildChainGraph(s.vehicles, s.links);
  const sideA = graph.chainOf.get(link.a);
  const locoSide = sideA?.loco ? la : graph.chainOf.get(link.b)?.loco ? lb : null;
  const otherCount = locoSide
    ? (locoSide.id === link.a ? graph.chainOf.get(link.b)?.ids.length ?? 0 : graph.chainOf.get(link.a)?.ids.length ?? 0)
    : 0;
  // 脱钩改变车串身份：机车侧进路待重核；分离出的无机车货车链不自动获得通行权，其授权撤销放锁
  const revokedRoutes = handleUncouple(s, link.a, link.b, seq);
  const recheckCount = s.routeGrants.filter((g) => g.recheck?.sinceSeq === seq).length;
  s.lastMove = null;
  s.lastError = null;
  pushLog(s, {
    seq,
    ok: true,
    action: actLabel,
    message:
      `脱钩成功：断开 ${la?.label ?? link.a}—${lb?.label ?? link.b}（连接 ${link.id}）。` +
      (locoSide
        ? `机车 ${locoSide.label} 一侧保持可动，另一侧 ${otherCount} 节车辆原位静止`
        : '两侧均为静止货车链，原位保持') +
      (recheckCount ? `；${recheckCount} 条进路进入待重核，须重新申请` : '') +
      (revokedRoutes.length ? `；分离车串的 ${revokedRoutes.length} 条进路授权已撤销并放锁（无机车不得通行）` : ''),
  });
  finishWin(level, s, seq);
  return { state: s, ok: true };
}

// ---------------- 进路联锁派发 ----------------

/** 进路申请：原子校验通过才同时设岔、建锁、授予指定车串通行；失败不留半条锁 */
function dispatchRouteRequest(
  level: Level,
  s: GameState,
  seq: number,
  action: Extract<Action, { type: 'routeRequest' }>,
  reject: (e: {
    code: Rejection['code'];
    message: string;
    cellId?: string;
    vehicleId?: string;
    detail?: Record<string, unknown>;
  }) => DispatchResult,
): DispatchResult {
  const plan = planRouteRequest(s, level, action.routeId, action.vehicleId, action.release);
  if (!plan.ok) {
    return reject({
      code: plan.code,
      cellId: plan.cellId,
      vehicleId: plan.vehicleId,
      message: plan.message,
      detail: plan.blockers ? { blockers: plan.blockers } : undefined,
    });
  }

  // 原子提交：先取代可能存在的待重核旧授权，再一次性扳岔、建授权
  const priorIdx = s.routeGrants.findIndex((g) => g.routeId === action.routeId);
  if (priorIdx >= 0) s.routeGrants.splice(priorIdx, 1);
  for (const sw of plan.switchesToSet) {
    sw.cell.choice = sw.choice;
  }
  s.routeReceiptSeq += 1;
  plan.grant.grantedSeq = s.routeReceiptSeq;
  s.routeGrants.push(plan.grant);
  s.lastMove = null;
  s.lastError = null;

  pushLog(s, {
    seq,
    ok: true,
    action: actionLabel(action),
    message:
      `进路 ${plan.spec.name} 原子申请成功（回执 #${plan.grant.grantedSeq}）：同时扳定 ${plan.switchesToSet.length} 个道岔、` +
      `锁定 ${plan.grant.resources.length} 个冲突资源、授予车串 ${plan.chain.vehicles.map((v) => v.label).join('→')} 通行；` +
      `释放协议：${action.release === 'whole' ? '整路锁到列车完全离开' : '按尾车清出分段释放（以整串最后一车为准）'}`,
  });
  return { state: s, ok: true };
}

/** 进路取消：未进入直接释放；已进入仅停止推进，锁保持至清出或受控重新安排 */
function dispatchRouteCancel(
  s: GameState,
  seq: number,
  action: Extract<Action, { type: 'routeCancel' }>,
  reject: (e: {
    code: Rejection['code'];
    message: string;
    cellId?: string;
    vehicleId?: string;
    detail?: Record<string, unknown>;
  }) => DispatchResult,
): DispatchResult {
  const grant = s.routeGrants.find((g) => g.routeId === action.routeId);
  if (!grant) {
    return reject({
      code: 'ROUTE_NOT_FOUND',
      message: `进路 ${action.routeId} 当前没有有效授权，取消无效（旧回执在授权撤销后不再有效）`,
    });
  }
  const { removed } = cancelGrant(s, action.routeId);
  s.lastMove = null;
  s.lastError = null;
  pushLog(s, {
    seq,
    ok: true,
    action: actionLabel(action),
    message: removed
      ? `进路 ${grant.name} 尚未进入：取消即释放全部资源锁与道岔锁，回执 #${grant.grantedSeq} 作废`
      : `进路 ${grant.name} 车串已进入：取消仅停止继续推进，资源锁保持至车辆清出或受控重新申请；回执 #${grant.grantedSeq} 暂停`,
  });
  return { state: s, ok: true };
}
