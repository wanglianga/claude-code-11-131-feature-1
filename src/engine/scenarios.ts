// 可执行场景目录：同一套带断言的剧本既被 Vitest 调用，也被应用内「场景自检」面板运行。
// 覆盖题目强制要求的全部例子：
//  A. 三节车入岔 → 尾出岔 → 切岔 → 倒回不相容停止 → 占用禁切 → 恢复全周期
//  B. 撞占用格（原子拒绝 + 被阻格归因）
//  C. 脱空钩（NO_LINK）与真实脱钩
//  D. 两机车挂接（TWO_LOCOMOTIVES）
//  E. 保存中跨岔（IndexedDB 工程+运行态往返，完整占格路径含道岔）
//  F. 内置装车关卡脚本解法回放 → 终点成功
import { Action, GameState, Level, RouteSpec } from './types';
import { createGame, dispatch, DispatchResult } from './engine';
import { buildChainGraph } from './chains';
import { cellById } from './grid';
import { evaluateGoals } from './goals';
import {
  LEVEL_EX_COLLISION,
  LEVEL_EX_HOOK,
  LEVEL_EX_TWO_LOCO,
  LEVEL_INTERLOCKING,
  LEVEL_LOADING,
  LEVEL_SWITCH_SCENARIO,
} from './seed';
import {
  inspectRoute,
  locksOnCell,
  resourceLockIndex,
  validateRouteSpec,
} from './routes';
import * as idb from '../db/idb';

export interface Assertion {
  name: string;
  pass: boolean;
  detail: string;
}

export interface CheckResult {
  id: string;
  title: string;
  ok: boolean;
  summary: string;
  assertions: Assertion[];
  ms: number;
}

class Harness {
  state: GameState;
  assertions: Assertion[] = [];
  constructor(public level: Level) {
    this.state = createGame(level);
  }
  check(name: string, cond: boolean, detail: string): void {
    this.assertions.push({ name, pass: !!cond, detail });
  }
  act(a: Action): DispatchResult {
    const r = dispatch(this.level, this.state, a);
    this.state = r.state;
    return r;
  }
  pos(vehicleId: string): string {
    const v = this.state.vehicles.find((x) => x.id === vehicleId)!;
    const c = cellById(this.state.cells, v.cellId)!;
    return `${c.x},${c.y}`;
  }
  positions(ids: string[]): Record<string, string> {
    return Object.fromEntries(ids.map((id) => [id, this.pos(id)]));
  }
  result(id: string, title: string, summary: string, t0: number): CheckResult {
    const ok = this.assertions.every((a) => a.pass);
    return { id, title, ok, summary, assertions: this.assertions, ms: Date.now() - t0 };
  }
}

const SCN_IDS = ['scn-loco', 'scn-w1', 'scn-w2', 'scn-w3'];

// ---------------- A. 道岔完整叙事 ----------------

