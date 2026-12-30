/**
 * desk의 칸 자유 분할(#2008, ADR-375): 나누기와 없애기, 이웃 칸, 크기 모드, 선 끌기, 칸 수와 최소 크기, 좁을 때.
 * 진짜 DeskApp에 가짜 손님·화면·셸을 끼운다
 */
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadDeskLayout, saveDeskLayout } from './config';
import { DeskApp, type DeskAppOptions, type DeskClient, type DeskIo, type ShellPty, type SpawnShell } from './desk';
import { placeMembers } from './fleets';
import { leafCount, placePanes, presetOf, stripAnsi } from './screen';
import { allPanes } from './tabs';
import { createTabsStore, TABS_FILE } from './tabs-store';
import type { DeskItem, DeskTerminalMessage } from './types';

const item = (id: string, projectName = 'shop'): DeskItem => ({ kind: 'session', id, title: `요청 ${id}`, projectName, state: 'idle', backend: 'claude-code', lastActivityAt: new Date().toISOString() });

class FakeClient {
  inputs: Array<{ id: string; data: string }> = [];
  resized: Array<{ id: string; cols: number; rows: number }> = [];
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
  async accounts() {
    return [];
  }
  async open() {}
  async resize(id: string, cols: number, rows: number) {
    this.resized.push({ id, cols, rows });
  }
  async input(id: string, data: string) {
    this.inputs.push({ id, data });
  }
  stream(_ids: readonly string[], _on: (id: string, message: DeskTerminalMessage) => void, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => signal.addEventListener('abort', () => resolve()));
  }
}

class FakeIo implements DeskIo {
  #input: (chunk: string) => void = () => {};
  #resize: () => void = () => {};
  out = '';
  cols = 120;
  rows = 30;
  write(text: string) {
    this.out += text;
  }
  size() {
    return { cols: this.cols, rows: this.rows };
  }
  onInput(listener: (chunk: string) => void) {
    this.#input = listener;
  }
  onResize(listener: () => void) {
    this.#resize = listener;
  }
  setRaw() {}
  type(chunk: string) {
    this.#input(chunk);
  }
  change(cols: number, rows: number) {
    this.cols = cols;
    this.rows = rows;
    this.#resize();
  }
  mouse(button: number, x: number, y: number, release = false) {
    this.#input(`\x1b[<${button};${x + 1};${y + 1}${release ? 'm' : 'M'}`);
  }
}

class FakeShell implements ShellPty {
  written: string[] = [];
  killed = false;
  #exit: (event: { exitCode: number }) => void = () => {};
  write(data: string) {
    this.written.push(data);
  }
  resize() {}
  pause() {}
  resume() {}
  kill() {
    this.killed = true;
  }
  onData() {}
  onExit(listener: (event: { exitCode: number }) => void) {
    this.#exit = listener;
  }
  exit() {
    this.#exit({ exitCode: 0 });
  }
}

