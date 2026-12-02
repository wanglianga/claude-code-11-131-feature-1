import { useMemo, useState } from 'react';
import { Studio } from '../state/studio';
import { cellById, activeBranch } from '../engine/grid';
import { inspectRoute } from '../engine/routes';
import { RouteGrant, RouteSpec, SwitchCell } from '../engine/types';

const ROUTE_HUES = ['#38bdf8', '#f472b6', '#a78bfa', '#34d399', '#fbbf24', '#fb923c'];

function switchText(c: SwitchCell): string {
  return `岔位 ${c.choice}（干↔${c.choice === 'A' ? '支A' : '支B'} ${activeBranch(c)}）`;
}

function grantBadge(g: RouteGrant | null): { text: string; cls: string } {
  if (!g) return { text: '未授权', cls: 'tag-gray' };
  if (g.recheck) return { text: '待重核', cls: 'tag-amber' };
  if (g.halted) return { text: '已挂起', cls: 'tag-red' };
  const cleared = g.segmentStatus.filter((x) => x === 'cleared').length;
  if (g.release === 'whole') return { text: '整路锁持有', cls: 'tag-blue' };
  return { text: `分段锁 ${cleared}/${g.segments.length} 段已清`, cls: 'tag-green' };
}

function RouteCard({ s, spec, index }: { s: Studio; spec: RouteSpec; index: number }) {
  const [open, setOpen] = useState(false);
  const hue = ROUTE_HUES[index % ROUTE_HUES.length];
  const game = s.play!;
  const grant = game.routeGrants.find((g) => g.routeId === spec.id) ?? null;
  const badge = grantBadge(grant);
  const insp = useMemo(
    () => (open ? inspectRoute(game, s.doc, spec.id) : null),
    [open, game, s.doc, spec.id],
  );

  return (
    <div className="route-card" style={{ borderLeftColor: hue }}>
      <div className="route-head" onClick={() => setOpen((v) => !v)} role="button" tabIndex={0}>
        <div className="route-title">
          <span className="route-dot" style={{ background: hue }} />
          <b>{spec.name}</b>
          <span className={`tag ${badge.cls}`}>{badge.text}</span>
        </div>
        <div className="muted small">
          入口 {spec.entryCellId.replace('cell-', '(').replace('-', ',')}) · {spec.path.length} 格连续路径 ·{' '}
          {spec.switchReqs.length} 个要求道岔
        </div>
      </div>

      <div className="route-reqs">
        {spec.switchReqs.map((req) => {
          const c = cellById(game.cells, req.cellId);
          const now = c && c.kind === 'switch' ? c.choice : '?';
          const match = now === req.choice;
          return (
            <span key={req.cellId} className={`tag ${match ? 'tag-green' : 'tag-amber'}`}>
              {req.cellId.replace('cell-', '道岔(').replace('-', ',')}) 要求 {req.choice}（当前 {now}）
            </span>
          );
        })}
      </div>

      <div className="btn-row">
        <button className="btn btn-small btn-primary" disabled={s.demoRunning} onClick={() => s.requestRoute(spec.id, 'segmented')}>
          申请（分段释放）
        </button>
        <button className="btn btn-small" disabled={s.demoRunning} onClick={() => s.requestRoute(spec.id, 'whole')}>
          申请（整路锁）
        </button>
        <button className="btn btn-small btn-danger" disabled={s.demoRunning || !grant} onClick={() => s.cancelRoute(spec.id)}>
          取消
        </button>
      </div>

      {grant && (
        <div className="route-segments">
          {grant.segments.map((seg, i) => (
            <span key={i} className={`seg-chip ${grant.segmentStatus[i]}`}>
              段 {i + 1}：{grant.segmentStatus[i] === 'cleared' ? '已清出放锁' : '持锁'}（{seg.length} 资源）
            </span>
          ))}
          {grant.recheck && <div className="hint-line warn">待重核：{grant.recheck.detail}</div>}
          {grant.halted && <div className="hint-line warn">已取消且车串进入：仅停止推进，锁保持至车辆清出或受控重新申请。</div>}
        </div>
      )}

      {open && insp && (
        <div className="route-inspect">
          <div className="muted small">逐格检查（谁占用 · 谁持锁 · 段状态）：</div>
          {insp.cells.map((c) => {
            const cell = cellById(game.cells, c.cellId);
            const occ = c.occupantVehicleIds
              .map((id) => game.vehicles.find((v) => v.id === id)?.label ?? id)
              .join('、');
            return (
              <div key={c.cellId} className={`inspect-row ${c.heldByRouteIds.length ? 'locked' : ''}`}>
                <span className="inspect-coord">
                  {cell ? `(${cell.x},${cell.y})` : c.cellId}
                  {cell?.kind === 'switch' ? ` · ${switchText(cell)}` : ''}
                </span>
                <span className={occ ? 'inspect-occ' : 'muted'}>{occ ? `占用：${occ}` : '空格'}</span>
                <span className={c.heldByRouteIds.length ? 'inspect-lock' : 'muted'}>
                  {c.heldByRouteIds.length ? `持锁：${c.heldByRouteIds.join('、')}` : '无锁'}
                </span>
                <span className={`tag ${c.segmentCleared ? 'tag-green' : c.segmentIndex === null ? 'tag-gray' : 'tag-blue'}`}>
                  {c.segmentIndex === null ? '无段' : `段${c.segmentIndex + 1} ${c.segmentCleared ? '已清' : '持锁'}`}
                </span>
              </div>
            );
          })}
          {insp.blockers.length > 0 && (
            <div className="hint-line error">
              阻塞原因：{insp.blockers.map((b) => b.message).join('；')}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function RoutePanel({ s }: { s: Studio }) {
  const routes = s.doc.routes ?? [];
  if (routes.length === 0) {
    return (
      <section className="card">
        <h3>进路联锁（先排进路再放行）</h3>
        <div className="muted small">
          本工程没有定义进路。进路包含入口、连续格路径（不重复格）、要求岔位与冲突资源；
          可在带道岔的内置关「进路联锁 · 两机车共用道岔」中体验。
        </div>
      </section>
    );
  }
  return (
    <section className="card">
      <h3>进路联锁（先排进路再放行）</h3>
      <div className="muted small">
        申请是原子的：路径格未被他车占用（自身允许占入口/连续前缀）、岔位可设置、冲突资源未锁，
        才会同时扳岔并授予所选车串通行；失败不留半条锁。整路锁少维护，分段释放按整串最后一车清出放锁。
      </div>
      <div className="route-list">
        {routes.map((spec, i) => (
          <RouteCard key={spec.id} s={s} spec={spec} index={i} />
        ))}
      </div>
    </section>
  );
}
