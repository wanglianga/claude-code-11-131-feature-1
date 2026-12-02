// 调车轨道工坊 —— 核心领域类型
// 坐标系：x 向右为东，y 向下为南；Dir 0=N(上) 1=E(右) 2=S(下) 3=W(左)

export type Dir = 0 | 1 | 2 | 3;

export const DIR_VEC: Record<Dir, { dx: number; dy: number }> = {
  0: { dx: 0, dy: -1 },
  1: { dx: 1, dy: 0 },
  2: { dx: 0, dy: 1 },
  3: { dx: -1, dy: 0 },
};

export const DIR_LABEL: Record<Dir, string> = { 0: '北', 1: '东', 2: '南', 3: '西' };

export function opposite(d: Dir): Dir {
  return ((d + 2) % 4) as Dir;
}

export function dirBetween(ax: number, ay: number, bx: number, by: number): Dir | null {
  const dx = bx - ax;
  const dy = by - ay;
  if (dx === 0 && dy === -1) return 0;
  if (dx === 1 && dy === 0) return 1;
  if (dx === 0 && dy === 1) return 2;
  if (dx === -1 && dy === 0) return 3;
  return null;
}

export function coordKey(x: number, y: number): string {
  return `${x},${y}`;
}

export function cellCoordId(x: number, y: number): string {
  return `cell-${x}-${y}`;
}

// ---- 颜色 ----

export type ColorId =
  | 'red'
  | 'orange'
  | 'yellow'
  | 'green'
  | 'cyan'
  | 'blue'
  | 'purple'
  | 'pink'
  | 'brown'
  | 'gray'
  | 'navy';

export interface ColorSpec {
  body: string;
  dark: string;
  light: string;
  name: string;
}

export const COLORS: Record<ColorId, ColorSpec> = {
  red: { body: '#e0524a', dark: '#9c2f28', light: '#f3a39d', name: '红' },
  orange: { body: '#e8893c', dark: '#a85a1d', light: '#f5c391', name: '橙' },
  yellow: { body: '#f2c94c', dark: '#b08a1e', light: '#fae6a3', name: '黄' },
  green: { body: '#4caf72', dark: '#2c7a4c', light: '#a7dcbd', name: '绿' },
  cyan: { body: '#3bb6c9', dark: '#1f7686', light: '#a3e2ec', name: '青' },
  blue: { body: '#4a7fe0', dark: '#2c53a3', light: '#a9c2f5', name: '蓝' },
  purple: { body: '#9b6bd6', dark: '#66419c', light: '#cfb8ef', name: '紫' },
  pink: { body: '#e578b4', dark: '#a33d78', light: '#f5b8da', name: '粉' },
  brown: { body: '#9c6b43', dark: '#6b4527', light: '#d3b08f', name: '棕' },
  gray: { body: '#8b93a1', dark: '#565d6b', light: '#c6ccd6', name: '灰' },
  navy: { body: '#33415c', dark: '#1d2740', light: '#8b9bb8', name: '深蓝' },
};

export const COLOR_IDS = Object.keys(COLORS) as ColorId[];

// ---- 轨道格 ----

/** 普通格：恰好两个端口（直线或弯轨） */
export interface PlainCell {
  id: string;
  kind: 'plain';
  x: number;
  y: number;
  ports: [Dir, Dir];
}

/** 道岔格：一个干端 + 两个支端；choice 决定当前接通干端与哪一支端 */
export interface SwitchCell {
  id: string;
  kind: 'switch';
  x: number;
  y: number;
  trunk: Dir;
  branchA: Dir;
  branchB: Dir;
  choice: 'A' | 'B';
}

/** 车挡/尽头格：只有一个端口 */
export interface BufferCell {
  id: string;
  kind: 'buffer';
  x: number;
  y: number;
  port: Dir;
}

export type Cell = PlainCell | SwitchCell | BufferCell;

// ---- 车辆与连接 ----

export type VehicleKind = 'loco' | 'wagon';

