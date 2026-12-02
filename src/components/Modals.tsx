import { useEffect, useState } from 'react';
import { Studio } from '../state/studio';
import { CheckResult, runAllScenarios } from '../engine/scenarios';
import { Level } from '../engine/types';

function ModalShell({ title, onClose, children, wide }: { title: string; onClose: () => void; children: React.ReactNode; wide?: boolean }) {
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className={`modal ${wide ? 'wide' : ''}`} onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h2>{title}</h2>
          <button className="modal-close" onClick={onClose}>✕</button>
        </div>
        <div className="modal-body">{children}</div>
      </div>
    </div>
  );
}

export function LibraryModal({ s }: { s: Studio }) {
  return (
    <ModalShell title="工程库 · 内置关卡与 IndexedDB 工程" onClose={() => s.setModal(null)} wide>
      <div className="btn-row">
        <button className="btn btn-primary" onClick={s.newProject}>＋ 新建空白工程</button>
        <span className="muted small">工程保存在浏览器 IndexedDB（数据库 {`rail-yard-shunting-studio`}），不上传任何服务器。</span>
      </div>
      <div className="lib-list">
        {s.levels.map((lv: Level) => (
          <div key={lv.id} className="lib-card">
            <div className="lib-main">
              <div className="lib-title">
                {lv.name}
                {lv.builtin ? <span className="tag tag-blue">内置</span> : <span className="tag tag-green">已保存工程</span>}
                {lv.tags?.slice(0, 3).map((t) => (
                  <span key={t} className="tag">{t}</span>
                ))}
              </div>
              <div className="lib-desc">{lv.description}</div>
              <div className="muted small">
                {lv.width}×{lv.height} 格 · {lv.cells.length} 轨道格 · {lv.vehicles.length} 辆车 · {lv.goals.length} 条目标股道
                {lv.solution ? ' · 附带解法脚本' : ''}
              </div>
            </div>
            <div className="lib-actions">
              <button className="btn btn-primary" onClick={() => s.openLevel(lv, false)}>▶ 试玩</button>
              <button className="btn" onClick={() => s.openLevel(lv, true)}>✎ 编辑</button>
              {!lv.builtin && <button className="btn btn-danger" onClick={() => s.deleteProject(lv.id)}>删除</button>}
            </div>
          </div>
        ))}
      </div>
    </ModalShell>
  );
}