function runSwitchNarrative(): CheckResult {
  const t0 = Date.now();
  const h = new Harness(LEVEL_SWITCH_SCENARIO);
  const L = 'scn-loco';
  const expectPos = (label: string, want: Record<string, string>) => {
    const got = h.positions(SCN_IDS);
    const same = JSON.stringify(got) === JSON.stringify(want);
    h.check(label, same, same ? `位置正确：${Object.entries(want).map(([k, v]) => `${k.slice(-2)}@${v}`).join(' ')}` : `期望 ${JSON.stringify(want)}，实际 ${JSON.stringify(got)}`);
  };

  h.check('初始岔位为 B（干W↔北N支）', h.state.cells.find((c) => c.id === 'cell-5-5')?.kind === 'switch' && (h.state.cells.find((c) => c.id === 'cell-5-5') as { choice: string }).choice === 'B', 'SW(5,5).choice=B');
  expectPos('初始占格', { 'scn-loco': '1,5', 'scn-w1': '2,5', 'scn-w2': '3,5', 'scn-w3': '4,5' });

  // 三车（含机车共 4 节）以尾端方向整列东行入北岔，共 5 步
  const forwardTable: Array<Record<string, string>> = [
    { 'scn-loco': '2,5', 'scn-w1': '3,5', 'scn-w2': '4,5', 'scn-w3': '5,5' },
    { 'scn-loco': '3,5', 'scn-w1': '4,5', 'scn-w2': '5,5', 'scn-w3': '5,4' },
    { 'scn-loco': '4,5', 'scn-w1': '5,5', 'scn-w2': '5,4', 'scn-w3': '5,3' },
    { 'scn-loco': '5,5', 'scn-w1': '5,4', 'scn-w2': '5,3', 'scn-w3': '5,2' },
    { 'scn-loco': '5,4', 'scn-w1': '5,3', 'scn-w2': '5,2', 'scn-w3': '5,1' },
  ];
  let prev = h.positions(SCN_IDS);
  forwardTable.forEach((want, i) => {
    const r = h.act({ type: 'move', vehicleId: L, end: 'tail' });
    h.check(`入岔第 ${i + 1} 步裁决成功`, r.ok, r.ok ? '整列移动' : r.rejection?.message ?? '失败');
    if (r.ok) {
      // 原子性：4 辆车各自恰好移动到相邻格，且动画载荷覆盖全部 4 节
      const anim = r.state.lastMove!;
      h.check(`第 ${i + 1} 步动画覆盖全部 4 节且均为一格`, anim.moves.length === 4 && anim.moves.every((m) => Math.abs(m.tx - m.fx) + Math.abs(m.ty - m.fy) === 1), `moves=${anim.moves.length}`);
      const movedAll = SCN_IDS.every((id) => h.pos(id) !== prev[id]);
      h.check(`第 ${i + 1} 步 4 辆车全部迁移（无局部更新）`, movedAll, `before=${JSON.stringify(prev)} after=${JSON.stringify(h.positions(SCN_IDS))}`);
    }
    expectPos(`入岔第 ${i + 1} 步完整占格序列`, want);
    prev = h.positions(SCN_IDS);
  });

  const sw = () => h.state.cells.find((c) => c.id === 'cell-5-5')!;
  h.check('尾车完全离开后道岔格为空', !h.state.vehicles.some((v) => v.cellId === 'cell-5-5'), 'cell-5-5 无车辆');

  const sw1 = h.act({ type: 'switch', cellId: 'cell-5-5' });
  h.check('空岔可以切换 B→A', sw1.ok && (sw() as { choice: string }).choice === 'A', sw1.ok ? 'choice=A（接通 W↔E 东直）' : sw1.rejection?.message ?? '');

  // 倒回第一步：机车从 (5,4) 进入道岔格（该步只占格，裁决发生在前端所在格）
  const r1 = h.act({ type: 'move', vehicleId: L, end: 'head' });
  h.check('倒回第 1 步成功（机车进入道岔格）', r1.ok, r1.ok ? 'L@5,5' : r1.rejection?.message ?? '');
  expectPos('倒回第 1 步占格', { 'scn-loco': '5,5', 'scn-w1': '5,4', 'scn-w2': '5,3', 'scn-w3': '5,2' });

  // 倒回第 2 步：机车在道岔上，入口为未选的北支 N → 不相容拒绝，状态冻结
  const frozen = JSON.stringify(h.positions(SCN_IDS));
  const r2 = h.act({ type: 'move', vehicleId: L, end: 'head' });
  h.check('倒回第 2 步被拒绝（岔位不相容）', !r2.ok && r2.rejection?.code === 'SWITCH_INCOMPATIBLE', r2.rejection?.message ?? '应当拒绝');
  h.check('拒绝后整列位置完全不变（原子）', JSON.stringify(h.positions(SCN_IDS)) === frozen, `positions=${JSON.stringify(h.positions(SCN_IDS))}`);
  h.check('停止原因定位到道岔格与北支入口', r2.rejection?.cellId === 'cell-5-5' && (r2.rejection.detail as { entryDir?: number })?.entryDir === 0, `cell=${r2.rejection?.cellId}, detail=${JSON.stringify(r2.rejection?.detail)}`);
  h.check('被拒步骤不产生移动动画', r2.state.lastMove?.seq !== r2.state.seq, `lastMove.seq=${r2.state.lastMove?.seq} seq=${r2.state.seq}`);

  // 道岔被机车占用时禁止切岔
  const swOccupied = h.act({ type: 'switch', cellId: 'cell-5-5' });
  h.check('占用道岔格时切岔被拒 SWITCH_OCCUPIED', !swOccupied.ok && swOccupied.rejection?.code === 'SWITCH_OCCUPIED', swOccupied.rejection?.message ?? '');
  h.check('拒绝切岔后岔位仍为 A', (sw() as { choice: string }).choice === 'A', 'choice=A');

  // 向另一端（绿车端）推进一步，让机车离开道岔，回到“全在北支线”状态
  const rec = h.act({ type: 'move', vehicleId: 'scn-w3', end: 'tail' });
  h.check('向尾端推进脱离道岔成功', rec.ok, rec.ok ? '' : rec.rejection?.message ?? '');
  expectPos('脱离后回到尾出岔状态', { 'scn-loco': '5,4', 'scn-w1': '5,3', 'scn-w2': '5,2', 'scn-w3': '5,1' });

  const swBack = h.act({ type: 'switch', cellId: 'cell-5-5' });
  h.check('道岔清空后可切回 B（北岔）', swBack.ok && (sw() as { choice: string }).choice === 'B', swBack.ok ? 'choice=B' : swBack.rejection?.message ?? '');

  // 沿原路径倒回，5 步精确回到初始布局
  const backTable = [
    { 'scn-loco': '5,5', 'scn-w1': '5,4', 'scn-w2': '5,3', 'scn-w3': '5,2' },
    { 'scn-loco': '4,5', 'scn-w1': '5,5', 'scn-w2': '5,4', 'scn-w3': '5,3' },
    { 'scn-loco': '3,5', 'scn-w1': '4,5', 'scn-w2': '5,5', 'scn-w3': '5,4' },
    { 'scn-loco': '2,5', 'scn-w1': '3,5', 'scn-w2': '4,5', 'scn-w3': '5,5' },
    { 'scn-loco': '1,5', 'scn-w1': '2,5', 'scn-w2': '3,5', 'scn-w3': '4,5' },
  ];
  backTable.forEach((want, i) => {
    const r = h.act({ type: 'move', vehicleId: L, end: 'head' });
    h.check(`恢复倒回第 ${i + 1} 步成功（岔位匹配）`, r.ok, r.ok ? '' : r.rejection?.message ?? '');
    expectPos(`恢复倒回第 ${i + 1} 步占格`, want);
  });
  h.check('周期结束：精确回到初始布局且岔位 B', JSON.stringify(h.positions(SCN_IDS)) === JSON.stringify({ 'scn-loco': '1,5', 'scn-w1': '2,5', 'scn-w2': '3,5', 'scn-w3': '4,5' }) && (sw() as { choice: string }).choice === 'B', '完整周期闭合');

  return h.result(
    'switch-narrative',
    '道岔叙事：三车入岔·切岔·倒回停止·恢复',
    `共 ${h.assertions.length} 项断言，${h.assertions.every((a) => a.pass) ? '全部通过' : '存在失败'}`,
    t0,
  );
}

// ---------------- B. 撞占用格 ----------------

function runCollision(): CheckResult {
  const t0 = Date.now();
  const h = new Harness(LEVEL_EX_COLLISION);
  const r1 = h.act({ type: 'move', vehicleId: 'col-loco', end: 'head' });
  h.check('第一次前进成功 (2,1)->(3,1)', r1.ok && h.pos('col-loco') === '3,1', `loco=${h.pos('col-loco')}`);
  const before = JSON.stringify(h.positions(['col-loco', 'col-wagon']));
  const r2 = h.act({ type: 'move', vehicleId: 'col-loco', end: 'head' });
  h.check('撞占用格被拒 OCCUPIED', !r2.ok && r2.rejection?.code === 'OCCUPIED', r2.rejection?.message ?? '');
  h.check('被阻格定位为 (4,1) 且占用者是堵-红车', r2.rejection?.cellId === 'cell-4-1' && r2.rejection?.vehicleId === 'col-wagon', `cell=${r2.rejection?.cellId} veh=${r2.rejection?.vehicleId}`);
  h.check('拒绝后双方位置不变', JSON.stringify(h.positions(['col-loco', 'col-wagon'])) === before, before);
  h.check('失败步无移动动画', r2.state.lastMove?.seq !== r2.state.seq, `seq=${r2.state.seq}`);
  return h.result('collision', '错误示例：撞占用格', h.assertions.every((a) => a.pass) ? '原子拒绝并给出被阻格' : '断言失败', t0);
}