export interface Vehicle {
  id: string;
  kind: VehicleKind;
  color: ColorId;
  label: string;
  cellId: string;
  /** 机车车头朝向（格端口方向）；单车移动时作为朝向语义，进入车列后由车串几何决定出口 */
  facing: Dir;
}

export interface Link {
  id: string;
  a: string;
  b: string;
  /** 挂接发生时的动作序号，用于“哪次挂接造成堵路”的归因 */
  bornSeq?: number;
}

// ---- 终点目标股道 ----

export interface ExpectSpec {
  match: 'color' | 'id';
  value: string;
}

export interface GoalTrack {
  id: string;
  name: string;
  /** 读序：从第 0 格开始逐格比对 */
  cells: string[];
  expects: ExpectSpec[];
}

// ---- 动作与状态 ----

export type MoveEnd = 'head' | 'tail';

export type Action =
  | { type: 'move'; vehicleId: string; end: MoveEnd }
  | { type: 'switch'; cellId: string }
  | { type: 'couple'; a: string; b: string }
  | { type: 'uncouple'; linkId?: string; a?: string; b?: string }
  // ---- 进路联锁 ----
  | { type: 'routeRequest'; routeId: string; vehicleId: string; release: RouteReleaseMode }
  | { type: 'routeCancel'; routeId: string };

// ---- 进路联锁（route interlocking） ----

/** 释放协议：整路一次锁到列车完全离开；或按尾车清出的资源段分段释放 */
export type RouteReleaseMode = 'whole' | 'segmented';

/** 进路内道岔的要求岔位 */
export interface RouteSwitchReq {
  cellId: string;
  choice: 'A' | 'B';
}

/**
 * 进路定义（作者/用户数据，可随关卡保存）：
 * 入口 entryCellId、连续格路径 path（格 id 序列，相邻接通、不重复格）、
 * 要求岔位 switchReqs、冲突资源 resources（格/道岔/区段标识）。
 */
export interface RouteSpec {
  id: string;
  name: string;
  entryCellId: string;
  /** 连续格路径，含入口格，每格至多出现一次 */
  path: string[];
  switchReqs: RouteSwitchReq[];
  /** 冲突资源标识：默认按格 id；道岔格同时是道岔资源 */
  resources: string[];
  /** 分段释放时的资源段（resources 的有序分组）；不填则每道岔/格自成一段 */
  segments?: string[][];
}

/** 资源段的清出状态（分段释放用，以整串最后一车清出为准） */
export type RouteSegmentStatus = 'held' | 'cleared';

/** 运行态中的进路授权（GameState.routes 元素） */
export interface RouteGrant {
  routeId: string;
  name: string;
  release: RouteReleaseMode;
  /** 被授予通行的车串：申请时刻车串完整车辆 id 有序序列（身份快照） */
  chainSignature: string[];
  /** 授权时车串中的机车 id（用于展示；无机车的静止链不会被授权） */
  locoId: string | null;
  entryCellId: string;
  path: string[];
  switchReqs: RouteSwitchReq[];
  resources: string[];
  segments: string[][];
  /** 各资源段当前状态，索引与 segments 对齐 */
  segmentStatus: RouteSegmentStatus[];
  /** 各资源段是否曾被本车串占用（只有曾进入又空出的段才允许清出放锁） */
  segmentEntered: boolean[];
  /** 授权时刻本车串已落在路径上的格（基线）；用于判断授权后是否真正进入过 */
  baselinePathCells: string[];
  /** 车串授权后是否已移动进入过进路（越过基线）；决定取消时直接释放还是挂起 */
  entered: boolean;
  /** 挂/脱钩改变车串身份后进入待重核；重核通过前不得继续推进 */
  recheck: RouteRecheck | null;
  /** 取消但已进入：仅停止继续推进，锁保持至车辆清出或受控重新安排 */
  halted: boolean;
  grantedSeq: number;
}

/** 待重核信息：车串身份因挂接/脱钩发生变化 */
export interface RouteRecheck {
  reason: 'couple' | 'uncouple';
  /** 变化后当前车串 id 序列 */
  currentSignature: string[];
  sinceSeq: number;
  detail: string;
}