export function ChecksModal({ s }: { s: Studio }) {
  const [results, setResults] = useState<CheckResult[] | null>(null);
  const [running, setRunning] = useState(false);

  const run = async () => {
    setRunning(true);
    setResults(null);
    try {
      const r = await runAllScenarios();
      setResults(r);
    } finally {
      setRunning(false);
    }
  };

  useEffect(() => {
    void run();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const total = results?.reduce((n, r) => n + r.assertions.length, 0) ?? 0;
  const passed = results?.reduce((n, r) => n + r.assertions.filter((a) => a.pass).length, 0) ?? 0;

  return (
    <ModalShell title="可执行场景自检（引擎同一套断言剧本）" onClose={() => s.setModal(null)} wide>
      <div className="btn-row">
        <button className="btn btn-primary" onClick={run} disabled={running}>
          {running ? '正在运行…' : '↻ 重新运行全部检查'}
        </button>
        {results && (
          <span className={`check-summary ${passed === total ? 'all-pass' : 'has-fail'}`}>
            {results.filter((r) => r.ok).length}/{results.length} 场景通过 · {passed}/{total} 断言通过
          </span>
        )}
      </div>
      <div className="check-list">
        {running && <div className="muted">正在执行道岔叙事、撞占用、脱空钩、两机车、跨岔保存、装车解法与进路联锁（分段释放/生命周期/存档/定义校验）…</div>}
        {results?.map((r) => (
          <details key={r.id} className={`check-card ${r.ok ? 'pass' : 'fail'}`} open={!r.ok}>
            <summary>
              <span className={`check-icon ${r.ok ? 'ok' : 'fail'}`}>{r.ok ? '✓' : '✕'}</span>
              <b>{r.title}</b>
              <span className="muted small">{r.summary}（{r.assertions.length}）</span>
            </summary>
            <div className="assert-list">
              {r.assertions.map((a, i) => (
                <div key={i} className={`assert-row ${a.pass ? 'pass' : 'fail'}`}>
                  <span>{a.pass ? '✓' : '✕'}</span>
                  <div>
                    <div className="assert-name">{a.name}</div>
                    <div className="assert-detail">{a.detail}</div>
                  </div>
                </div>
              ))}
            </div>
          </details>
        ))}
      </div>
      <div className="muted small">
        这些检查与 <code>test/engine.test.ts</code> 中的 Vitest 用例共用 <code>src/engine/scenarios.ts</code>；
        跨岔保存检查会真实读写浏览器 IndexedDB（Node 下由 fake-indexeddb 提供）。
      </div>
    </ModalShell>
  );
}

export function HelpModal({ s }: { s: Studio }) {
  return (
    <ModalShell title="玩法与规则说明" onClose={() => s.setModal(null)} wide>
      <div className="help-grid">
        <section>
          <h3>目标</h3>
          <p>把不同颜色的货车送到指定目标股道，并按作者规定的<b>读序逐格</b>停好；机车不算货车。全部读格的颜色/身份与顺序正确、货车全部入位即过关。内置「装车作业 · 三色货车入线」是可完成的教学关，可点「▶ 播放解法」观看完整 21 步。</p>
        </section>
        <section>
          <h3>轨道与道岔</h3>
          <p>轨道由格组成，每格声明端口：普通格只有两端（直线/弯轨），道岔有一个干端和两个支端，当前只接通干端与所选支端。端口只与相邻格的相反端相连，不能跨空格。</p>
          <p>每格最多一辆车；车列是无环有序链，有固定两端和完整占格序列。前进/后退是沿序列向任一端推进一格；最前端按<b>入口端口 + 当前岔位</b>裁决唯一出口，不相容则整列拒绝并给出原因。</p>
        </section>
        <section>
          <h3>原子移动与切岔</h3>
          <p>一步先核验所有目标格为空、迁移后每对车辆仍沿相邻轨道连接，全部通过才整体迁移；动画只播放已裁决的一步。道岔格上有车时禁止切岔；尾车离开后才可切。倒行重新进入道岔时必须符合当时岔位，否则停住。已占据车串的路径不会因切岔重映射，也不会瞬移。</p>
        </section>
        <section>
          <h3>进路联锁（两机车共用道岔）</h3>
          <p>进路列出<b>入口、连续格路径（不重复格）、要求岔位与冲突资源</b>。申请是<b>原子</b>的：路径格未被其他车占用（本车串允许占入口及其连续前缀）、要求道岔岔位可设置、全部资源未被锁定时，才会同时扳定道岔并授予指定车串通行；任一不满足则整体失败，<b>不留下半条锁</b>。</p>
          <p>两种释放协议：<b>整路锁</b>把进路内全部道岔一次锁到列车完全离开，维护简单但入口已空的岔仍不能复用；<b>分段释放</b>按<b>整串最后一车</b>清出的资源段逐段放锁，让后车更早申请——绝不按机车头通过就放锁。两种协议都禁止占用道岔切换；倒退回已释放段之前必须重新申请，与另一车竞争时不能继续使用旧进路。</p>
          <p>取消未进入的进路直接释放全部锁；已进入的取消仅停止继续推进，锁保持到车辆清出或受控重新安排。挂接/脱钩改变车串身份时，既有进路进入<b>待重核</b>，分离出的无机车货车不会自动获得通行权。可展开进路卡片查看谁占用、谁持锁、哪个段已清及阻塞原因；重开存档后占用、锁、岔位与可执行动作保持一致。</p>
        </section>
        <section>
          <h3>挂接 / 脱钩</h3>
          <p>机车端部与相邻静止货车链端部隔一条接通轨道时可挂接；只能在车列端部连接；合并后一列至多一台机车（两机车挂接会被拒绝）。脱钩指定一处连接，机车一侧保持可动，另一侧原位静止。对不存在的连接脱钩即「脱空钩」，返回 NO_LINK。</p>
        </section>
        <section>
          <h3>创作与工程</h3>
          <p>切到「编辑」：用轨道/道岔/车挡工具画格，放置机车货车，用挂接/拆钩工具连车，用「目标读序」工具按顺序点格并为每格指定颜色或车辆身份。所有工程可保存到 IndexedDB，支持撤销/重做（Ctrl/⌘+Z、Ctrl/⌘+Shift+Z）。</p>
        </section>
        <section>
          <h3>验证入口</h3>
          <p>顶栏「场景自检」运行 10 组带断言的可执行例子（含三车入岔切岔倒回、撞占用、脱空钩、两机车、跨岔保存、装车解法，以及进路联锁的分段释放、生命周期、存档往返与定义校验）；命令行 <code>npm test</code> 运行同样的 Vitest 套件。本应用是抽象调车谜题，不模拟真实铁路安全规程。</p>
        </section>
      </div>
      <div className="btn-row">
        <button className="btn btn-primary" onClick={() => { s.setModal(null); s.openLevel(s.levels[0], false); }}>打开装车关卡</button>
        <button className="btn" onClick={() => s.setModal('checks')}>运行场景自检</button>
      </div>
    </ModalShell>
  );
}