// ---------------- C. 脱空钩 ----------------

function runEmptyHook(): CheckResult {
  const t0 = Date.now();
  const h = new Harness(LEVEL_EX_HOOK);
  const r1 = h.act({ type: 'uncouple', linkId: 'link-not-exist' });
  h.check('脱不存在的钩返回 NO_LINK（脱空钩）', !r1.ok && r1.rejection?.code === 'NO_LINK', r1.rejection?.message ?? '');
  h.check('脱空钩后连接仍在', h.state.links.length === 1 && h.state.links[0].id === 'hook-link-1', `links=${h.state.links.length}`);
  const r2 = h.act({ type: 'uncouple', a: 'hook-a', b: 'hook-b' });
  h.check('按车辆对脱开真实连接成功', r2.ok && h.state.links.length === 0, r2.ok ? '连接已移除' : r2.rejection?.message ?? '');
  const g = buildChainGraph(h.state.vehicles, h.state.links);
  h.check('脱钩后两车分裂为两个独立车列', g.chainOf.get('hook-a')?.ids.length === 1 && g.chainOf.get('hook-b')?.ids.length === 1, '两个单车链');
  const r3 = h.act({ type: 'uncouple', linkId: 'hook-link-1' });
  h.check('对已脱开的钩再次脱钩仍是 NO_LINK', !r3.ok && r3.rejection?.code === 'NO_LINK', r3.rejection?.message ?? '');
  return h.result('empty-hook', '错误示例：脱空钩', h.assertions.every((a) => a.pass) ? '空钩拒绝、真实脱钩分裂' : '断言失败', t0);
}

// ---------------- D. 两机车挂接 ----------------

function runTwoLocos(): CheckResult {
  const t0 = Date.now();
  const h = new Harness(LEVEL_EX_TWO_LOCO);
  const r = h.act({ type: 'couple', a: 'tl-a', b: 'tl-b' });
  h.check('两机车挂接被拒 TWO_LOCOMOTIVES', !r.ok && r.rejection?.code === 'TWO_LOCOMOTIVES', r.rejection?.message ?? '');
  h.check('拒绝后没有产生连接', h.state.links.length === 0, `links=${h.state.links.length}`);
  h.check('归因包含两台机车 id', Array.isArray(r.rejection?.detail?.locomotiveIds) && (r.rejection!.detail!.locomotiveIds as string[]).length === 2, JSON.stringify(r.rejection?.detail));
  h.check('两车位置不变（仍相邻于 (1,1)/(2,1)）', h.pos('tl-a') === '1,1' && h.pos('tl-b') === '2,1', `${h.pos('tl-a')} / ${h.pos('tl-b')}`);
  return h.result('two-locos', '错误示例：两机车挂接', h.assertions.every((a) => a.pass) ? '规则拒绝并归因双机车' : '断言失败', t0);
}

// ---------------- E. 保存中跨岔（IndexedDB 往返） ----------------

async function runCrossSwitchSave(): Promise<CheckResult> {
  const t0 = Date.now();
  const assertions: Assertion[] = [];
  const check = (name: string, cond: boolean, detail: string) => assertions.push({ name, pass: !!cond, detail });
  try {
    await idb.purgeScenarioRecords();
    // 构造“车串完整跨在道岔上”的运行态：入岔第 2 步后
    // [L@(3,5), W1@(4,5), W2@cell-5-5 道岔, W3@(5,4) 北支]
    const h = new Harness(LEVEL_SWITCH_SCENARIO);
    h.act({ type: 'move', vehicleId: 'scn-loco', end: 'tail' });
    h.act({ type: 'move', vehicleId: 'scn-loco', end: 'tail' });
    const s = h.state;
    const graph = buildChainGraph(s.vehicles, s.links);
    const chain = graph.chainOf.get('scn-loco')!;
    const path = chain.ids.map((id) => s.vehicles.find((v) => v.id === id)!.cellId);
    check('跨岔态完整占格路径含道岔格与两条支路侧', path.includes('cell-5-5') && path.includes('cell-4-5') && path.includes('cell-5-4'), `path=${path.join(' > ')}`);
    check('路径不是只记头尾：完整保存 4 个占格', path.length === 4, `length=${path.length}`);

    const scnLevel: Level = { ...LEVEL_SWITCH_SCENARIO, id: 'scn-cross-switch-level', name: '自检-跨岔保存' };
    s.levelId = scnLevel.id; // 运行态按自检工程 id 落库
    const snapshot = JSON.parse(JSON.stringify({ levelId: scnLevel.id, chainOrder: chain.ids, pathCellIds: path, switchChoice: 'B' })) as {
      chainOrder: string[]; pathCellIds: string[]; switchChoice: string;
    };
    check('JSON 快照可序列化跨岔路径', snapshot.pathCellIds[2] === 'cell-5-5' && snapshot.switchChoice === 'B', JSON.stringify(snapshot));

    await idb.saveProject(scnLevel);
    await idb.saveSession(s);
    const loadedLevel = await idb.loadProject('scn-cross-switch-level');
    const loadedState = await idb.loadSession('scn-cross-switch-level');
    check('IndexedDB 工程往返成功', !!loadedLevel && loadedLevel.cells.length === LEVEL_SWITCH_SCENARIO.cells.length, `cells=${loadedLevel?.cells.length}`);
    check('IndexedDB 运行态往返成功且车辆格位一致', !!loadedState && JSON.stringify(loadedState.vehicles.map((v) => [v.id, v.cellId])) === JSON.stringify(s.vehicles.map((v) => [v.id, v.cellId])), loadedState ? '车辆格位一致' : '读取失败');
    const loadedSwitch = loadedState?.cells.find((c) => c.id === 'cell-5-5');
    check('道岔岔位随运行态持久化（B=北支）', loadedSwitch?.kind === 'switch' && (loadedSwitch as { choice: string }).choice === 'B', `choice=${(loadedSwitch as { choice?: string })?.choice}`);
    const g2 = loadedState ? buildChainGraph(loadedState.vehicles, loadedState.links) : null;
    const c2 = g2?.chainOf.get('scn-loco');
    const path2 = c2 ? c2.ids.map((id) => loadedState!.vehicles.find((v) => v.id === id)!.cellId) : [];
    check('恢复后车串顺序与跨岔完整路径一致', JSON.stringify(path2) === JSON.stringify(path), `path2=${path2.join(' > ')}`);
    await idb.purgeScenarioRecords();
    check('自检专用记录已清理', !(await idb.loadProject('scn-cross-switch-level')) && !(await idb.loadSession('scn-cross-switch-level')), 'cleanup ok');
  } catch (e) {
    check('跨岔保存自检无异常', false, e instanceof Error ? e.message : String(e));
  }
  const ok = assertions.every((a) => a.pass);
  return {
    id: 'cross-switch-save',
    title: '保存中跨岔（IndexedDB 往返）',
    ok,
    summary: ok ? '工程与跨岔车串完整路径均持久化并恢复' : '跨岔保存检查失败',
    assertions,
    ms: Date.now() - t0,
  };
}

