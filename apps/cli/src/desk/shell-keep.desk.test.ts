/**
 * desk를 나갔다 다시 켰을 때의 셸 칸. 진짜 셸(/bin/sh)을 이 프로세스에서 연 든 쪽(ShellKeeper)에 맡긴다
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeskApp, type DeskAppOptions, type DeskClient, type DeskIo } from './desk';
import { callDesk } from './exec-socket';
import { stripAnsi } from './screen';
import { shellSocket, ShellKeep } from './shell-keep';
import { ShellKeeper } from './shell-keeper';
import { createTabsStore } from './tabs-store';
import type { DeskItem } from './types';

const session: DeskItem = { kind: 'session', id: 's1', title: '요청', projectName: 'shop', state: 'idle', backend: 'claude-code', lastActivityAt: new Date().toISOString() };

class FakeIo implements DeskIo {
  rows: string[] = [];
  #input: (chunk: string) => void = () => {};
  #resize: () => void = () => {};
  constructor(
    public cols: number,
    public height: number,
  ) {}
  write(data: string) {
    for (const match of data.matchAll(/\x1b\[(\d+);1H([^\x1b]*(?:\x1b(?!\[\d+;1H)[^\x1b]*)*)/g)) this.rows[Number(match[1]) - 1] = stripAnsi(match[2]!);
  }
  size() {
    return { cols: this.cols, rows: this.height };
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
  resize(cols: number, height: number) {
    this.cols = cols;
    this.height = height;
    this.#resize();
  }
  get text() {
    return this.rows.join('\n');
  }
}

const client = (items: DeskItem[]) =>
  ({
    agents: async () => ({ items }),
    accounts: async () => [],
    open: async () => {},
    resize: async () => {},
    input: async () => {},
    stream: (_ids: readonly string[], _on: unknown, signal: AbortSignal) => new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve())),
  }) as unknown as DeskClient;

// 진짜 셸을 띄운다. 바쁜 컴퓨터에서는 몇 초가 걸린다
vi.setConfig({ testTimeout: 90_000, hookTimeout: 60_000 });

let home: string;
let dir: string;
let keeper: ShellKeeper;
const open: Array<() => void> = [];

beforeEach(async () => {
  home = mkdtempSync(path.join(tmpdir(), 'jgs-kd-'));
  dir = path.join(home, 'x');
  keeper = new ShellKeeper({ dir, version: '시험', idleMs: 60_000, stallMs: 300, onEnd: () => {} });
  expect(await keeper.start()).toBe('ok');
});
afterEach(async () => {
  for (const quit of open.splice(0)) quit();
  await keeper.stop();
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

async function until(check: () => boolean, what: () => string): Promise<void> {
  for (let i = 0; i < 1_600; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`기다리다 지쳤다: ${what()}`);
}

async function desk(options: { cols?: number; rows?: number; items?: DeskItem[]; shell?: string; app?: DeskAppOptions } = {}) {
  const keep = await ShellKeep.start(dir);
  const io = new FakeIo(options.cols ?? 100, options.rows ?? 24);
  const app = new DeskApp(client(options.items ?? []), options.items ?? [], io, {
    keep,
    shellEnv: { PATH: process.env.PATH, HOME: home, SHELL: options.shell ?? '/bin/sh', PS1: '$ ', LANG: 'en_US.UTF-8', JANGSEUNG_GATE_TOKEN: 'secret' },
    shellCwd: home,
    shellTmp: home,
    animate: false,
    tabsStore: createTabsStore(home, { load: () => undefined, save: () => {} }),
    ...options.app,
  });
  const done = app.run();
  const quit = async () => {
    io.type('\x02q');
    return done;
  };
  open.push(() => void quit());
  return { io, app, keep, quit, shows: (want: string | RegExp) => until(() => (typeof want === 'string' ? io.text.includes(want) : want.test(io.text)), () => `${want}\n${io.text}`) };
}

describe('desk를 나가도 셸이 돈다', () => {
  it('묻지 않고 나가고, 다시 켜면 같은 칸에 같은 셸과 지난 화면이 있다', async () => {
    const first = await desk();
    first.io.type('\x02l\x022\x02c');
    await first.shows('검증 밖');
    first.io.type('echo pid=$$ 한글 "${JANGSEUNG_GATE_TOKEN:-none}"\r');
    await first.shows(/pid=\d+ 한글 none/);
    const pid = /pid=(\d+)/.exec(first.io.text)![1]!;
    expect(await first.quit()).toBe(0);

    const second = await desk();
    expect(second.app.state.slots[1]).toBe('shell:1');
    expect(second.app.state.view).toBeUndefined();
    await second.shows(`pid=${pid} 한글`);
    expect(second.io.text).toContain('셸 · 검증 밖');
    expect(second.io.text).toContain('돌고 있던 셸 1개에 다시 붙었습니다');
    second.io.type('\x022echo again=$$.\r');
    await second.shows(`again=${pid}.`);
  });

  it('가려진 탭의 셸은 그 탭을 열 때 붙고, 그사이 exit한 셸은 끝났다고 보인다', async () => {
    const first = await desk();
    first.io.type('\x02c');
    await first.shows('$ ');
    first.io.type('echo in-first-tab; while [ ! -e go ]; do sleep 0.1; done; exit 3\r');
    await first.shows(/^in-first-tab|\n.*│?in-first-tab/);
    first.io.type('\x02T');
    await first.quit();
    const second = await desk();
    expect(second.app.state.tabs).toHaveLength(2);
    expect(second.io.text).not.toContain('in-first-tab');
    second.io.type('\x02\t');
    await second.shows('in-first-tab');
    second.io.type('\x02\t');
    writeFileSync(path.join(home, 'go'), '');
    await new Promise((resolve) => setTimeout(resolve, 500));
    second.io.type('\x02\t');
    await second.shows('셸이 끝났습니다(3)');
  });

  it('x로 비우면 셸이 끝나고 다음 desk에 나오지 않는다', async () => {
    const first = await desk();
    first.io.type('\x02c');
    await first.shows('$ ');
    first.io.type('\x02x');
    expect(first.app.state.confirm?.action).toBe('close');
    first.io.type('y');
    await new Promise((resolve) => setTimeout(resolve, 300));
    await first.quit();
    const second = await desk();
    expect(second.app.state.slots.filter(Boolean)).toEqual([]);
    expect(second.app.state.message).toBeUndefined();
  });

  it('두 desk가 함께 보면 마지막에 입력한 쪽의 크기를 따르고, 다른 쪽은 그렇다고 알린다', async () => {
    const one = await desk();
    one.io.type('\x02c');
    await one.shows('$ ');
    const two = await desk({ cols: 90, rows: 16 });
    await two.shows('다른 desk의');
    expect(one.io.text).not.toContain('다른 desk의');
    two.io.type('stty size\r');
    await one.shows('다른 desk의');
    await until(() => !two.io.text.includes('다른 desk의'), () => two.io.text);
    const size = () => /^\D*(\d+ \d+)\s*$/m.exec(two.io.text)?.[1];
    await until(() => size() !== undefined, () => two.io.text);
    expect(Number(size()!.split(' ')[0])).toBeLessThan(16);
    await two.quit();
    await until(() => !one.io.text.includes('다른 desk의'), () => one.io.text);
  });

  it('스크립트에 열어 둔 칸도 다시 붙으면 닫혀 있다', async () => {
    const first = await desk();
    first.io.type('\x02c');
    await first.shows('$ ');
    first.io.type('\x02k');
    await first.shows('스크립트에 열림');
    await first.quit();
    const second = await desk();
    await second.shows('검증 밖');
    expect(second.io.text).not.toContain('스크립트에 열림');
  });

  it('출력이 빠진 exec는 끝을 확인하지 못했다고 답하고, 다음 프롬프트부터 다시 된다', async () => {
    const first = await desk({ shell: '/bin/zsh' });
    first.io.type('\x02c');
    await first.shows('% ');
    await first.quit();
    const second = await desk({ shell: '/bin/zsh', app: { execDir: dir } });
    await second.shows('% ');
    const exec = (...argv: string[]) => callDesk(path.join(dir, `exec-${process.pid}.sock`), { v: 1, op: 'exec', pane: 'shell:1', argv, timeoutMs: 10_000, maxBytes: 1000 }, 15_000);
    second.io.type('\x02k');
    await second.shows('스크립트에 열림');
    // 다시 붙은 셸은 프롬프트 표지를 새로 받을 때까지 상태를 모른다
    expect(await exec('true')).toMatchObject({ result: { status: 'refused', reason: 'no-integration' } });
    second.io.type('\r');
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(await exec('echo', 'hi')).toMatchObject({ result: { status: 'done', exitCode: 0, output: 'hi\n' } });
    const slow = exec('sleep', '1');
    await new Promise((resolve) => setTimeout(resolve, 300));
    second.keep.shells[0]!.pty.attach({ cols: 80, rows: 20 });
    expect(await slow).toMatchObject({ result: { status: 'lost', message: expect.stringContaining('놓쳤습니다') } });
  });

  it('프로그램의 질의에 desk는 따로 답하지 않는다', async () => {
    const only = await desk();
    only.io.type('\x02c');
    await only.shows('$ ');
    only.io.type(`stty raw -echo; printf '\\033[6n'; sleep 1; dd bs=100 count=1 2>/dev/null | tr -dc R | wc -c | tr -d ' ' | sed 's/^/answers=/' > a; stty sane; cat a\r`);
    await only.shows(/answers=\d/);
    expect(only.io.text).toContain('answers=1');
  });

  it('세션이 있던 칸은 덮지 않는다', async () => {
    const first = await desk();
    first.io.type('\x02c');
    await first.shows('$ ');
    await first.quit();
    const second = await desk({ items: [session], app: { tabsStore: undefined, layoutStore: { load: () => ({ layout: 2, slots: ['s1', undefined], focus: 0, zoom: false, sidebarHidden: false }) as never, save: () => {} } } });
    expect(second.app.state.slots.slice(0, 2)).toEqual(['s1', 'shell:1']);
  });
});

describe('떼어 들지 못할 때', () => {
  it('desk가 직접 들고, 나가면 끝난다고 알리고 묻는다', async () => {
    await keeper.stop();
    mkdirSync(shellSocket(dir));
    const only = await desk();
    expect(only.app.state.message).toContain('만들지 않은 것');
    only.io.type('\x02c');
    await only.shows('이 셸은 desk를 나가면 끝납니다');
    only.io.type('echo works-$((1+1))\r');
    await only.shows('works-2');
    only.io.type('\x02q');
    expect(only.app.state.confirm?.action).toBe('quit');
    only.io.type('y');
  });
});