const dirs: string[] = [];
const apps: Array<{ io: FakeIo; done: Promise<number>; app: DeskApp }> = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'desk-splits-'));
  dirs.push(dir);
  return dir;
};
const wait = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms));
afterEach(async () => {
  vi.restoreAllMocks();
  for (const { io, app, done } of apps.splice(0)) {
    if (app.state.confirm || app.state.tabName || app.state.resizing || app.state.copy) io.type('\x03');
    if (app.state.copy) io.type('q');
    await wait(10);
    io.type('\x02q');
    await wait(5);
    if (app.state.confirm) io.type('y');
    await done;
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function start(options: DeskAppOptions = {}, size: { cols: number; rows: number } = { cols: 120, rows: 30 }, items: DeskItem[] = [item('a'), item('b'), item('c')]) {
  const client = new FakeClient(items);
  const io = new FakeIo();
  io.cols = size.cols;
  io.rows = size.rows;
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
  const shown = () => placePanes(io.cols, io.rows, app.state);
  const slots = () => app.state.slots.slice(0, app.state.layout);
  /** 사이드바에서 index번째 세션을 골라 고른 칸에 연다 */
  const open = async (index: number) => {
    app.state.selected = index;
    await keys('\x02\r');
    return app.state.slots[app.state.focus]!;
  };
  return { app, client, io, shells, keys, shown, slots, open };
}

const split = (dir: '|' | '-') => `\x02${dir}`;
const LEFT = '\x1b[D';
const RIGHT = '\x1b[C';
const UP = '\x1b[A';
const DOWN = '\x1b[B';

describe('칸 나누기와 없애기', () => {
  it('| 는 좌우, - 는 위아래로 고른 칸을 나누고 새 칸을 고른다', async () => {
    const ctx = start();
    await ctx.keys(split('|'));
    expect([ctx.app.state.layout, ctx.app.state.focus]).toEqual([2, 1]);
    await ctx.keys(split('-'));
    expect([ctx.app.state.layout, ctx.app.state.focus]).toEqual([3, 2]);
    const [left, top, bottom] = ctx.shown().panes.map((pane) => pane.rect);
    expect(top!.x).toBeGreaterThan(left!.x);
    expect(bottom!.x).toBe(top!.x);
    expect(bottom!.y).toBeGreaterThan(top!.y);
    expect(left!.h).toBe(28);
  });

  it('나누고 없앤 뒤에도 칸 순번과 고른 칸이 화면과 맞는다', async () => {
    const ctx = start();
    const first = await ctx.open(0);
    await ctx.keys(split('|'));
    const second = await ctx.open(1);
    await ctx.keys(split('-'));
    const third = await ctx.open(2);
    expect(ctx.slots()).toEqual([first, second, third]);
    // 첫 칸을 나누면 뒤 칸의 순번이 하나씩 밀린다
    await ctx.keys('\x021', split('-'));
    expect(ctx.slots()).toEqual([first, undefined, second, third]);
    expect(ctx.app.state.focus).toBe(1);
    // 빈 칸에서 x: 칸이 없어지고 옆 칸(앞)이 자리를 채운다
    await ctx.keys('\x02x');
    expect(ctx.slots()).toEqual([first, second, third]);
    expect(ctx.app.state.focus).toBe(0);
    // 가운데 칸을 비우고 한 번 더: 아래 칸(뒤)이 자리를 채우고 그 칸을 고른다
    await ctx.keys('\x022', '\x02x');
    expect(ctx.app.state.layout).toBe(3);
    await ctx.keys('\x02x');
    expect(ctx.slots()).toEqual([first, third]);
    expect(ctx.app.state.focus).toBe(1);
    await ctx.keys('x');
    expect(ctx.client.inputs.at(-1)).toEqual({ id: third, data: 'x' });
  });

  it('x 두 번이 한 조각으로 와도 비우고 없앤다. 칸이 하나면 아무 일도 없다', async () => {
    const ctx = start();
    await ctx.open(0);
    await ctx.keys(split('|'));
    await ctx.keys('\x021', '\x02x\x02x');
    expect([ctx.app.state.layout, ctx.slots()]).toEqual([1, [undefined]]);
    await ctx.keys('\x02x');
    expect(ctx.app.state.layout).toBe(1);
  });

  it('칸은 9개까지다', async () => {
    const ctx = start({}, { cols: 260, rows: 70 });
    for (let at = 0; at < 8; at++) await ctx.keys(split(at % 2 ? '-' : '|'), `\x02${(at % 3) + 1}`);
    expect(ctx.app.state.layout).toBe(9);
    await ctx.keys(split('|'));
    expect(ctx.app.state.layout).toBe(9);
    expect(ctx.app.state.message).toContain('9개까지');
  });

  it('20×6보다 작아지는 나누기는 하지 않고 알린다', async () => {
    const ctx = start();
    // 높이 28 → 13/14 → 14를 6/7로. 그다음 7은 나눌 수 없다
    await ctx.keys(split('-'), split('-'));
    expect(ctx.app.state.layout).toBe(3);
    const before = JSON.stringify(ctx.app.state.grid);
    await ctx.keys(split('-'));
    expect(ctx.app.state.layout).toBe(3);
    expect(JSON.stringify(ctx.app.state.grid)).toBe(before);
    expect(ctx.app.state.message).toContain('20×6');
    // 폭 87 → 43 → 21. 21은 10칸이라 더 나눌 수 없다
    await ctx.keys('\x021', split('|'), split('|'));
    expect(ctx.app.state.layout).toBe(5);
    await ctx.keys(split('|'));
    expect(ctx.app.state.layout).toBe(5);
  });

  it('5~9로 그 칸을 고르고, H J K L은 이웃 칸으로 간다', async () => {
    const ctx = start({}, { cols: 260, rows: 70 });
    await ctx.keys(split('|'), split('-'), '\x021', split('-'));
    // 왼쪽 위(0)·아래(1), 오른쪽 위(2)·아래(3)
    expect(ctx.app.state.focus).toBe(1);
    const walk: Array<[string, number]> = [['K', 0], ['K', 0], ['L', 2], ['J', 3], ['H', 1], ['H', 1]];
    for (const [key, focus] of walk) {
      await ctx.keys(`\x02${key}`);
      expect([key, ctx.app.state.focus]).toEqual([key, focus]);
    }
    await ctx.keys(split('|'), split('|'));
    expect(ctx.app.state.layout).toBe(6);
    await ctx.keys('\x021', '\x025');
    expect(ctx.app.state.focus).toBe(4);
    await ctx.keys('\x027');
    expect(ctx.app.state.focus).toBe(4);
  });

  it('1·2·4칸 바로 고르기(l)는 그대로다', async () => {
    const ctx = start();
    await ctx.keys('\x02l');
    expect(presetOf(ctx.app.state.grid)).toBe(2);
    await ctx.keys('\x02l');
    expect(presetOf(ctx.app.state.grid)).toBe(4);
    await ctx.keys('\x02l');
    expect(presetOf(ctx.app.state.grid)).toBe(1);
    await ctx.keys(split('-'), split('|'), '\x02l');
    expect(presetOf(ctx.app.state.grid)).toBe(4);
  });
});

describe('좁을 때', () => {
  it('고른 칸만 크게 보이고 나무와 zoom은 그대로이며, 넓히면 돌아온다', async () => {
    const ctx = start();
    const first = await ctx.open(0);
    await ctx.keys(split('|'));
    const second = await ctx.open(1);
    await ctx.keys(split('-'));
    const grid = JSON.stringify(ctx.app.state.grid);
    ctx.io.out = '';
    ctx.io.change(50, 30);
    await wait(250);
    expect(ctx.shown().panes.map((pane) => pane.slot)).toEqual([2]);
    expect(ctx.shown().lines).toEqual([]);
    expect(stripAnsi(ctx.io.out)).toContain('좁아서 고른 칸만');
    // 좁은 채 칸을 고르면 그 칸이 크게 보이고 크기를 알린다
    ctx.client.resized.length = 0;
    await ctx.keys('\x021');
    expect(ctx.shown().panes.map((pane) => pane.slot)).toEqual([0]);
    expect(ctx.client.resized.map((entry) => entry.id)).toEqual([first]);
    // 나누기와 크기 모드는 하지 않는다
    await ctx.keys(split('|'));
    expect(ctx.app.state.layout).toBe(3);
    await ctx.keys('\x02R');
    expect(ctx.app.state.resizing).toBeUndefined();
    ctx.io.change(120, 30);
    await wait(250);
    expect(JSON.stringify(ctx.app.state.grid)).toBe(grid);
    expect(ctx.app.state.zoom).toBeFalsy();
    expect(ctx.shown().panes).toHaveLength(3);
    expect(second).toBe(ctx.app.state.slots[1]);
  });

  it('바로 고르는 배치는 지금처럼 줄어든다', async () => {
    const ctx = start({}, { cols: 50, rows: 12 });
    await ctx.keys('\x02l', '\x02l');
    expect(ctx.shown().panes).toHaveLength(4);
  });
});

describe('크기 모드(R)', () => {
  it('방향키와 hjkl은 두 열·한 줄씩 선을 옮기고 = 는 고르게 나눈다', async () => {
    const ctx = start();
    await ctx.keys(split('|'), split('-'), '\x02R');
    expect(ctx.app.state.resizing).toBe(true);
    const widths = () => ctx.shown().panes.map((pane) => [pane.rect.w, pane.rect.h]);
    expect(widths()).toEqual([[43, 28], [43, 13], [43, 14]]);
    await ctx.keys(RIGHT);
    expect(widths()[0]).toEqual([45, 28]);
    await ctx.keys('h', 'h');
    expect(widths()[0]).toEqual([41, 28]);
    await ctx.keys(DOWN);
    expect(widths()[2]).toEqual([45, 13]);
    await ctx.keys('k', UP);
    expect(widths()[1]).toEqual([45, 12]);
    await ctx.keys('j', 'l', LEFT, '=');
    expect(widths()).toEqual([[43, 28], [43, 13], [43, 14]]);
    await ctx.keys('\r');
    expect(ctx.app.state.resizing).toBeUndefined();
  });

  it('20×6보다 작아지면 더 옮기지 않고 알린다', async () => {
    const ctx = start();
    await ctx.keys(split('|'), '\x02R', 'h'.repeat(40));
    expect(Math.min(...ctx.shown().panes.map((pane) => pane.rect.w))).toBeGreaterThanOrEqual(20);
    expect(ctx.shown().panes[0]!.rect.w).toBeLessThan(22);
    expect(ctx.app.state.message).toContain('20×6');
  });

  it('모드의 키와 붙여넣기와 마우스는 칸으로 가지 않는다', async () => {
    const ctx = start();
    const session = await ctx.open(0);
    await ctx.keys(split('|'), '\x02c', '\x02R', 'abc hjkl q\x03');
    await ctx.keys('\x02R', 'xyz\x1b[200~pasted\x1b[201~');
    // 왼쪽 칸을 눌러도 고른 칸이 옮겨 가지 않는다
    const focus = ctx.app.state.focus;
    ctx.io.mouse(0, 40, 5);
    ctx.io.mouse(0, 40, 5, true);
    await wait();
    expect(ctx.app.state.focus).toBe(focus);
    expect(ctx.shells[0]!.written).toEqual([]);
    expect(ctx.client.inputs).toEqual([]);
    expect(ctx.app.state.slots[0]).toBe(session);
    // Enter 뒤에 같은 조각으로 온 글자는 고른 칸으로 간다
    await ctx.keys('\rls');
    expect(ctx.shells[0]!.written.join('')).toBe('ls');
  });

  it('모드에서 앞글쇠를 누르면 모드를 끝내고 새 앞글쇠로 본다', async () => {
    const ctx = start();
    await ctx.keys(split('|'), '\x02R', '\x021');
    expect(ctx.app.state.resizing).toBeUndefined();
    expect([ctx.app.state.focus, ctx.app.state.prefix]).toEqual([0, false]);
  });

  it('바꾼 비율은 모드를 끝낼 때 저장한다', async () => {
    const dir = temp();
    const ctx = start({ tabsStore: createTabsStore(dir, { load: () => loadDeskLayout(dir), save: (layout) => saveDeskLayout(dir, layout) }) });
    await ctx.keys(split('|'));
    const ratio = () => JSON.parse(readFileSync(join(dir, TABS_FILE), 'utf8')).tabs[0].grid.ratio;
    await ctx.keys('\x02R', 'll');
    expect(ratio()).toBe(0.5);
    await ctx.keys('\x1b');
    await wait(80);
    expect(ratio()).toBeGreaterThan(0.5);
  });
});

describe('선 끌기', () => {
  /** 좌우로 나눈 화면의 선: 사이드바 32칸 + 구분선 1 + 왼쪽 칸 43 */
  const LINE = 76;
  const two = async () => {
    const ctx = start();
    await ctx.open(0);
    await ctx.keys(split('|'));
    await ctx.open(1);
    await wait(200);
    ctx.client.resized.length = 0;
    return ctx;
  };

  it('끄는 동안은 화면만 맞추고 크기는 놓을 때 한 번 알린다', async () => {
    const ctx = await two();
    ctx.io.mouse(0, LINE, 5);
    for (let at = 1; at <= 5; at++) {
      ctx.io.mouse(32, LINE + at, 5);
      await wait(200);
    }
    expect(ctx.shown().panes[0]!.rect.w).toBe(48);
    expect(ctx.client.resized).toEqual([]);
    ctx.io.mouse(0, LINE + 5, 5, true);
    await wait(250);
    expect(ctx.client.resized.map((entry) => [entry.id, entry.cols])).toEqual([[ctx.app.state.slots[0], 48], [ctx.app.state.slots[1], 38]]);
  });

  it('끄는 동안 터미널 크기가 바뀌어도 놓기 전에는 알리지 않는다', async () => {
    const ctx = await two();
    ctx.io.mouse(0, LINE, 5);
    ctx.io.mouse(32, LINE + 4, 5);
    ctx.io.change(130, 30);
    await wait(250);
    expect(ctx.client.resized).toEqual([]);
    ctx.io.mouse(0, LINE + 4, 5, true);
    await wait(250);
    expect(ctx.client.resized).toHaveLength(2);
  });

  it('누름과 움직임 사이의 입력 조각에서 탭이 바뀌면 그 탭의 선은 그대로다', async () => {
    const ctx = await two();
    await ctx.keys('\x02T', split('|'), '\x02\t');
    ctx.io.mouse(0, LINE, 5);
    // 움직임과 탭 바꾸기가 한 조각으로 온다: 마우스 일은 바뀐 탭에서 처리된다
    ctx.io.type(`\x1b[<32;${LINE + 9};6M\x02\t`);
    await wait();
    ctx.io.mouse(0, LINE + 8, 5, true);
    await wait();
    expect(ctx.app.state.grid).toEqual({ dir: 'row', ratio: 0.5, a: 'pane', b: 'pane' });
  });

  it('갈 수 있는 데까지만 옮긴 때에도 바꾸지 않았다고 말하지 않는다', async () => {
    const ctx = await two();
    await ctx.keys('\x02R');
    for (let at = 0; at < 11; at++) await ctx.keys('l');
    const before = ctx.shown().panes[1]!.rect.w;
    expect(ctx.app.state.message).toBeUndefined();
    await ctx.keys('l');
    expect(ctx.shown().panes[1]!.rect.w).toBe(20);
    expect(before).toBeGreaterThan(20);
    expect(ctx.app.state.message).toBe('칸은 20×6보다 작게 줄이지 않습니다');
  });

  it('20×6보다 작아지는 자리로는 가지 않는다', async () => {
    const ctx = await two();
    ctx.io.mouse(0, LINE, 5);
    ctx.io.mouse(32, 119, 5);
    ctx.io.mouse(0, 119, 5, true);
    await wait();
    expect(ctx.shown().panes[1]!.rect.w).toBe(20);
  });

  it('누르고 그대로 떼면 아무것도 바꾸지 않는다', async () => {
    const ctx = await two();
    const grid = JSON.stringify(ctx.app.state.grid);
    ctx.io.mouse(0, LINE, 5);
    ctx.io.mouse(0, LINE, 5, true);
    await wait(200);
    expect(JSON.stringify(ctx.app.state.grid)).toBe(grid);
    expect(ctx.client.resized).toEqual([]);
  });

  it('누른 뒤 탭이 바뀌면 다른 탭의 선을 옮기지 않는다', async () => {
    const ctx = await two();
    const first = ctx.app.state.tab;
    await ctx.keys('\x02T', split('|'), '\x02\t');
    expect(ctx.app.state.tab).toBe(first);
    ctx.io.mouse(0, LINE, 5);
    await ctx.keys('\x02\t');
    const other = JSON.stringify(ctx.app.state.grid);
    ctx.io.mouse(32, LINE + 8, 5);
    ctx.io.mouse(0, LINE + 8, 5, true);
    await wait();
    expect(JSON.stringify(ctx.app.state.grid)).toBe(other);
  });

  it('놓음이 오지 않고 키가 오면 끌기를 끝내고 크기를 알린다', async () => {
    const ctx = await two();
    ctx.io.mouse(0, LINE, 5);
    ctx.io.mouse(32, LINE + 4, 5);
    await ctx.keys('z');
    await wait(200);
    expect(ctx.client.resized).toHaveLength(2);
    expect(ctx.client.inputs.at(-1)!.data).toBe('z');
  });

  it('복사 모드에서 선을 끌어도 앞글쇠가 남지 않는다', async () => {
    const ctx = start();
    await ctx.keys(split('|'), '\x02c', '\x02[');
    ctx.io.mouse(0, LINE, 5);
    ctx.io.mouse(32, LINE + 4, 5);
    ctx.io.mouse(0, LINE + 4, 5, true);
    await wait();
    expect(ctx.app.state.prefix).toBe(false);
    expect(ctx.shown().panes[0]!.rect.w).toBe(47);
  });
});

describe('나누기와 셸', () => {
  it('직접 나눈 배치를 4칸으로 줄여도 다섯째 뒤의 셸에 갈 수 있다', async () => {
    const ctx = start({}, { cols: 260, rows: 70 });
    for (let at = 0; at < 5; at++) await ctx.keys(split(at % 2 ? '-' : '|'));
    await ctx.keys('\x026', '\x02c', '\x025', '\x02c', '\x02l');
    expect(ctx.shells.map((shell) => shell.killed)).toEqual([false, false]);
    expect(ctx.app.state.layout).toBe(4);
    expect(ctx.slots().filter((id) => id?.startsWith('shell:')).sort()).toEqual(['shell:1', 'shell:2']);
  });

  it('셸이 5개 이상이면 4칸으로 줄이지 않고 알린다', async () => {
    const ctx = start({}, { cols: 260, rows: 70 });
    await ctx.keys('\x02c');
    for (let at = 0; at < 4; at++) await ctx.keys(split(at % 2 ? '-' : '|'), '\x02c');
    await ctx.keys('\x02l');
    expect(ctx.app.state.layout).toBe(5);
    expect(ctx.app.state.message).toContain('셸이 5개');
    expect(ctx.shells.every((shell) => !shell.killed)).toBe(true);
  });

  it('가려 둔 셸이 있으면 나눈 새 칸에 보인다', async () => {
    const ctx = start();
    await ctx.keys('\x02l', '\x022', '\x02c', '\x02l', '\x02l');
    expect([ctx.app.state.layout, ctx.slots()]).toEqual([1, [undefined]]);
    await ctx.keys(split('|'));
    expect(ctx.slots()).toEqual([undefined, 'shell:1']);
    expect(ctx.shells[0]!.killed).toBe(false);
  });

  it('셸 열기와 나누기가 한 조각으로 와도 셸은 부탁한 칸에 열리고, 그 칸을 없애는 키는 하지 않는다', async () => {
    const ctx = start();
    await ctx.keys('\x02c\x02|');
    expect(ctx.shells).toHaveLength(1);
    expect(ctx.slots()).toEqual(['shell:1']);
    await ctx.keys(split('|'));
    await ctx.keys('\x02c\x02x');
    expect(ctx.app.state.layout).toBe(2);
    expect(ctx.slots()).toEqual(['shell:1', 'shell:2']);
  });

  it('끝난 셸 비우기와 나누기가 한 조각으로 와도 그 셸 칸을 비운다', async () => {
    const ctx = start();
    await ctx.keys(split('|'), '\x02c', '\x021');
    ctx.shells[0]!.exit();
    await ctx.keys('\x022', '\x02x\x021\x02|');
    expect(ctx.slots()).toEqual([undefined, undefined, undefined]);
  });

  it('비교의 나란히 놓기는 다섯째 뒤의 셸을 앞 네 칸으로 옮긴다', () => {
    const desk = { layout: 6, focus: 0, slots: [undefined, undefined, undefined, undefined, undefined, 'shell:1'] };
    expect(placeMembers(desk, ['a', 'b'])).toEqual({ layout: 4, focus: 1, slots: ['shell:1', 'a', 'b', undefined] });
    const full = { layout: 5, focus: 0, slots: Array.from({ length: 5 }, (_, at) => `shell:${at + 1}`) };
    expect(placeMembers(full, ['a'])).toEqual({ error: expect.stringContaining('셸이 5개') });
  });
});

describe('직접 나눈 탭과 옛 판', () => {
  it('옛 판이 칸을 바꾸면 옆에 새 탭으로 넣고 나눈 탭은 그대로다', async () => {
    const dir = temp();
    const store = () => createTabsStore(dir, { load: () => loadDeskLayout(dir), save: (layout) => saveDeskLayout(dir, layout) });
    const first = start({ tabsStore: store() });
    await first.open(0);
    await first.keys(split('|'), split('-'));
    const [tab, grid] = [first.app.state.tab, JSON.stringify(first.app.state.grid)];
    first.io.type('\x02q');
    await wait();
    apps.pop();
    // 옛 판: 아는 필드만 읽어 다시 쓴다. 칸을 2칸으로 바꾸고 다른 세션을 연다
    const file = join(dir, 'desk-state.json');
    const old = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(`${file}.old`, JSON.stringify({ layout: 2, slots: ['b', 'c', null, null], focus: 0, zoom: old.zoom, sidebarHidden: false }));
    renameSync(`${file}.old`, file);
    const again = start({ tabsStore: store() });
    const tabs = allPanes(again.app.state);
    expect(tabs).toHaveLength(2);
    expect(tabs[0]!.tab.id).toBe(tab);
    expect([leafCount(tabs[0]!.panes.grid), JSON.stringify(tabs[0]!.panes.grid)]).toEqual([3, grid]);
    expect(tabs[1]!.tab.id).toBe(again.app.state.tab);
    expect(again.slots()).toEqual(['b', 'c']);
  });
});