// ---------------- F. 装车关卡解法回放 ----------------

function runLoadingSolution(): CheckResult {
  const t0 = Date.now();
  const h = new Harness(LEVEL_LOADING);
  const failures: string[] = [];
  LEVEL_LOADING.solution!.forEach((a, i) => {
    const r = h.act(a);
    if (!r.ok) failures.push(`步骤 ${i + 1}（${JSON.stringify(a)}）被拒：${r.rejection?.code} ${r.rejection?.message}`);
  });
  h.check('脚本解法 21 步全部裁决成功', failures.length === 0, failures.length ? failures.join('\n') : '21/21 成功');
  const ev = evaluateGoals(LEVEL_LOADING, h.state);
  h.check('终点判定 allOk=true', ev.allOk, ev.allOk ? '三色读格全部正确且货车全部入位' : JSON.stringify(ev.goals.flatMap((g) => g.slots.filter((s) => s.status !== 'ok').map((s) => s.message))));
  h.check('游戏状态 won=true', h.state.won === true, `won=${h.state.won}`);
  h.check('最终 R/B/G 分别在 (9,6)/(9,7)/(9,8)', h.pos('load-red') === '9,6' && h.pos('load-blue') === '9,7' && h.pos('load-green') === '9,8', `R=${h.pos('load-red')} B=${h.pos('load-blue')} G=${h.pos('load-green')}`);
  h.check('机车已脱钩且停在 SW2 (9,5)，不计入货车', h.pos('load-loco') === '9,5' && h.state.links.length === 2, `loco=${h.pos('load-loco')} links=${h.state.links.length}`);
  return h.result('loading-solution', '内置装车关卡 · 解法回放', h.assertions.every((a) => a.pass) ? '关卡可完成，终点通过' : '解法回放存在失败', t0);
}

// ---------------- G. 进路联锁：长列分段释放、获准时刻、保留锁、倒退拒绝 ----------------

const IL = {
  r1: 'il-r1-east',
  r2: 'il-r2-south',
  sw: 'cell-6-6',
  l1: 'il-l1',
  l2: 'il-l2',
  chain1: ['il-l1', 'il-w1', 'il-w2', 'il-w3'],
};

function grantOf(state: GameState, routeId: string) {
  return state.routeGrants.find((g) => g.routeId === routeId) ?? null;
}

