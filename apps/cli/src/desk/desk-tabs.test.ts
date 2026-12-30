/**
 * desk의 탭(#2008, ADR-375): 가려진 탭의 셸과 세션, 칸은 하나, 탭 줄과 마우스, 밀린 출력, 저장.
 * 진짜 DeskApp에 가짜 손님·화면·셸을 끼운다
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadDeskLayout, saveDeskLayout } from './config';
import { DeskApp, type DeskAppOptions, type DeskClient, type DeskIo, type ShellPty, type SpawnShell } from './desk';
import { PaneTerminal } from './pane';
import { placePanes, stripAnsi, tabBarShown } from './screen';
import { CLOSE_TAB, tabBarLayout } from './tab-bar';
import { handleInput } from './keys';
import type { DeskPlan } from './plans';
import type { SavedTab, TabsSnapshot } from './tabs';
import type { DeskTabsStore } from './tabs-store';
import { allPanes, allSlots, spaceTabs } from './tabs';
import { createTabsStore, TABS_FILE } from './tabs-store';
import type { DeskItem, DeskTerminalMessage } from './types';

const item = (id: string, projectName = 'shop'): DeskItem => ({ kind: 'session', id, title: `요청 ${id}`, projectName, state: 'idle', backend: 'claude-code', lastActivityAt: new Date().toISOString() });

class FakeClient {
  inputs: Array<{ id: string; data: string }> = [];
  streams: Array<{ id: string; send: (message: DeskTerminalMessage) => void; signal: AbortSignal }> = [];
  startGate: Promise<void> = Promise.resolve();
  constructor(public items: DeskItem[]) {}
  async agents() {
    return { items: this.items };
  }
  async projects() {
    return [{ id: 'p1', name: 'shop' }];
  }
  async rules() {
    return { allowed: ['claude-code'], defaultBackend: 'claude-code' };
  }
  async preview() {
    return { backend: 'claude-code', rule: 'default' as const, matched: '' };
  }
  async accounts() {
    return [];
  }
  async start() {
    await this.startGate;
    this.items = [...this.items, item('new')];
    return { session: { id: 'new' }, routing: { backend: 'claude-code' }, terminal: { opened: true, pasted: true } };
  }
  opened: string[] = [];
  /** 통로를 끊는다(재연결 시험) */
  fail: Array<{ id: string; reject: (error: Error) => void }> = [];
  async open(id: string) {
    this.opened.push(id);
  }
  async resize() {}
  async stop() {}
  async resume() {}
  async boot() {}
  async input(id: string, data: string) {
    this.inputs.push({ id, data });
  }
  stream(ids: readonly string[], on: (id: string, message: DeskTerminalMessage) => void, signal: AbortSignal): Promise<void> {
    this.streams.push({ id: ids[0]!, send: (message) => on(ids[0]!, message), signal });
    return new Promise((resolve, reject) => {
      this.fail.push({ id: ids[0]!, reject });
      signal.addEventListener('abort', () => resolve());
    });
  }
  live(id: string) {
    return this.streams.filter((stream) => stream.id === id && !stream.signal.aborted);
  }
}

class FakeIo implements DeskIo {
  #input: (chunk: string) => void = () => {};
  out = '';
  write(text: string) {
    this.out += text;
  }
  cols = 120;
  rows = 30;
  size() {
    return { cols: this.cols, rows: this.rows };
  }
  onInput(listener: (chunk: string) => void) {
    this.#input = listener;
  }
  onResize() {}
  setRaw() {}
  type(chunk: string) {
    this.#input(chunk);
  }
  /** 화면 좌표(0부터)를 누르고 놓는다 */
  press(x: number, y: number, release = false) {
    this.#input(`\x1b[<0;${x + 1};${y + 1}${release ? 'm' : 'M'}`);
  }
}

class FakeShell implements ShellPty {
  written: string[] = [];
  killed = false;
  paused = 0;
  resumed = 0;
  #data: (data: string) => void = () => {};
  write(data: string) {
    this.written.push(data);
  }
  resize() {}
  pause() {
    this.paused += 1;
  }
  resume() {
    this.resumed += 1;
  }
  kill() {
    this.killed = true;
  }
  onData(listener: (data: string) => void) {
    this.#data = listener;
  }
  onExit() {}
  emit(data: string) {
    this.#data(data);
  }
}

