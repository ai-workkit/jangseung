/**
 * 처음 켰을 때: 지금 폴더의 셸이 바로 열리고, 아래 줄은 할 일 셋만 보이며, 새 요청은 지금 폴더부터 본다
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeskApp, type DeskAppOptions, type DeskClient, type DeskIo } from './desk';
import type { FolderProposalView } from './folder';
import { projectHere, worthOpening } from './here';
import { stripAnsi } from './screen';
import type { DeskItem } from './types';

const item = (id: string, patch: Partial<DeskItem> = {}): DeskItem => ({ kind: 'session', id, title: `요청 ${id}`, projectName: 'shop', state: 'idle', backend: 'claude-code', lastActivityAt: new Date().toISOString(), ...patch });

class FakeIo implements DeskIo {
  rows: string[] = [];
  #input: (chunk: string) => void = () => {};
  constructor(readonly cols = 80, readonly height = 24) {}
  write(data: string) {
    for (const match of data.matchAll(/\x1b\[(\d+);1H([^\x1b]*(?:\x1b(?!\[\d+;1H)[^\x1b]*)*)/g)) this.rows[Number(match[1]) - 1] = stripAnsi(match[2]!);
  }
  size() {
    return { cols: this.cols, rows: this.height };
  }
  onInput(listener: (chunk: string) => void) {
    this.#input = listener;
  }
  onResize() {}
  setRaw() {}
  type(chunk: string) {
    this.#input(chunk);
  }
  get text() {
    return this.rows.join('\n');
  }
  get hint() {
    return this.rows[this.height - 1]!.trimEnd();
  }
}

let root: string;
let here: string;
let home: string;

class FakeClient implements DeskClient {
  calls: string[] = [];
  projectList: Array<{ id: string; name: string; folder?: string; missing?: boolean }> = [{ id: 'orders', name: '주문 예제' }];
  constructor(readonly items: DeskItem[]) {}
  async agents() {
    return { items: this.items };
  }
  async projects() {
    return this.projectList;
  }
  async accounts() {
    return [];
  }
  async rules() {
    return { allowed: ['claude-code'], defaultBackend: 'claude-code' };
  }
  async preview() {
    return { backend: 'claude-code', rule: 'default' as const, matched: '' };
  }
  async start(): Promise<never> {
    throw new Error('쓰지 않는다');
  }
  async open() {}
  async resize() {}
  async input() {}
  async stop() {}
  async resume() {}
  async rename() {}
  stream(_ids: readonly string[], _on: unknown, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => signal.addEventListener('abort', () => resolve()));
  }
  async folders(folder: string) {
    this.calls.push(`folders ${folder}`);
    return { path: folder || home, children: [], truncated: false, totalCount: 0 };
  }
  async proposeFolder(folder: string): Promise<FolderProposalView> {
    this.calls.push(`propose ${folder}`);
    return { detection: { folder, name: 'my-app', hasSpec: false, services: [{ name: 'web', template: 'nextjs', path: '.', port: 3000 }], infra: [], defaultInfra: [], warnings: [] }, files: [{ path: 'studio.yaml' }] };
  }
  async registerFolder(folder: string) {
    this.calls.push(`register ${folder}`);
    this.projectList = [...this.projectList, { id: 'my-app', name: 'my-app', folder }];
    return { id: 'my-app', created: true, written: ['studio.yaml'], excluded: true };
  }
}

function setup(items: DeskItem[] = [], options: DeskAppOptions = {}, io = new FakeIo()) {
  const client = new FakeClient(items);
  const spawned: string[] = [];
  const app = new DeskApp(client, items, io, {
    firstShell: true,
    openHere: true,
    shellCwd: here,
    shellTmp: root,
    shellEnv: { SHELL: '/bin/sh', HOME: home, PATH: '/usr/bin' },
    spawnShell: async (_file, _args, spawnOptions) => {
      spawned.push(spawnOptions.cwd);
      return { write() {}, resize() {}, kill() {}, onData() {}, onExit() {}, pause() {}, resume() {} } as never;
    },
    ...options,
  });
  void app.run();
  return { app, client, io, spawned };
}

const tick = (ms = 50) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'first-run-'));
  home = path.join(root, 'home');
  here = path.join(home, 'my-app');
  mkdirSync(here, { recursive: true });
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

describe('첫 화면', () => {
  it('되살릴 칸이 없으면 지금 폴더의 셸이 열리고, 80x24의 아래 줄에 할 일 셋이 모두 보인다', async () => {
    const ctx = setup();
    await tick();
    expect(ctx.spawned).toEqual([here]);
    expect(ctx.app.state.view).toBeUndefined();
    expect(ctx.io.text).toContain('셸 · 검증 밖');
    expect(ctx.io.hint).toBe(' Ctrl-b 누르고 › n 새 요청(AI, 검증 있음) · c 셸(검증 밖) · ? 도움말');
  });

  it('세션을 만든 적이 있으면 안내를 줄인다', async () => {
    const ctx = setup([item('a')]);
    await tick();
    expect(ctx.io.hint).toBe(' Ctrl-b › n 새 요청 · c 셸 · ? 도움말');
  });

  it('기다리는 세션이 있으면 그 수와 가는 키를 아래 줄에 보인다', async () => {
    const ctx = setup([item('a', { terminal: { cli: 'up', waiting: 'permission' } }), item('b')]);
    await tick();
    expect(ctx.spawned).toEqual([here]);
    expect(ctx.io.hint).toContain('확인할 세션 1개 · Ctrl-b j로 봅니다');
  });

  it('설정 알림이 있으면 지우지 않고 함께 보인다', async () => {
    const ctx = setup([], { warnings: ['색이 틀렸습니다'] });
    await tick();
    expect(ctx.app.state.message).toBe('설정: 색이 틀렸습니다');
  });

  it('되살린 칸이 있으면 셸을 열지 않는다', async () => {
    const ctx = setup([item('a')], { layoutStore: { load: () => ({ layout: 1, slots: ['a'], focus: 0 }), save: () => {} } as never });
    await tick();
    expect(ctx.app.state.slots[0]).toBe('a');
    expect(ctx.spawned).toEqual([]);
  });
});

describe('새 요청은 지금 폴더부터 본다', () => {
  it('등록하지 않은 폴더면 바로 살펴 만들 파일을 보이고, y를 누르기 전에는 등록하지 않는다', async () => {
    const ctx = setup();
    await tick();
    ctx.io.type('\x02n');
    await tick();
    expect(ctx.client.calls).toEqual([`folders ${here}`, `propose ${here}`]);
    expect(ctx.io.text).toContain('만들 파일: studio.yaml');
    expect(ctx.io.hint).toContain('y·Enter 등록 · Esc 다른 프로젝트');
    ctx.io.type('y');
    await tick();
    expect(ctx.client.calls).toContain(`register ${here}`);
    expect(ctx.app.state.prompt).toMatchObject({ step: 'request' });
  });

  it('Esc면 등록하지 않고 프로젝트 고르기로 간다', async () => {
    const ctx = setup();
    await tick();
    ctx.io.type('\x02n');
    await tick();
    ctx.io.type('\x1b');
    await tick(500);
    expect(ctx.app.state.folder).toBeUndefined();
    expect(ctx.app.state.prompt?.projects.map((project) => project.id)).toEqual(['orders']);
    expect(ctx.client.calls.some((call) => call.startsWith('register'))).toBe(false);
  });

  it('등록한 폴더의 안쪽이면 그 프로젝트를 고른 채 연다', async () => {
    const inside = path.join(here, 'src');
    mkdirSync(inside);
    const ctx = setup([], { shellCwd: inside });
    ctx.client.projectList = [{ id: 'other', name: 'other', folder: root + '/other' }, { id: 'my-app', name: 'my-app', folder: here }];
    await tick();
    ctx.io.type('\x02n');
    await tick();
    expect(ctx.app.state.prompt?.projects[ctx.app.state.prompt.projectIndex]?.id).toBe('my-app');
    expect(ctx.client.calls).toEqual([]);
  });

  it('홈 폴더에서는 홈을 권하지 않고, 세션 칸에서는 그 세션의 프로젝트로 연다', async () => {
    const atHome = setup([], { shellCwd: home });
    await tick();
    atHome.io.type('\x02n');
    await tick();
    expect(atHome.app.state.prompt).toBeDefined();

    const onSession = setup([item('a')], { layoutStore: { load: () => ({ layout: 1, slots: ['a'], focus: 0 }), save: () => {} } as never });
    await tick();
    onSession.io.type('\x02n');
    await tick();
    expect(onSession.app.state.prompt).toBeDefined();
    expect(onSession.client.calls).toEqual([]);
  });

  it('Docker가 꺼져 있으면 새 요청 창에 알린다', async () => {
    const ctx = setup([], { shellCwd: home, dockerReady: async () => false });
    await tick();
    ctx.io.type('\x02n');
    await tick();
    expect(ctx.io.text).toContain('Docker가 꺼져 있습니다');
    const on = setup([], { shellCwd: home, dockerReady: async () => true });
    await tick();
    on.io.type('\x02n');
    await tick();
    expect(on.io.text).not.toContain('Docker');
  });
});

describe('지금 폴더의 프로젝트 찾기', () => {
  it('링크를 풀어 견주고, 가장 안쪽을 고르며, 이름이 앞부분만 같은 폴더와 폴더가 없어진 프로젝트는 고르지 않는다', () => {
    const inner = path.join(here, 'packages', 'web');
    mkdirSync(inner, { recursive: true });
    mkdirSync(`${here}-2`);
    symlinkSync(here, path.join(root, 'link'));
    const projects = [{ id: 'app', folder: here }, { id: 'web', folder: inner }, { id: 'example' }];
    expect(projectHere(path.join(root, 'link'), projects)).toMatchObject({ id: 'app' });
    expect(projectHere(inner, projects)).toMatchObject({ id: 'web' });
    expect(projectHere(`${here}-2`, projects)).toBeUndefined();
    expect(projectHere(here, [{ folder: here, missing: true }])).toBeUndefined();
    expect(worthOpening(home, home)).toBe(false);
    expect(worthOpening(root, home)).toBe(false);
    expect(worthOpening('/', undefined)).toBe(false);
    expect(worthOpening(here, home)).toBe(true);
  });
});