function runInterlockingRelease(): CheckResult {
  const t0 = Date.now();
  const h = new Harness(LEVEL_INTERLOCKING);
  const check = (name: string, cond: boolean, detail: string) => h.check(name, cond, detail);

  // 进路定义静态校验：路径连续、不重复格、资源覆盖、段划分完整
  for (const spec of LEVEL_INTERLOCKING.routes) {
    check(`进路 ${spec.name} 定义合法（连续格、不重复、资源覆盖、段完整）`, validateRouteSpec(h.state.cells, spec) === null, spec.id);
  }

  // 0) 第二列在长列未申请时先申请 R2 应当成功（岔位 B、资源空闲），随后取消直接释放
  let r = h.act({ type: 'routeRequest', routeId: IL.r2, vehicleId: IL.l2, release: 'segmented' });
  check('乙机先行申请 R2 成功并扳到 B 岔', r.ok && (h.state.cells.find((c) => c.id === IL.sw) as { choice: string }).choice === 'B', r.ok ? 'choice=B' : r.rejection?.message ?? '');
  check('R2 授权绑定乙机车串身份（回执）', grantOf(h.state, IL.r2)?.chainSignature.join() === IL.l2, grantOf(h.state, IL.r2)?.grantedSeq.toString() ?? '');
  r = h.act({ type: 'routeCancel', routeId: IL.r2 });
  check('未进入的取消直接释放全部锁', r.ok && grantOf(h.state, IL.r2) === null && locksOnCell(h.state, IL.sw).length === 0, 'grant removed');

  // 1) 长列申请 R1（分段释放）：他车未占路径、岔位可设（B->A）、资源未锁 → 原子成功
  r = h.act({ type: 'routeRequest', routeId: IL.r1, vehicleId: IL.l1, release: 'segmented' });
  check('长列 R1 原子申请成功（同时设岔 A + 授权 + 建锁，无半条锁）', r.ok, r.rejection?.message ?? '');
  const g1 = grantOf(h.state, IL.r1)!;
  check('R1 要求岔位已扳为 A（东直）', (h.state.cells.find((c) => c.id === IL.sw) as { choice: string }).choice === 'A', 'choice=A');
  check('R1 分 3 个资源段且初始全部持锁', g1.segments.length === 3 && g1.segmentStatus.every((x) => x === 'held'), `segments=${g1.segments.length}`);
  check('R1 授权车串为长列 4 节身份快照', g1.chainSignature.join() === IL.chain1.join(), g1.chainSignature.join());
  check('R1 锁定全部 9 个冲突资源', resourceLockIndex(h.state.routeGrants).size >= 3 && g1.resources.length === 9, `resources=${g1.resources.length}`);

  // 2) 长列持有 R1 时，乙机申请冲突进路 R2 必须原子失败，且不改变任何锁/岔位
  const locksBefore = JSON.stringify(h.state.routeGrants.map((g) => [g.routeId, g.segmentStatus]));
  const choiceBefore = (h.state.cells.find((c) => c.id === IL.sw) as { choice: string }).choice;
  const blocked = h.act({ type: 'routeRequest', routeId: IL.r2, vehicleId: IL.l2, release: 'segmented' });
  check('竞争进路 R2 申请被拒（资源/道岔锁冲突）', !blocked.ok && ['ROUTE_RESOURCE_LOCKED', 'ROUTE_SWITCH_LOCKED', 'ROUTE_CELL_OCCUPIED'].includes(blocked.rejection?.code ?? ''), blocked.rejection?.code ?? '');
  check('失败不留半条锁：既有授权与岔位完全不变', JSON.stringify(h.state.routeGrants.map((g) => [g.routeId, g.segmentStatus])) === locksBefore && (h.state.cells.find((c) => c.id === IL.sw) as { choice: string }).choice === choiceBefore, 'atomic no partial lock');
  check('R2 未产生授权', grantOf(h.state, IL.r2) === null, 'no R2 grant');

  // 3) 乙机无进路试图直接侵入：先南行一步到 (6,5)（空闲），再一步目标 SW 被 R1 资源锁挡住
  const freeStep = h.act({ type: 'move', vehicleId: IL.l2, end: 'head' }); // (6,4)->(6,5)
  check('乙机南行到 (6,5) 合法（该格未锁）', freeStep.ok && h.pos(IL.l2) === '6,5', freeStep.rejection?.message ?? '');
  const intrude = h.act({ type: 'move', vehicleId: IL.l2, end: 'head' }); // 目标 SW(6,6)
  check('无进机车串侵入已锁道岔被 ROUTE_RESOURCE_LOCKED 拒绝', !intrude.ok && intrude.rejection?.code === 'ROUTE_RESOURCE_LOCKED', intrude.rejection?.code ?? intrude.rejection?.message ?? '');
  check('被拒后乙机位置冻结在 (6,5)', h.pos(IL.l2) === '6,5', h.pos(IL.l2));
  // 乙机退回入口格 (6,4)，为后续 R2 申请恢复相容的起始占格（自身占入口允许）
  const backToEntry = h.act({ type: 'move', vehicleId: IL.l2, end: 'tail' });
  check('乙机退回入口格 (6,4)', backToEntry.ok && h.pos(IL.l2) === '6,4', backToEntry.rejection?.message ?? '');

  // 4) 长列沿 R1 东行（向尾端推进，尾车 il-w3 在最东）。轨道东端 (11,6) 为车挡，最多 5 步。
  //    初始 4 车占 (2,6)(3,6)(4,6)(5,6)，段0=2..5、段1=SW、段2=7..10
  const segClearedSeq: number[] = [];
  const grantSnap = () => grantOf(h.state, IL.r1)?.segmentStatus.join('|') ?? '';
  for (let step = 1; step <= 4; step++) {
    const mv = h.act({ type: 'move', vehicleId: IL.l1, end: 'tail' });
    if (!mv.ok) {
      check(`长列第 ${step} 步东行成功`, false, mv.rejection?.message ?? '');
      break;
    }
    const g = grantOf(h.state, IL.r1);
    if (g) g.segmentStatus.forEach((s, i) => { if (s === 'cleared' && !segClearedSeq.includes(i)) segClearedSeq.push(i); });
  }
  // 4 步后：L1(6,6) W1(7,6) W2(8,6) W3(9,6)
  check('长列 4 步后机车压岔尖 (6,6)、尾车在出口段 (9,6)', h.pos('il-w3') === '9,6' && h.pos('il-l1') === '6,6', `L1=${h.pos('il-l1')} W3=${h.pos('il-w3')}`);
  const gMid = grantOf(h.state, IL.r1)!;
  check('入口段（段0）已按尾车清出并放锁', gMid.segmentStatus[0] === 'cleared', `status=${grantSnap()}`);
  check('清出顺序严格为入口段先清（段0 先于段1/段2）', segClearedSeq[0] === 0, `cleared order=${segClearedSeq.join()}`);
  check('入口岔 SW 仍被持锁（长列机车正压着岔尖）', gMid.segmentStatus[1] === 'held' && locksOnCell(h.state, IL.sw).length > 0, `SW held=${gMid.segmentStatus[1]}`);
  check('出口段（段2）仍持锁，尾车尚未清出', gMid.segmentStatus[2] === 'held', `status=${grantSnap()}`);

  // 5) 关键场景：入口段已空出但 SW/出口段仍锁。此时乙机 R2 仍不能获准（SW 锁未放）。
  const r2StillBlocked = h.act({ type: 'routeRequest', routeId: IL.r2, vehicleId: IL.l2, release: 'segmented' });
  check('入口段空出但入口岔仍锁时，第二列 R2 仍被拒', !r2StillBlocked.ok, r2StillBlocked.rejection?.code ?? '');

  // 再推一步（第 5 步）：L1 6->7 清出 SW，W3 9->10；整列 (7,6)(8,6)(9,6)(10,6)
  h.act({ type: 'move', vehicleId: IL.l1, end: 'tail' });
  const gSwClear = grantOf(h.state, IL.r1)!;
  check('尾车清出后道岔段（段1）放锁', gSwClear.segmentStatus[1] === 'cleared' && locksOnCell(h.state, IL.sw).length === 0, `SW status=${gSwClear.segmentStatus[1]}`);
  check('出口段仍持锁（长列仍在 7..10），保留锁集合=段2 资源', gSwClear.segmentStatus[2] === 'held', `held seg2=${gSwClear.segments[2].join()}`);

  // 6) 记录第二列可获准时刻：此刻 SW 已放锁、R2 资源与段2不冲突 → R2 申请成功
  const allowedAtSeq = h.state.seq;
  const r2ok = h.act({ type: 'routeRequest', routeId: IL.r2, vehicleId: IL.l2, release: 'segmented' });
  check(`第二列在第 ${allowedAtSeq} 次裁决后可获准 R2（入口岔已放锁）`, r2ok.ok, r2ok.rejection?.message ?? '');
  const g2 = grantOf(h.state, IL.r2);
  check('获准时刻长列保留锁集合仅为出口段段2（7..10）', g2 !== null && grantOf(h.state, IL.r1)?.segmentStatus[2] === 'held', `R1 status=${grantOf(h.state, IL.r1)?.segmentStatus.join('|')}`);
  check('R2 与 R1 共存且锁集合不相交（R2 用 6,4/6,5/SW/5,6；R1 仅剩 7..10）', g2 !== null && !g2.resources.some((r) => grantOf(h.state, IL.r1)?.segments[2].includes(r)), 'lock sets disjoint');

  // 7) 整路方式对照：取消 R2（未真正进入，直接释放），改用 whole 重新申请验证整路锁语义
  h.act({ type: 'routeCancel', routeId: IL.r2 });
  check('R2 未进入即取消，授权直接释放', grantOf(h.state, IL.r2) === null, 'released');
  const whole = h.act({ type: 'routeRequest', routeId: IL.r2, vehicleId: IL.l2, release: 'whole' });
  check('整路(whole)协议 R2 申请成功且只有 1 个资源段', whole.ok && grantOf(h.state, IL.r2)?.segments.length === 1, whole.rejection?.message ?? '');
  h.act({ type: 'routeCancel', routeId: IL.r2 }); // 未进入，直接释放

  // 8) 倒退入已释放段拒绝：5 次尾推后长列 (7,6)(8,6)(9,6)(10,6)，SW 段已清出放锁。
  //    head 端移动令机车 L1 向西倒退，目标格正是已清出的 SW(6,6) → 拒绝，须重新申请。
  const reverseIntoCleared = h.act({ type: 'move', vehicleId: IL.l1, end: 'head' });
  check('倒退回已释放的道岔段被拒（须重新申请，不能用旧进路）', !reverseIntoCleared.ok && reverseIntoCleared.rejection?.code === 'ROUTE_ENTRY_MISMATCH', reverseIntoCleared.rejection?.code ?? reverseIntoCleared.rejection?.message ?? '');
  check('倒退拒绝后车串位置冻结，机车仍在 (7,6)', h.pos('il-l1') === '7,6', `L1=${h.pos('il-l1')}`);

  // 9) 重新申请 R1（旧授权仍在且车串身份未变 → 重复申请拒绝；须先取消旧授权）
  const dup = h.act({ type: 'routeRequest', routeId: IL.r1, vehicleId: IL.l1, release: 'segmented' });
  check('未取消的有效旧进路上重复申请被 ROUTE_DUP_GRANT 拒绝', !dup.ok && dup.rejection?.code === 'ROUTE_DUP_GRANT', dup.rejection?.code ?? '');

  return h.result(
    'interlocking-release',
    '进路联锁：长列分段释放·第二列获准时刻·保留锁·倒退拒绝',
    h.assertions.every((a) => a.pass) ? '分段释放与获准时刻全部符合' : '存在失败断言',
    t0,
  );
}

