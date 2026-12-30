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
import { stripAnsi } from './screen';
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
  async open() {}
  async resize() {}
  async input(id: string, data: string) {
    this.inputs.push({ id, data });
  }
  stream(ids: readonly string[], on: (id: string, message: DeskTerminalMessage) => void, signal: AbortSignal): Promise<void> {
    this.streams.push({ id: ids[0]!, send: (message) => on(ids[0]!, message), signal });
    return new Promise((resolve) => signal.addEventListener('abort', () => resolve()));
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
  size() {
    return { cols: 120, rows: 30 };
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