const dirs: string[] = [];
const apps: Array<{ io: FakeIo; done: Promise<number>; app: DeskApp }> = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'desk-tabs-app-'));
  dirs.push(dir);
  return dir;
};
const wait = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms));
afterEach(async () => {
  vi.restoreAllMocks();
  for (const { io, app, done } of apps.splice(0)) {
    if (app.state.confirm || app.state.tabName || app.state.prompt) io.type('\x03\x1b');
    await wait(40);
    io.type('\x02q');
    await wait(5);
    if (app.state.confirm) io.type('y');
    await done;
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function start(items: DeskItem[] = [item('a'), item('b')], options: DeskAppOptions = {}) {
  const client = new FakeClient(items);
  const io = new FakeIo();
  const shells: FakeShell[] = [];
  const spawnShell: SpawnShell = () => {
    const shell = new FakeShell();
    shells.push(shell);
    return shell;
  };
  const app = new DeskApp(client as unknown as DeskClient, items, io, { spawnShell, shellEnv: { SHELL: '/bin/zsh', HOME: '/home/me', PATH: '/usr/bin' }, shellCwd: '/work/shop', animate: false, ...options });
  const done = app.run();
  apps.push({ io, done, app });
  const keys = async (...chunks: string[]) => {
    for (const chunk of chunks) {
      io.type(chunk);
      await wait(10);
    }
    await wait();
  };
  /** 지금 화면의 글(다시 그린 줄만 오므로 전체를 새로 그리게 한 뒤 읽는다) */
  const screen = async () => {
    await wait();
    return stripAnsi(io.out);
  };
  const sessions = () => allPanes(app.state).flatMap((entry) => entry.panes.slots.filter(Boolean));
  return { app, client, io, shells, keys, screen, sessions };
}

/** 지금 칸에 세션 a를 연다 */
const OPEN = '\x02\r';

describe('desk의 탭: 가려진 탭', () => {
  it('가려진 탭의 셸은 끝나지 않고 출력을 계속 받는다', async () => {
    const ctx = start();
    await ctx.keys(OPEN, '\x02T', '\x02c');
    const shellTab = ctx.app.state.tab;
    await ctx.keys('\x02\t');
    expect(ctx.app.state.tab).not.toBe(shellTab);
    expect(ctx.shells[0]!.killed).toBe(false);
    ctx.shells[0]!.emit('hidden-output-line\r\n');
    await wait();
    ctx.io.out = '';
    await ctx.keys('\x02\t');
    expect(ctx.app.state.tab).toBe(shellTab);
    expect(await ctx.screen()).toContain('hidden-output-line');
  });

  it('가려진 탭의 세션 통로는 하나로 이어지고, 열린 세션을 다른 탭에서 열면 그 탭으로 간다', async () => {
    const ctx = start([item('a')]);
    await ctx.keys(OPEN);
    const first = ctx.app.state.tab;
    await ctx.keys('\x02T');
    expect(ctx.client.live('a')).toHaveLength(1);
    await ctx.keys(OPEN);
    expect(ctx.app.state.tab).toBe(first);
    expect(ctx.sessions()).toEqual(['a']);
    expect(ctx.client.live('a')).toHaveLength(1);
  });

  it('다른 스페이스가 목록에서 사라져도 그 탭의 셸에 갈 수 있다', async () => {
    const ctx = start([item('a'), item('x', 'blog')]);
    // blog 세션을 열고 그 스페이스에 셸 탭을 만든 뒤 shop으로 온다
    ctx.app.state.selected = 1;
    await ctx.keys(OPEN, '\x02T', '\x02c');
    const shellTab = ctx.app.state.tab;
    ctx.app.state.selected = 0;
    await ctx.keys(OPEN);
    expect(spaceTabs(ctx.app.state, 'shop').map((tab) => tab.id)).not.toContain(shellTab);
    ctx.client.items = [item('a')];
    await wait(1700);
    expect(spaceTabs(ctx.app.state, 'shop').map((tab) => tab.id)).toContain(shellTab);
    await ctx.keys('\x02\t');
    expect(ctx.app.state.slots[ctx.app.state.focus]).toBe('shell:1');
    expect(ctx.shells[0]!.killed).toBe(false);
  });

  it('사이드바에서 다른 스페이스의 세션에 Enter를 누르면 그 스페이스의 탭으로 옮겨 간다(기본값)', async () => {
    const ctx = start([item('a'), item('x', 'blog')]);
    await ctx.keys(OPEN);
    const shop = ctx.app.state.tab;
    ctx.app.state.selected = 1;
    await ctx.keys(OPEN);
    expect(ctx.app.state.tab).not.toBe(shop);
    expect(spaceTabs(ctx.app.state, 'blog').map((tab) => tab.id)).toEqual([ctx.app.state.tab]);
    expect(ctx.app.state.slots[ctx.app.state.focus]).toBe('x');
    expect(allPanes(ctx.app.state).find((entry) => entry.tab.id === shop)!.panes.slots.filter(Boolean)).toEqual(['a']);
  });

  it('셸 칸 id는 다시 쓰지 않는다', async () => {
    const ctx = start();
    await ctx.keys('\x02c', '\x02x', 'y', '\x02c');
    expect(ctx.app.state.slots[0]).toBe('shell:2');
  });

  it('새 요청의 답이 오기 전에 탭을 바꾸면 화면을 옮기지 않고 보낸 탭에 놓는다', async () => {
    const ctx = start();
    let answer = () => {};
    ctx.client.startGate = new Promise((resolve) => (answer = resolve));
    await ctx.keys(OPEN);
    const sent = ctx.app.state.tab;
    await ctx.keys('\x02n', '\r', 'do it', '\r', '\x1b', '\x02T');
    const here = ctx.app.state.tab;
    expect(here).not.toBe(sent);
    answer();
    await wait(80);
    expect(ctx.app.state.tab).toBe(here);
    expect(ctx.app.state.slots.filter(Boolean)).toEqual([]);
    expect(allPanes(ctx.app.state).find((entry) => entry.tab.id === sent)!.panes.slots).toContain('new');
  });
});

describe('desk의 탭: 이름과 닫기', () => {
  it('이름을 쓰는 동안 키와 붙여넣기는 칸으로 가지 않는다', async () => {
    const ctx = start();
    await ctx.keys('\x02c', '\x02N', 'abc', '\x1b[200~pasted\x1b[201~');
    expect(ctx.shells[0]!.written).toEqual([]);
    expect(ctx.client.inputs).toEqual([]);
    expect(ctx.app.state.tabName?.text).toBe('abcpasted');
    // 앞글쇠 다음 키도 desk의 일을 하지 않는다
    await ctx.keys('\x02c');
    expect(ctx.shells).toHaveLength(1);
    expect(ctx.app.state.tabName).toBeDefined();
    // 친 글자는 이름에 들어갔을 뿐이다
    await ctx.keys('\x7f');
    await ctx.keys('\r');
    expect(ctx.app.state.tabs[0]!.name).toBe('abcpasted');
    expect(ctx.shells[0]!.written).toEqual([]);
  });

  it('무언가 열린 탭은 한 번 묻고 닫으며 살아 있는 셸 수를 말한다', async () => {
    const ctx = start();
    await ctx.keys(OPEN, '\x02T', '\x02c', '\x02X');
    expect(ctx.app.state.confirm).toMatchObject({ action: 'tab', title: expect.stringContaining('셸 1개') });
    expect(ctx.shells[0]!.killed).toBe(false);
    await ctx.keys('y');
    expect(ctx.shells[0]!.killed).toBe(true);
    expect(ctx.app.state.tabs).toHaveLength(1);
    expect(ctx.sessions()).toEqual(['a']);
  });

  it('탭 줄: 「+ 탭」, 누르기, 끌어 옮기기, 한 번 더 누르면 이름, ×', async () => {
    const ctx = start();
    await ctx.keys(OPEN);
    expect(await ctx.screen()).toContain('+ 탭');
    ctx.io.press(117, 0);
    await wait();
    expect(ctx.app.state.tabs).toHaveLength(2);
    const [one, two] = ctx.app.state.tabs.map((tab) => tab.id);
    // 탭 줄은 사이드바(32칸)와 구분선 다음, 머리 줄 아래 줄이다. 첫 탭은 점이 있어 「 ● 1 」, 둘째는 「 2 [x] 」다
    const x0 = 33;
    ctx.io.press(x0 + 1, 1);
    await wait();
    ctx.io.press(x0 + 1, 1, true);
    await wait();
    expect(ctx.app.state.tab).toBe(one);
    expect(ctx.app.state.tabName).toBeUndefined();
    // 고른 탭을 한 번 더 누르면 이름 붙이기
    ctx.io.press(x0 + 1, 1);
    ctx.io.press(x0 + 1, 1, true);
    await wait();
    expect(ctx.app.state.tabName?.id).toBe(one);
    await ctx.keys('\x1b');
    // 첫 탭을 끌어 둘째 위에 놓는다(첫 탭의 폭은 고른 탭이라 9칸)
    ctx.io.press(x0 + 1, 1);
    await wait();
    ctx.io.press(x0 + 10, 1, true);
    await wait();
    expect(ctx.app.state.tabs.map((tab) => tab.id)).toEqual([two, one]);
    // 고른 탭(이제 둘째 자리, 「 ● 2 [x] 」)의 [x]. 세 칸 어디를 눌러도 닫고, 바로 앞 빈칸은 닫지 않는다
    ctx.io.press(x0 + 3 + 4, 1);
    ctx.io.press(x0 + 3 + 4, 1, true);
    await wait();
    expect(ctx.app.state.confirm).toBeUndefined();
    if (ctx.app.state.tabName) await ctx.keys('\x1b');
    for (const column of [5, 6, 7]) {
      ctx.io.press(x0 + 3 + column, 1);
      await wait();
      expect(ctx.app.state.confirm?.action).toBe('tab');
      await ctx.keys('n');
    }
  });
});

describe('desk의 탭: 밀린 출력', () => {
  it('셸 출력이 밀리면 멈췄다가 해석이 따라오면 잇는다', async () => {
    const ctx = start();
    await ctx.keys('\x02c');
    ctx.shells[0]!.emit('a'.repeat(5 * 1024 * 1024));
    expect(ctx.shells[0]!.paused).toBe(1);
    for (let waited = 0; waited < 20_000 && ctx.shells[0]!.resumed === 0; waited += 50) await wait(50);
    expect(ctx.shells[0]!.resumed).toBe(1);
  }, 30_000);

  it('해석기가 받기를 거절해도 거절이 남지 않고, 세션 칸은 통로를 다시 연다', async () => {
    const ctx = start();
    await ctx.keys('\x02c', '\x022', OPEN);
    await ctx.keys('\x02l', '\x022', OPEN);
    const before = ctx.client.streams.length;
    vi.spyOn(PaneTerminal.prototype, 'write').mockRejectedValue(new Error('write data discarded'));
    ctx.shells[0]!.emit('x');
    ctx.client.live(ctx.app.state.slots[1]!)[0]!.send({ kind: 'data', data: Buffer.from('y').toString('base64') });
    await wait();
    expect(ctx.client.streams.length).toBe(before + 1);
  });
});

describe('desk의 탭: 저장', () => {
  const storeAt = (dir: string) => createTabsStore(dir, { load: () => loadDeskLayout(dir), save: (layout) => saveDeskLayout(dir, layout) });
  const slotsIn = (dir: string) => JSON.parse(readFileSync(join(dir, TABS_FILE), 'utf8')).tabs.map((tab: { slots: Array<string | null> }) => tab.slots);

  it('탭을 저장했다가 다시 띄우면 그대로다. 세션이 하나도 없는 desk에 띄웠다 나가도 탭 파일의 칸은 그대로다', async () => {
    const dir = temp();
    const first = start([item('a'), item('b')], { tabsStore: storeAt(dir) });
    await first.keys(OPEN, '\x02T');
    first.app.state.selected = 1;
    await first.keys(OPEN);
    const saved = slotsIn(dir);
    expect(saved).toHaveLength(2);
    const again = start([item('a'), item('b')], { tabsStore: storeAt(dir) });
    expect(again.app.state.tabs).toHaveLength(2);
    expect(allSlots(again.app.state).sort()).toEqual(['a', 'b']);
    // 원격이나 다른 서버: 세션이 하나도 없다
    const empty = start([], { tabsStore: storeAt(dir) });
    await empty.keys('\x1b');
    expect(allSlots(empty.app.state)).toEqual([]);
    empty.io.type('\x02q');
    await wait();
    expect(slotsIn(dir)).toEqual(saved);
    apps.pop();
  });
});

describe('desk의 탭: 메모', () => {
  it('탭 이름의 비밀값은 메모의 화면 글에 남지 않는다', async () => {
    const saved: unknown[] = [];
    // 모양으로는 비밀인지 알 수 없는 값: 환경의 비밀 값과 통째로 같아야 가려진다
    const secret = 'zq81mvkd93jfla0pwoe7rhty55uunb24xc';
    const ctx = start([item('a')], { notes: { store: { save: (note: unknown) => String(saved.push(note)) }, env: { DEMO_API_TOKEN: secret } } });
    await ctx.keys(OPEN, '\x02T', '\x02N', secret, '\r', '\x02b', 'memo', '\r');
    expect(saved).toHaveLength(1);
    expect(await ctx.screen()).toContain('zq81');
    // 탭 줄은 이름을 20칸에서 자르므로 앞부분도 남지 않아야 한다
    expect(JSON.stringify(saved)).not.toContain(secret.slice(0, 12));
    expect(JSON.stringify(saved)).toContain('2 ');
  });
});

const ROW = { dir: 'row', ratio: 0.5, a: 'pane', b: 'pane' } as const;
const saved = (id: string, patch: Partial<SavedTab> = {}): SavedTab => ({ id, space: 'shop', grid: 'pane', slots: [undefined], focus: 0, zoom: false, ...patch });

/** 저장해 둔 탭으로 시작하는 저장소. 저장한 것은 last에 남는다 */
function preloaded(tabs: SavedTab[], tab = tabs[0]!.id) {
  const store: DeskTabsStore & { last?: TabsSnapshot } = {
    load: () => ({ tabs: { tabs, tab, lastTab: [] }, notices: [] }),
    remember: () => {},
    save: (snapshot) => {
      store.last = snapshot;
    },
  };
  return store;
}

const barX = (ctx: ReturnType<typeof start>) => (ctx.app.state.sidebarHidden ? 0 : placePanes(ctx.io.cols, ctx.io.rows, ctx.app.state).sidebar.w + 1);
const barOf = (ctx: ReturnType<typeof start>) => tabBarLayout(ctx.app.state, barX(ctx), ctx.io.cols - barX(ctx));
const click = (ctx: ReturnType<typeof start>, x: number, y: number) => {
  ctx.io.press(x, y);
  ctx.io.press(x, y, true);
};
const NAMES = ['api', 'front', 'backend work', 'database migration', 'docs'];
const named = (count: number) => Array.from({ length: count }, (_, at) => saved(`t${at}`, { name: NAMES[at % NAMES.length]! }));

describe('desk의 탭: 넘친 탭 줄의 클릭', () => {
  it('80×24, 긴 이름 탭 5개: 고르지 않은 탭을 눌렀다 떼면 그 탭으로 가고 차례는 그대로다', async () => {
    const store = preloaded(named(5));
    const ctx = start([item('a')], { tabsStore: store });
    ctx.io.cols = 80;
    ctx.io.rows = 24;
    ctx.app.state.view = undefined;
    const spot = barOf(ctx).spots.find((entry) => entry.id === 't2')!;
    click(ctx, spot.x + spot.width - 2, 1);
    await wait();
    expect(ctx.app.state.tab).toBe('t2');
    expect(ctx.app.state.tabs.map((tab) => tab.id)).toEqual(['t0', 't1', 't2', 't3', 't4']);
  });

  it('폭 30~93, 탭 3~12: 좌표가 움직이지 않은 클릭은 차례를 바꾸지 않는다', () => {
    for (let count = 3; count <= 12; count++) {
      const ctx = start([item('a')], { tabsStore: preloaded(named(count)) });
      ctx.app.state.view = undefined;
      const order = ctx.app.state.tabs.map((tab) => tab.id);
      for (let cols = 30; cols <= 93; cols++) {
        ctx.io.cols = cols;
        if (!tabBarShown(ctx.app.state)) continue;
        for (const pick of [0, -1]) {
          for (const where of ['first', 'middle', 'last'] as const) {
            // 누를 때마다 줄이 다시 놓이므로 자리를 새로 읽는다
            const spot = barOf(ctx).spots.at(pick);
            if (!spot) continue;
            const x = spot.x + { first: 0, middle: Math.floor(spot.width / 2), last: spot.width - 1 }[where];
            // 닫기 [x] 자리는 누르면 탭이 없어지므로 뺀다
            if (x >= cols || (spot.close !== undefined && x >= spot.close && x < spot.close + CLOSE_TAB.length)) continue;
            click(ctx, x, 1);
            // 이름 입력이 열렸으면 닫는다
            if (ctx.app.state.tabName) ctx.io.type('\x03');
            expect([count, cols, x, ctx.app.state.tabs.map((tab) => tab.id).join()]).toEqual([count, cols, x, order.join()]);
          }
        }
      }
    }
  }, 60_000);
});

describe('desk의 탭: 누른 탭 안에서 뗀 것은 누르기다', () => {
  it('넘친 줄에서 고르지 않은 탭을 누르고 한 칸 옆(누른 탭 범위 안)에서 떼도 차례는 그대로다', async () => {
    for (let count = 3; count <= 8; count++) {
      const ctx = start([item('a')], { tabsStore: preloaded(named(count)) });
      ctx.app.state.view = undefined;
      const order = ctx.app.state.tabs.map((tab) => tab.id);
      for (let cols = 60; cols <= 93; cols++) {
        ctx.io.cols = cols;
        for (const pick of [0, -1]) {
          const spot = barOf(ctx).spots.filter((entry) => entry.id !== ctx.app.state.tab).at(pick);
          if (!spot) continue;
          for (let x = spot.x; x < spot.x + spot.width - 1; x++) {
            for (const [down, up] of [[x, x + 1], [x + 1, x]] as const) {
              // 고른 탭이 바뀌면 줄이 다시 놓인다. 누를 때마다 같은 처음 상태에서 본다
              const target = barOf(ctx).spots.find((entry) => entry.id !== ctx.app.state.tab && down >= entry.x && down < entry.x + entry.width);
              if (!target || up < target.x || up >= target.x + target.width || down >= cols || up >= cols) continue;
              ctx.io.press(down, 1);
              ctx.io.press(up, 1, true);
              expect([count, cols, down, up, ctx.app.state.tabs.map((tab) => tab.id).join()]).toEqual([count, cols, down, up, order.join()]);
            }
          }
        }
      }
    }
  }, 60_000);
});

describe('desk의 탭: 닫기 확인 줄', () => {
  it('80열에서 질문은 한 번이고 「y 닫기」가 보인다', async () => {
    const ctx = start([item('a')], { tabsStore: preloaded([saved('t0', { name: '가'.repeat(64) })]) });
    ctx.io.cols = 80;
    await ctx.keys('\x02c');
    ctx.io.out = '';
    await ctx.keys('\x02X');
    const screen = stripAnsi(ctx.io.out);
    const line = screen.slice(screen.lastIndexOf('‹'));
    expect(line).toContain('y 닫기');
    expect(line.split('탭을 닫을까요?')).toHaveLength(2);
  });
});

describe('desk의 탭: 탭 줄 마우스는 앞글쇠를 남기지 않는다', () => {
  const inCopy = async () => {
    const ctx = start([item('a')]);
    await ctx.keys('\x02c', '\x02T', '\x02c', '\x02[');
    expect(ctx.app.state.copy).toBeDefined();
    return ctx;
  };
  const oneChunk = (ctx: ReturnType<typeof start>, x: number, y: number) => ctx.io.type(`\x1b[<0;${x + 1};${y + 1}M\x1b[<0;${x + 1};${y + 1}m`);

  it('복사 모드의 「+ 탭」은 새 탭을 만든다', async () => {
    const ctx = await inCopy();
    oneChunk(ctx, 117, 0);
    await wait();
    expect(ctx.app.state.tabs).toHaveLength(3);
    expect(ctx.app.state.prefix).toBe(false);
    expect(ctx.app.state.copy).toBeUndefined();
  });

  it('복사 모드의 닫기는 묻는다', async () => {
    const ctx = await inCopy();
    oneChunk(ctx, barOf(ctx).spots.find((spot) => spot.close !== undefined)!.close!, 1);
    await wait();
    expect(ctx.app.state.confirm?.action).toBe('tab');
    expect(ctx.app.state.prefix).toBe(false);
    expect(ctx.app.state.copy).toBeUndefined();
    await ctx.keys('n');
  });

  it('복사 모드의 고른 탭 다시 누르기는 이름을 붙인다', async () => {
    const ctx = await inCopy();
    oneChunk(ctx, barOf(ctx).spots.find((spot) => spot.id === ctx.app.state.tab)!.x + 1, 1);
    await wait();
    expect(ctx.app.state.tabName?.id).toBe(ctx.app.state.tab);
    expect(ctx.app.state.prefix).toBe(false);
    expect(ctx.app.state.copy).toBeUndefined();
  });
});

describe('desk의 탭: 탭 줄 마우스는 칸 해석기의 복사 모드를 끝낸다', () => {
  it('고른 탭을 다시 눌러 이름을 붙일 때도 칸의 복사 모드가 끝난다(탭이 바뀌지 않는 길)', async () => {
    const ctx = start([item('a')]);
    await ctx.keys('\x02c', '\x02T', '\x02c', '\x02[');
    const exit = vi.spyOn(PaneTerminal.prototype, 'exitCopy');
    click(ctx, barOf(ctx).spots.find((spot) => spot.id === ctx.app.state.tab)!.x + 1, 1);
    await wait();
    expect(ctx.app.state.tabName).toBeDefined();
    expect(exit).toHaveBeenCalled();
  });
});

describe('desk의 탭: 살아 있는 셸은 확인 없이 덮이지 않는다', () => {
  it('셸 열기와 탭 바꾸기가 한 조각으로 와도 다른 탭의 셸은 남는다', async () => {
    const ctx = start();
    await ctx.keys('\x02c', '\x02T');
    const second = ctx.app.state.tab;
    await ctx.keys('\x02c\x02\t');
    expect(ctx.shells.map((shell) => shell.killed)).toEqual([false, false]);
    expect(ctx.app.state.tab).not.toBe(second);
    expect(ctx.app.state.slots[0]).toBe('shell:1');
    expect(allPanes(ctx.app.state).find((entry) => entry.tab.id === second)!.panes.slots[0]).toBe('shell:2');
    // 가려진 채 연 셸도 출력을 받는다
    ctx.shells[1]!.emit('born-hidden\r\n');
    await wait();
    ctx.io.out = '';
    await ctx.keys('\x02\t');
    expect(await ctx.screen()).toContain('born-hidden');
  });

  it('셸 열기 두 번이 한 조각으로 와도 앞의 셸을 덮지 않는다', async () => {
    const ctx = start();
    await ctx.keys('\x02c\x02c');
    expect(ctx.shells).toHaveLength(1);
    expect(ctx.shells[0]!.killed).toBe(false);
  });
});

describe('desk의 탭: 가려진 것의 상한', () => {
  it('가려진 세션의 해석기와 통로는 12개까지다', async () => {
    const ids = Array.from({ length: 16 }, (_, at) => `s${at}`);
    const tabs = Array.from({ length: 8 }, (_, at) => saved(`t${at}`, { grid: ROW, slots: [ids[at * 2], ids[at * 2 + 1]] }));
    const ctx = start(ids.map((id) => item(id)), { tabsStore: preloaded(tabs) });
    for (let at = 1; at < 8; at++) await ctx.keys('\x02\t');
    // 보이는 2개와 가려진 12개
    expect(ids.filter((id) => ctx.client.live(id).length > 0)).toHaveLength(14);
    expect(ctx.client.live('s0')).toHaveLength(0);
    expect(ctx.client.live('s2')).toHaveLength(1);
  });

  it('셸은 모든 탭을 합쳐 16개까지다', async () => {
    const tabs = Array.from({ length: 17 }, (_, at) => saved(`t${at}`, { space: at < 12 ? 'shop' : 'blog' }));
    const ctx = start([item('a')], { tabsStore: preloaded(tabs) });
    for (let at = 0; at < 12; at++) await ctx.keys('\x02c', '\x02\t');
    for (let at = 12; at < 17; at++) {
      ctx.app.state.message = undefined;
      const chosen = ctx.app.state.tabs[at]!.id;
      ctx.app.state.parked.push({ id: ctx.app.state.tab, panes: { grid: 'pane', slots: [...ctx.app.state.slots], focus: 0, zoom: false } });
      ctx.app.state.tab = chosen;
      ctx.app.state.slots = [undefined, undefined, undefined, undefined];
      ctx.app.state.parked = ctx.app.state.parked.filter((entry) => entry.id !== chosen);
      await ctx.keys('\x02c');
    }
    expect(ctx.shells).toHaveLength(16);
    expect(ctx.app.state.message).toContain('16개까지');
  });

  it('세션의 밀린 출력이 16MiB를 넘으면 통로를 다시 연다', async () => {
    const ctx = start();
    await ctx.keys(OPEN);
    const before = ctx.client.streams.length;
    ctx.client.live('a')[0]!.send({ kind: 'data', data: Buffer.alloc(17 * 1024 * 1024, 'a').toString('base64') });
    await wait();
    expect(ctx.client.streams.length).toBe(before + 1);
    expect(ctx.client.live('a')).toHaveLength(1);
  }, 30_000);
});

describe('desk의 탭: 여러 칸을 채우는 길과 지우기는 다른 탭의 자리를 뺀다', () => {
  const elsewhere = (ctx: ReturnType<typeof start>) => ctx.sessions().slice().sort();

  it('작업 나누기의 나란히 열기', async () => {
    const plan: DeskPlan = { id: 'p1', projectId: 'p1', request: '나누기', status: 'running', createdAt: '2026-10-23T00:00:00Z', lanes: ['a', 'b'].map((id) => ({ id: `lane-${id}`, sessionId: id, paths: [], status: 'running' as const, tasks: [{ id, title: id, dependsOn: [], status: 'running' as const }] })) };
    const ctx = start();
    Object.assign(ctx.client, { plans: async () => [plan], plan: async () => plan });
    await ctx.keys(OPEN, '\x02T', '\x02t');
    await ctx.keys('\r');
    await ctx.keys('g');
    expect(ctx.app.state.slots.slice(0, 2)).toEqual(['a', 'b']);
    expect(elsewhere(ctx)).toEqual(['a', 'b']);
  });

  it('여러 AI 비교의 나란히 열기', async () => {
    const member = (sessionId: string) => ({ sessionId, backend: 'claude-code', label: '기본', provider: 'claude-code', status: 'done' });
    const fleet = { id: 'f1', projectId: 'p1', projectName: 'shop', request: '검색', createdAt: '2026-10-23T00:00:00Z', members: [member('a'), member('b')] };
    const ctx = start();
    Object.assign(ctx.client, { fleets: async () => [fleet], fleet: async () => fleet });
    await ctx.keys(OPEN, '\x02T', '\x02f');
    await ctx.keys('\r');
    await ctx.keys('a');
    expect(ctx.app.state.slots.slice(0, 2)).toEqual(['a', 'b']);
    expect(elsewhere(ctx)).toEqual(['a', 'b']);
  });

  it('세션 삭제', async () => {
    const ctx = start();
    const snapshot = { id: 'a', status: 'ready', running: false, checkpoints: [], repository: { remote: 'r', base: 'main', branch: 'b', canCreatePullRequest: false } };
    Object.assign(ctx.client, { session: async () => snapshot, deleteSession: async () => {} });
    await ctx.keys(OPEN, '\x02T', '\x02i');
    ctx.client.items = [item('b')];
    await ctx.keys('D', 'y', 'y');
    expect(elsewhere(ctx)).toEqual([]);
  });
});

describe('desk의 탭: 가려진 세션', () => {
  it('통로가 끊기면 가려져 있어도 다시 붙는다', async () => {
    const ctx = start([item('a')]);
    await ctx.keys(OPEN, '\x02T');
    ctx.client.fail.at(-1)!.reject(new Error('끊김'));
    await wait(2200);
    expect(ctx.client.live('a')).toHaveLength(2);
    expect(ctx.client.streams).toHaveLength(2);
  });

  it('이어서 작업한 세션은 가려져 있어도 켜지면 다시 연다', async () => {
    const stopped = { ...item('a'), state: 'stopped' as const };
    const ctx = start([stopped]);
    await ctx.keys(OPEN, '\x02r', 'y', '\x02T');
    const before = ctx.client.opened.length;
    ctx.client.items = [item('a')];
    await wait(1700);
    await ctx.keys('\x02\t');
    expect(ctx.client.opened.length).toBe(before + 1);
  });

  it('가려진 칸의 출력으로는 다시 그리지 않는다', async () => {
    const ctx = start();
    await ctx.keys('\x02c', '\x02T');
    await wait(100);
    ctx.io.out = '';
    ctx.shells[0]!.emit('quiet\r\n');
    await wait(100);
    expect(ctx.io.out).toBe('');
  });
});

describe('desk의 탭: 화면 전환과 입력', () => {
  it('탭을 바꾸면 그 칸의 복사 모드가 끝난다', async () => {
    const ctx = start();
    await ctx.keys('\x02c', '\x02T', '\x02c', '\x02[');
    const exit = vi.spyOn(PaneTerminal.prototype, 'exitCopy');
    const other = barOf(ctx).spots.find((spot) => spot.id !== ctx.app.state.tab)!;
    click(ctx, other.x + 1, 1);
    await wait();
    expect(ctx.app.state.copy).toBeUndefined();
    expect(exit).toHaveBeenCalled();
  });

  it('이름을 쓰는 동안의 마우스는 버린다', async () => {
    const ctx = start();
    await ctx.keys('\x02c', '\x02T', '\x02N');
    const effects = handleInput(ctx.app.state, '\x1b[<0;40;2M').effects;
    expect(effects).toEqual([]);
    await ctx.keys('\x03');
  });

  it('이름을 쓰는 동안 고른 칸의 벨은 보고 있지 않은 것으로 쳐 밖 터미널로 잇는다', async () => {
    const ctx = start([item('a')], { notify: true });
    await ctx.keys(OPEN);
    await wait(600);
    const ring = async () => {
      ctx.io.out = '';
      ctx.client.live('a')[0]!.send({ kind: 'data', data: Buffer.from('\x07').toString('base64') });
      await wait();
      return ctx.io.out.split('\x07').length - 1;
    };
    expect(await ring()).toBe(0);
    await ctx.keys('\x02N');
    expect(await ring()).toBe(1);
  });

  it('카드 화면을 열었다 닫으면, 고른 세션이 다른 스페이스였어도 보던 탭이다', async () => {
    const ctx = start([item('a'), item('x', 'blog')]);
    await ctx.keys(OPEN);
    const here = ctx.app.state.tab;
    ctx.app.state.selected = 1;
    await ctx.keys('\x02w');
    await ctx.keys('\x02w');
    expect(ctx.app.state.tab).toBe(here);
    expect(ctx.app.state.tabs).toHaveLength(1);
  });

  it('탭을 닫으면 그 탭의 활동 기록 상태도 지운다', async () => {
    const ctx = start();
    await ctx.keys('\x02T');
    ctx.app.state.slots[0] = 'pin:a:main';
    ctx.app.state.pins = { 'pin:a:main': { session: 'a', agent: 'main', offset: 0 } as never };
    await ctx.keys('\x02X', 'y');
    expect(ctx.app.state.pins).toBeUndefined();
  });

  it('옮긴 탭 차례를 저장한다', async () => {
    const store = preloaded([saved('t0'), saved('t1')]);
    const ctx = start([item('a')], { tabsStore: store });
    await ctx.keys('\x02>');
    expect(store.last!.tabs.map((tab) => tab.id)).toEqual(['t1', 't0']);
  });

  it('켤 때 고른 탭의 고른 칸이 비어 있어도 다른 스페이스의 세션을 고르지 않는다', async () => {
    const tabs = [saved('t0', { grid: ROW, slots: [undefined, 'a'] }), saved('t1', { space: 'blog' })];
    const ctx = start([{ ...item('x', 'blog'), state: 'error' }, item('a'), item('b')], { tabsStore: preloaded(tabs) });
    await ctx.keys(OPEN);
    expect(ctx.app.state.tab).toBe('t0');
  });
});