// ---------------- H. 进路联锁：交叉进路请求序、回执失效、挂脱重核、存档往返 ----------------

function runInterlockingLifecycle(): CheckResult {
  const t0 = Date.now();
  const h = new Harness(LEVEL_INTERLOCKING);
  const check = (name: string, cond: boolean, detail: string) => h.check(name, cond, detail);

  // 同刻交叉进路按明确请求序处理：先 R1 后 R2，R1 整条确认，R2 因锁冲突整条失败
  const r1 = h.act({ type: 'routeRequest', routeId: IL.r1, vehicleId: IL.l1, release: 'whole' });
  check('交叉请求序第 1 条 R1 整条确认', r1.ok && grantOf(h.state, IL.r1) !== null, r1.rejection?.message ?? '');
  const receipt1 = grantOf(h.state, IL.r1)?.grantedSeq;
  const r2 = h.act({ type: 'routeRequest', routeId: IL.r2, vehicleId: IL.l2, release: 'whole' });
  check('交叉请求序第 2 条 R2 因冲突整条失败（无半条锁）', !r2.ok && grantOf(h.state, IL.r2) === null, r2.rejection?.code ?? '');

  // 旧成功回执在授权撤销后不得再给车串授权：取消 R1（未进入→释放），回执作废
  h.act({ type: 'routeCancel', routeId: IL.r1 });
  check('取消后 R1 授权不存在，旧回执 #' + receipt1 + ' 失效', grantOf(h.state, IL.r1) === null, `receipt=${receipt1}`);
  const cancelAgain = h.act({ type: 'routeCancel', routeId: IL.r1 });
  check('对已撤销进路再取消返回 ROUTE_NOT_FOUND（旧回执无效）', !cancelAgain.ok && cancelAgain.rejection?.code === 'ROUTE_NOT_FOUND', cancelAgain.rejection?.code ?? '');

  // 挂/脱钩改变车串身份 → 既有进路进入待重核；分离的无机车货车不获得通行权
  const r1b = h.act({ type: 'routeRequest', routeId: IL.r1, vehicleId: IL.l1, release: 'segmented' });
  check('重新申请 R1 成功', r1b.ok, r1b.rejection?.message ?? '');
  // 脱开机车与首辆货车（il-l1 <-> il-w1）
  const uncouple = h.act({ type: 'uncouple', a: 'il-l1', b: 'il-w1' });
  check('脱钩成功', uncouple.ok, uncouple.rejection?.message ?? '');
  const afterUncouple = grantOf(h.state, IL.r1);
  check('脱钩后机车侧 R1 进入待重核', afterUncouple?.recheck?.reason === 'uncouple', afterUncouple?.recheck?.detail ?? '');
  check('待重核期间移动被 ROUTE_RECHECK_PENDING 拒绝', (() => {
    const x = h.act({ type: 'move', vehicleId: IL.l1, end: 'tail' });
    return !x.ok && x.rejection?.code === 'ROUTE_RECHECK_PENDING';
  })(), 'recheck blocks move');
  // 分离出的无机车货车链（il-w1,w2,w3）不能取得任何进路授权
  const wagonApply = h.act({ type: 'routeRequest', routeId: IL.r2, vehicleId: 'il-w1', release: 'segmented' });
  check('无机车分离货车链申请进路被 ROUTE_NO_LOCO 拒绝', !wagonApply.ok && wagonApply.rejection?.code === 'ROUTE_NO_LOCO', wagonApply.rejection?.code ?? '');

  // 分离状态下机车侧重新申请仍受完整原子校验：路径 3..5 被分离货车占用 → 拒绝，授权保持待重核
  const reapplyBlocked = h.act({ type: 'routeRequest', routeId: IL.r1, vehicleId: IL.l1, release: 'segmented' });
  check('分离占用路径时重新申请被 ROUTE_CELL_OCCUPIED 拒绝（重申请不跳过原子校验）', !reapplyBlocked.ok && reapplyBlocked.rejection?.code === 'ROUTE_CELL_OCCUPIED', reapplyBlocked.rejection?.code ?? '');
  check('被拒后原授权仍处于待重核', grantOf(h.state, IL.r1)?.recheck !== null, 'still recheck');

  // 重新挂接恢复车串身份 → 进路进入挂接待重核
  const couple = h.act({ type: 'couple', a: 'il-l1', b: 'il-w1' });
  check('重新挂接成功', couple.ok, couple.rejection?.message ?? '');
  check('挂接后 R1 进入挂接待重核（不自动给合并整串放行）', grantOf(h.state, IL.r1)?.recheck?.reason === 'couple', grantOf(h.state, IL.r1)?.recheck?.detail ?? '');

  // 受控重新安排：车串复原且占格相容，重新申请取代待重核授权
  const reapply = h.act({ type: 'routeRequest', routeId: IL.r1, vehicleId: IL.l1, release: 'segmented' });
  check('重新申请取代待重核授权，recheck 清除', reapply.ok && grantOf(h.state, IL.r1)?.recheck === null, reapply.rejection?.message ?? '');
  check('重核后授权车串身份恢复为完整 4 节', grantOf(h.state, IL.r1)?.chainSignature.join() === IL.chain1.join(), grantOf(h.state, IL.r1)?.chainSignature.join() ?? '');

  // 检查视图：谁占用、谁持锁、哪段已清、阻塞原因
  const insp = inspectRoute(h.state, LEVEL_INTERLOCKING, IL.r1);
  check('进路检查返回逐格占用/持锁/段状态', insp !== null && insp.cells.length === LEVEL_INTERLOCKING.routes[0].path.length, `cells=${insp?.cells.length}`);
  const lockedCell = insp?.cells.find((c) => c.heldByRouteIds.includes(IL.r1));
  check('检查视图能指出持锁格与段索引', lockedCell !== undefined && lockedCell.segmentIndex !== null, JSON.stringify(lockedCell));

  return h.result(
    'interlocking-lifecycle',
    '进路联锁：交叉请求序·回执失效·挂脱待重核·检查视图',
    h.assertions.every((a) => a.pass) ? '生命周期与身份规则全部符合' : '存在失败断言',
    t0,
  );
}