/** 进路检查（谁占用、谁持锁、哪段已清、阻塞原因）的单格视图 */
export interface RouteCellInspection {
  cellId: string;
  occupantVehicleIds: string[];
  /** 持有该格资源锁的进路授权 id 列表 */
  heldByRouteIds: string[];
  segmentIndex: number | null;
  segmentCleared: boolean | null;
}

export interface RouteBlocker {
  kind: 'occupied' | 'switch' | 'resource' | 'chain' | 'route';
  message: string;
  cellId?: string;
  vehicleId?: string;
  routeId?: string;
}

export type RejectCode =
  | 'VEHICLE_NOT_FOUND'
  | 'CELL_NOT_FOUND'
  | 'NOT_SWITCH'
  | 'NO_TRACK'
  | 'SWITCH_INCOMPATIBLE'
  | 'DEAD_END'
  | 'OCCUPIED'
  | 'CHAIN_BROKEN'
  | 'SWITCH_OCCUPIED'
  | 'COUPLE_SAME_CHAIN'
  | 'NOT_ENDPOINT'
  | 'NOT_ADJACENT'
  | 'TWO_LOCOMOTIVES'
  | 'NO_LINK'
  | 'BAD_ACTION'
  // ---- 进路联锁 ----
  | 'ROUTE_NOT_FOUND'
  | 'ROUTE_BAD_PATH'
  | 'ROUTE_DUP_GRANT'
  | 'ROUTE_CELL_OCCUPIED'
  | 'ROUTE_SWITCH_LOCKED'
  | 'ROUTE_RESOURCE_LOCKED'
  | 'ROUTE_NO_LOCO'
  | 'ROUTE_RECHECK_PENDING'
  | 'ROUTE_HALTED'
  | 'ROUTE_NOT_AUTHORIZED'
  | 'ROUTE_SWITCH_OCCUPIED'
  | 'ROUTE_ENTRY_MISMATCH'
  | 'ROUTE_OLD_RECEIPT';

export interface Rejection {
  code: RejectCode;
  message: string;
  seq: number;
  cellId?: string;
  vehicleId?: string;
  detail?: Record<string, unknown>;
}

export interface LogEntry {
  seq: number;
  ok: boolean;
  action: string;
  code?: RejectCode;
  message: string;
  time: number;
}

export interface AnimMove {
  vehicleId: string;
  fromCellId: string;
  toCellId: string;
  fx: number;
  fy: number;
  tx: number;
  ty: number;
}

export interface MoveAnim {
  seq: number;
  end: MoveEnd;
  moves: AnimMove[];
}

/** 关卡工程（作者数据，可序列化到 IndexedDB） */
export interface Level {
  id: string;
  name: string;
  author?: string;
  description: string;
  width: number;
  height: number;
  cells: Cell[];
  vehicles: Vehicle[];
  links: Link[];
  goals: GoalTrack[];
  /** 进路联锁定义（入口/连续格路径/要求岔位/冲突资源），试玩时据此申请授权 */
  routes: RouteSpec[];
  /** 已验证可完成的脚本解法（内置关卡附带，应用内可播放） */
  solution?: Action[];
  tags?: string[];
  builtin?: boolean;
  createdAt: number;
  updatedAt: number;
}

/** 试玩运行态：道岔岔位、车辆格位、连接、日志都在其中 */
export interface GameState {
  levelId: string;
  cells: Cell[];
  vehicles: Vehicle[];
  links: Link[];
  seq: number;
  log: LogEntry[];
  lastError: Rejection | null;
  lastMove: MoveAnim | null;
  won: boolean;
  winSeq?: number;
  /** 进路联锁：当前持有的进路授权（含分段状态、待重核、取消挂起） */
  routeGrants: RouteGrant[];
  /** 已累计颁发的进路授权回执序号（旧回执在授权撤销后不再有效） */
  routeReceiptSeq: number;
}
