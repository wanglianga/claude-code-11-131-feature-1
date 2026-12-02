// @vitest-environment jsdom
// React 运行时冒烟：真实挂载 App，验证渲染、试玩动作、场景自检弹窗（含 IndexedDB）、工程库。
import 'fake-indexeddb/auto';
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { act } from 'react-dom/test-utils';
import { createRoot } from 'react-dom/client';
import App from '../src/App';

// jsdom 不实现 rAF，Board 动画钩子需要；并开启 React act 环境标记
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
if (!globalThis.requestAnimationFrame) {
  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) =>
    setTimeout(() => cb(performance.now()), 16) as unknown as number) as typeof requestAnimationFrame;
  globalThis.cancelAnimationFrame = ((id: number) => clearTimeout(id)) as typeof cancelAnimationFrame;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function buttonByText(text: string): HTMLButtonElement | undefined {
  return [...document.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes(text)) as
    | HTMLButtonElement
    | undefined;
}

async function clickButton(text: string): Promise<void> {
  const btn = buttonByText(text);
  expect(btn, `找不到按钮：${text}`).toBeTruthy();
  await act(async () => {
    btn!.click();
    await sleep(30);
  });
}

async function waitForText(text: string, timeoutMs = 15000): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if ((document.body.textContent ?? '').includes(text)) return;
    await act(async () => {
      await sleep(100);
    });
  }
  throw new Error(`等待文本超时：${text}`);
}

describe('App React 运行时冒烟', () => {
  let container: HTMLElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    document.body.innerHTML = '<div id="smoke-root"></div>';
    container = document.getElementById('smoke-root')!;
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
      await sleep(20);
    });
  });

  it('挂载后渲染棋盘、默认选中机车，首端推进改变车串坐标', async () => {
    await act(async () => {
      root.render(<App />);
      await sleep(120); // 等 IndexedDB 工程列表 effect
    });

    expect(document.body.textContent).toContain('调车轨道工坊');
    expect(document.querySelector('svg.board-svg')).toBeTruthy();
    // 默认关卡是装车关，默认选中机车 L1（车串面板显示完整名称与坐标 1,5）
    const coordNode = () => document.querySelector('.chain-coord')?.textContent ?? '';
    expect(document.body.textContent).toContain('L1 机车');
    expect(coordNode()).toBe('1,5');
    // 棋盘上有 SVG 轨道路径与车辆标签
    expect(document.querySelectorAll('.rail-line').length).toBeGreaterThan(10);

    // 点击「首端推进（H）」：机车 (1,5) -> (2,5)
    await clickButton('首端推进');
    await sleep(340); // 等动画钩子跑完
    expect(document.body.textContent).toContain('第 1 次裁决');
    expect(coordNode()).toBe('2,5');
    // 撤销按钮可用，点击后坐标回到 1,5 且撤销按钮重新禁用
    const undo = buttonByText('撤销');
    expect(undo?.disabled).toBe(false);
    await clickButton('撤销');
    expect(coordNode()).toBe('1,5');
    expect(buttonByText('撤销')?.disabled).toBe(true);
  }, 30000);

  it('场景自检弹窗在浏览器环境跑完 10 个场景且全部通过', async () => {
    await act(async () => {
      root.render(<App />);
      await sleep(100);
    });
    await clickButton('场景自检');
    await waitForText('10/10 场景通过', 20000);
    const summary = document.querySelector('.check-summary')?.textContent ?? '';
    expect(summary).toContain('10/10 场景通过');
    // 十个场景卡片都渲染了断言
    expect(document.querySelectorAll('.check-card').length).toBe(10);
    expect(document.querySelectorAll('.assert-row.fail').length).toBe(0);
    // 关闭弹窗
    await act(async () => {
      (document.querySelector('.modal-close') as HTMLButtonElement).click();
      await sleep(50);
    });
    expect(document.querySelector('.modal')).toBeFalsy();
  }, 40000);

  it('工程库列出内置关卡；编辑模式显示工具与目标编辑', async () => {
    await act(async () => {
      root.render(<App />);
      await sleep(100);
    });
    await clickButton('工程库');
    await waitForText('装车作业 · 三色货车入线', 5000);
    expect(document.querySelectorAll('.lib-card').length).toBeGreaterThanOrEqual(5);
    await act(async () => {
      (document.querySelector('.modal-close') as HTMLButtonElement).click();
      await sleep(50);
    });
    // 切换到编辑模式
    await clickButton('编辑创作');
    await waitForText('绘制工具', 3000);
    expect(document.querySelectorAll('.tool-btn').length).toBe(10);
    expect(document.body.textContent).toContain('作者诊断');
    // 保存工程按钮存在
    expect(buttonByText('保存工程')).toBeTruthy();
  }, 30000);

  it('进路联锁：打开联锁关后可申请进路并看到锁角标与段状态', async () => {
    await act(async () => {
      root.render(<App />);
      await sleep(120);
    });
    await clickButton('工程库');
    await waitForText('进路联锁 · 两机车共用道岔', 5000);
    // 在工程库中点该关卡的「试玩」
    const cards = [...document.querySelectorAll('.lib-card')];
    const target = cards.find((c) => (c.textContent ?? '').includes('进路联锁'))!;
    const playBtn = target.querySelector('button') as HTMLButtonElement;
    await act(async () => {
      playBtn.click();
      await sleep(80);
    });
    // 联锁面板渲染出 R1/R2
    await waitForText('进路联锁（先排进路再放行）', 5000);
    expect(document.body.textContent).toContain('R1 长列东行穿岔');
    expect(document.body.textContent).toContain('R2 乙机北支南下');

    // 选中甲机车后申请 R1 分段释放
    const applyBtn = [...document.querySelectorAll('button')].find((b) =>
      (b.textContent ?? '').includes('申请（分段释放）'),
    ) as HTMLButtonElement;
    expect(applyBtn).toBeTruthy();
    await act(async () => {
      applyBtn.click();
      await sleep(60);
    });
    // 出现段状态芯片与棋盘锁角标
    await waitForText('分段锁', 3000);
    expect(document.body.textContent).toContain('持锁');
    expect(document.querySelectorAll('.seg-chip.held').length).toBeGreaterThan(0);
    // 棋盘上至少渲染一个「锁」角标
    const svgText = [...document.querySelectorAll('svg text')].map((t) => t.textContent).join('');
    expect(svgText).toContain('锁');
  }, 30000);
});