// ---------------- I. 进路联锁存档往返（占用/锁/岔位/可执行动作相符） ----------------

async function runInterlockingSave(): Promise<CheckResult> {
  const t0 = Date.now();
  const assertions: Assertion[] = [];
  const check = (name: string, cond: boolean, detail: string) => assertions.push({ name, pass: !!cond, detail });
  try {
    await idb.purgeScenarioRecords();
    const h = new Harness(LEVEL_INTERLOCKING);
    h.act({ type: 'routeRequest', routeId: IL.r1, vehicleId: IL.l1, release: 'segmented' });
    // 4 次尾推：长列 (6,6)(7,6)(8,6)(9,6)，入口段已清、道岔段仍持锁（机车压岔尖）
    for (let i = 0; i < 4; i++) h.act({ type: 'move', vehicleId: IL.l1, end: 'tail' });
    const s = h.state;
    const grant = grantOf(s, IL.r1);
    check('存档前存在带分段状态的进路授权（入口段已清、岔段持锁）', grant !== null && grant.segmentStatus[0] === 'cleared' && grant.segmentStatus[1] === 'held', `status=${grant?.segmentStatus.join('|')}`);
    const snapshot = {
      vehicles: s.vehicles.map((v) => [v.id, v.cellId]),
      choice: (s.cells.find((c) => c.id === IL.sw) as { choice: string }).choice,
      grants: s.routeGrants.map((g) => ({ id: g.routeId, seg: g.segmentStatus, sig: g.chainSignature })),
    };

    const scnLevel: Level = { ...LEVEL_INTERLOCKING, id: 'scn-interlocking-level', name: '自检-进路联锁' };
    s.levelId = scnLevel.id;
    await idb.saveProject(scnLevel);
    await idb.saveSession(s);
    const loaded = await idb.loadSession(scnLevel.id);
    check('读回运行态含进路授权与分段状态', loaded !== undefined && loaded.routeGrants.length === 1, `grants=${loaded?.routeGrants.length}`);
    check('读回后占用、岔位、锁与存档前相符',
      !!loaded &&
      JSON.stringify(loaded.vehicles.map((v) => [v.id, v.cellId])) === JSON.stringify(snapshot.vehicles) &&
      (loaded.cells.find((c) => c.id === IL.sw) as { choice: string }).choice === snapshot.choice &&
      JSON.stringify(loaded.routeGrants.map((g) => ({ id: g.routeId, seg: g.segmentStatus, sig: g.chainSignature }))) === JSON.stringify(snapshot.grants),
      'occupancy/locks/choice match');
    // 读回后可执行动作相符：待重核为否时沿进路可继续推进，已清出段倒退仍被拒
    if (loaded) {
      const forward = dispatch(scnLevel, loaded, { type: 'move', vehicleId: IL.l1, end: 'tail' });
      check('读回后沿授权进路可继续裁决移动', forward.ok, forward.rejection?.message ?? '');
      const back = dispatch(scnLevel, forward.state, { type: 'move', vehicleId: IL.l1, end: 'head' });
      check('读回后倒回已清出段仍被拒（联锁状态完整恢复）', !back.ok && back.rejection?.code === 'ROUTE_ENTRY_MISMATCH', back.rejection?.code ?? '');
    }
    await idb.purgeScenarioRecords();
    check('自检专用记录已清理', !(await idb.loadSession(scnLevel.id)), 'cleanup ok');
  } catch (e) {
    check('联锁存档自检无异常', false, e instanceof Error ? e.message : String(e));
  }
  const ok = assertions.every((a) => a.pass);
  return {
    id: 'interlocking-save',
    title: '进路联锁存档往返（占用/锁/岔位/动作相符）',
    ok,
    summary: ok ? '授权、分段锁、岔位与占格持久化并恢复一致' : '联锁存档检查失败',
    assertions,
    ms: Date.now() - t0,
  };
}

// ---------------- J. 进路定义校验（重复格/不连续/资源缺口） ----------------

function runRouteSpecValidation(): CheckResult {
  const t0 = Date.now();
  const h = new Harness(LEVEL_INTERLOCKING);
  const check = (name: string, cond: boolean, detail: string) => h.check(name, cond, detail);
  const base = LEVEL_INTERLOCKING.routes[0];

  const dup: RouteSpec = { ...base, path: [...base.path, base.path[1]], resources: [...base.resources, base.path[1]] };
  check('路径重复格被 ROUTE_BAD_PATH 拒绝', validateRouteSpec(h.state.cells, dup)?.code === 'ROUTE_BAD_PATH', 'dup cell');

  const broken: RouteSpec = { ...base, path: [base.path[0], base.path[2]], resources: [base.path[0], base.path[2]] };
  check('不连续格路径被拒绝', validateRouteSpec(h.state.cells, broken)?.code === 'ROUTE_BAD_PATH', 'non-contiguous');

  const gap: RouteSpec = { ...base, resources: base.resources.slice(1) };
  check('冲突资源未覆盖路径格被拒绝', validateRouteSpec(h.state.cells, gap)?.code === 'ROUTE_BAD_PATH', 'resource gap');

  // 无机车静止链不能申请：构造移除机车的派生关卡（只剩 w1-w2-w3 静止货车链）
  const noLocoLevel: Level = {
    ...LEVEL_INTERLOCKING,
    id: 'test-no-loco-chain',
    vehicles: LEVEL_INTERLOCKING.vehicles.filter((v) => v.kind === 'wagon'),
    links: LEVEL_INTERLOCKING.links.filter((lk) => lk.a !== IL.l1 && lk.b !== IL.l1),
  };
  const h2 = new Harness(noLocoLevel);
  const noLoco = h2.act({ type: 'routeRequest', routeId: IL.r1, vehicleId: 'il-w1', release: 'whole' });
  check('静止货车链申请进路被 ROUTE_NO_LOCO 拒绝', !noLoco.ok && noLoco.rejection?.code === 'ROUTE_NO_LOCO', noLoco.rejection?.code ?? '');

  // 不存在的进路
  const missing = h.act({ type: 'routeRequest', routeId: 'nope', vehicleId: IL.l1, release: 'whole' });
  check('未知进路返回 ROUTE_NOT_FOUND', !missing.ok && missing.rejection?.code === 'ROUTE_NOT_FOUND', missing.rejection?.code ?? '');

  return h.result('route-spec-validation', '进路定义与申请资格校验', h.assertions.every((a) => a.pass) ? '定义校验全部符合' : '存在失败', t0);
}

export async function runAllScenarios(): Promise<CheckResult[]> {
  const guard = async (
    id: string,
    title: string,
    fn: () => CheckResult | Promise<CheckResult>,
  ): Promise<CheckResult> => {
    try {
      return await fn();
    } catch (e) {
      return {
        id,
        title,
        ok: false,
        summary: '场景运行抛出异常',
        assertions: [{ name: '异常', pass: false, detail: e instanceof Error ? e.stack ?? e.message : String(e) }],
        ms: 0,
      };
    }
  };
  return [
    await guard('switch-narrative', '道岔叙事', runSwitchNarrative),
    await guard('collision', '撞占用格', runCollision),
    await guard('empty-hook', '脱空钩', runEmptyHook),
    await guard('two-locos', '两机车挂接', runTwoLocos),
    await guard('cross-switch-save', '跨岔保存', runCrossSwitchSave),
    await guard('loading-solution', '装车解法', runLoadingSolution),
    await guard('interlocking-release', '联锁分段释放', runInterlockingRelease),
    await guard('interlocking-lifecycle', '联锁生命周期', runInterlockingLifecycle),
    await guard('interlocking-save', '联锁存档往返', runInterlockingSave),
    await guard('route-spec-validation', '进路定义校验', runRouteSpecValidation),
  ];
}

export const SCENARIO_META = [
  { id: 'switch-narrative', title: '三车入岔 → 切岔 → 倒回' },
  { id: 'collision', title: '撞占用格' },
  { id: 'empty-hook', title: '脱空钩' },
  { id: 'two-locos', title: '两机车挂接' },
  { id: 'cross-switch-save', title: '保存中跨岔（IndexedDB）' },
  { id: 'loading-solution', title: '装车关卡完整解法' },
  { id: 'interlocking-release', title: '联锁：分段释放与获准时刻' },
  { id: 'interlocking-lifecycle', title: '联锁：交叉序/回执/挂脱重核' },
  { id: 'interlocking-save', title: '联锁：存档往返' },
  { id: 'route-spec-validation', title: '进路定义与资格校验' },
] as const;
