/**
 * 처음 켰을 때: 지금 폴더의 셸이 바로 열리고, 아래 줄은 할 일 셋만 보이며, 새 요청은 지금 폴더부터 본다
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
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
    if (this.failProjects) throw new Error('스튜디오에 닿지 못했습니다');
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
  created: string[] = [];
  failOpen: string | undefined;
  failProjects = false;
  async createSession(projectId: string, backend: string) {
    this.created.push(`${projectId} ${backend}`);
    this.items.push(item('made', { projectName: '내 앱' }));
    return { id: 'made' };
  }
  async start(): Promise<never> {
    throw new Error('쓰지 않는다');
  }
  async open(_id: string) {
    if (this.failOpen) throw new Error(this.failOpen);
  }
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
    expect(ctx.io.hint).toBe(' Ctrl-b 누르고 › n 새 요청(AI, 검증 있음) · c 셸 · q 나가기 · ? 도움말');
    // 사이드바도 80칸에서 잘리지 않고, 셸에서 claude를 쳐도 된다고 알린다
    expect(ctx.io.text).toContain(' Ctrl-b n 새 요청');
    expect(ctx.io.text).toContain(' 또는 셸에서 claude');
    expect(ctx.io.text).not.toContain('…');
  });

  it('도움말 첫 쪽에 처음 쓰는 사람이 할 일이 있다', async () => {
    const ctx = setup();
    await tick();
    ctx.io.type('\x02?');
    await tick();
    for (const want of ['Ctrl-b n', 'claude', 'Ctrl-b i', 'Ctrl-b |', 'Ctrl-b q']) expect(ctx.io.text).toContain(`   ${want} `);
  });

  it('셸을 연 안내가 80칸에서 잘리지 않는다', async () => {
    for (const keep of [false, true]) {
      const ctx = setup([], keep ? { keep: { shells: [], open: () => new Promise(() => {}), place() {}, close() {} } as never } : {});
      await tick();
      ctx.io.type('\x02c');
      await tick();
      expect(ctx.io.hint).toContain('칸을 비우면 끝납니다');
      expect(ctx.io.hint).not.toContain('…');
    }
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

  it('결과를 브랜치로 받을 수 없는 폴더면 등록하기 전에 알리고, 다른 폴더를 살피면 그 말을 남기지 않는다', async () => {
    const asked: unknown[] = [];
    const ctx = setup([], { repositoryNote: async (...args) => (asked.push(args), args[0] === '/w/good' ? undefined : '아직 커밋이 없습니다') });
    await tick();
    ctx.io.type('\x02n');
    await tick();
    expect(asked).toEqual([[here, false]]);
    expect(ctx.io.text).toContain('▲ 아직 커밋이 없습니다');
    ctx.io.type('\x1b');
    await tick(500);
    // 프로젝트 고르기도 닫고 경로로 연다
    ctx.io.type('\x1b');
    await tick(500);
    ctx.io.type('\x02a');
    await tick();
    for (const [folder, shown] of [['/w/bad', true], ['/w/good', false]] as const) {
      for (let left = ctx.app.state.folder!.text.length; left > 0; left--) ctx.io.type('\x7f');
      await tick();
      ctx.io.type(folder);
      await tick();
      ctx.io.type('\r');
      await tick();
      expect([ctx.client.calls.at(-1), ctx.app.state.folder?.text]).toEqual([`propose ${folder}`, folder]);
      expect(ctx.io.text.includes('아직 커밋이 없습니다')).toBe(shown);
      ctx.io.type('\x1b');
      await tick(500);
    }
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
    // 켜는 법까지 80칸에 들어온다
    expect(ctx.io.text).toContain('Docker Desktop으로 켠 뒤 보내세요');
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

describe('셸 칸에서 claude', () => {
  const Q = '0123456789abcdef01234567';
  // 진짜 셸이 표지를 내는지는 shell-integration.real.test.ts가 본다. 여기서는 그 표지를 받은 desk를 본다
  async function withShell(options: DeskAppOptions = {}) {
    let data: (text: string) => void = () => {};
    let aid = '';
    let dir = '';
    let killed = 0;
    const ctx = setup([], {
      shellEnv: { SHELL: '/bin/zsh', HOME: home, PATH: '/usr/bin' },
      dockerReady: async () => true,
      spawnShell: async (_file, _args, spawned) => {
        if (!aid) [aid, dir] = [spawned.env.JANGSEUNG_AID!, spawned.env.ZDOTDIR!];
        return { write() {}, resize() {}, kill: () => (killed += 1), onData: (listener: typeof data) => (data = listener), onExit() {}, pause() {}, resume() {} } as never;
      },
      ...options,
    });
    await tick();
    const mark = (body: string, sign = aid) => data(`\x1b]133;${body};aid=${sign}\x07`);
    const type = async (cwd = here, jobs = 0, sign = aid) => {
      for (const kind of ['A', 'B', 'C']) mark(kind);
      mark(`claude;${Q};${jobs};${Buffer.from(cwd).toString('hex')}`, sign);
      await tick();
    };
    const answer = () => {
      const file = readdirSync(dir).find((name) => name === `answer-${Q}`);
      return file ? readFileSync(path.join(dir, file), 'utf8').split('\n').slice(0, 2) : undefined;
    };
    return { ...ctx, mark, type, answer, killed: () => killed };
  }
  const registered = (client: FakeClient) => (client.projectList = [{ id: 'my-app', name: '내 앱', folder: here }]);

  it('등록한 프로젝트 안이면 칸이 검증 있는 세션으로 바뀌고, 어디서 일하고 결과를 어떻게 받는지 80칸 안에 보인다', async () => {
    const ctx = await withShell();
    registered(ctx.client);
    const inner = path.join(here, 'src');
    mkdirSync(inner);
    await ctx.type(inner);
    expect(ctx.client.created).toEqual(['my-app claude-code']);
    expect(ctx.app.state.slots[0]).toBe('made');
    expect(ctx.killed()).toBe(1);
    expect(ctx.io.text).not.toContain('셸 · 검증 밖');
    expect(ctx.io.hint).toBe(' 검사 있는 세션 · 원본이 아닌 복사본에서 일함 · 결과는 Ctrl-b i 올리기(PR)');
  });

  it('등록하지 않은 폴더면 평소의 claude를 켜게 하고 그 폴더를 붙이는 법을 알린다', async () => {
    const ctx = await withShell();
    const other = path.join(home, 'other');
    mkdirSync(other);
    await ctx.type(other);
    expect(ctx.answer()).toEqual(['plain', '검사 없이 켭니다. 이 폴더에 검사를 붙이려면 Ctrl-b n']);
    expect(ctx.client.created).toEqual([]);
    expect(ctx.app.state.slots[0]).toMatch(/^shell:/);
    // 이어서 누른 Ctrl-b n은 desk를 켠 폴더가 아니라 claude를 친 폴더를 본다
    ctx.io.type('\x02n');
    await tick();
    expect(ctx.client.calls).toContain(`propose ${other}`);
  });

  it('세션을 열지 못하면 까닭을 말하고 검사 없는 claude로 바꾸지 않는다', async () => {
    const cases: Array<[string, (client: FakeClient) => void, DeskAppOptions, number]> = [
      ['스튜디오에 닿지 못했습니다', (client) => (client.failProjects = true), {}, 0],
      ['colima start나 Docker Desktop으로 켠 뒤 다시 칩니다', () => {}, { dockerReady: async () => false }, 0],
      ['CLI가 없습니다', (client) => (client.failOpen = 'CLI가 없습니다'), {}, 0],
      ['도는 작업 1개', () => {}, {}, 1],
      ['설정이 틀렸습니다', (client) => (client.projectList = [{ id: 'my-app', name: '내 앱', folder: here, error: '설정이 틀렸습니다' } as never]), {}, 0],
    ];
    for (const [why, prepare, options, jobs] of cases) {
      const ctx = await withShell(options);
      registered(ctx.client);
      prepare(ctx.client);
      await ctx.type(here, jobs);
      const [kind, text] = ctx.answer()!;
      expect([why, kind]).toEqual([why, 'refuse']);
      expect(text).toContain(why);
      expect(text).toContain('command claude');
      expect(ctx.io.hint).not.toContain('여는 중');
      expect(ctx.app.state.slots[0]).toMatch(/^shell:/);
      expect(ctx.killed()).toBe(0);
    }
  });

  it('표식이 틀린 표지나 프롬프트에서 온 표지는 아무것도 하지 않는다', async () => {
    const ctx = await withShell();
    registered(ctx.client);
    await ctx.type(here, 0, 'f'.repeat(32));
    ctx.mark('D;0');
    ctx.mark('A');
    ctx.mark('B');
    ctx.mark(`claude;${Q};0;${Buffer.from(here).toString('hex')}`);
    await tick();
    expect(ctx.client.created).toEqual([]);
    expect(ctx.answer()).toBeUndefined();
  });

  it('여는 동안 Ctrl-C로 그만두면 칸을 빼앗지 않는다', async () => {
    const ctx = await withShell();
    registered(ctx.client);
    let opened: () => void = () => {};
    ctx.client.open = () => new Promise<void>((resolve) => (opened = resolve));
    await ctx.type();
    expect(ctx.client.created).toHaveLength(1);
    ctx.mark('D;130');
    ctx.mark('A');
    opened();
    await tick();
    expect(ctx.app.state.slots[0]).toMatch(/^shell:/);
    expect(ctx.io.hint).toContain('만든 세션은 사이드바에 있습니다');
  });

  it('다른 탭을 보는 동안 열리면 화면은 그대로 두고 그 탭의 칸만 바뀐다', async () => {
    const ctx = await withShell();
    registered(ctx.client);
    let opened: () => void = () => {};
    ctx.client.open = () => new Promise<void>((resolve) => (opened = resolve));
    await ctx.type();
    ctx.io.type('\x02T');
    await tick();
    const tab = ctx.app.state.tab;
    opened();
    await tick();
    expect(ctx.app.state.tab).toBe(tab);
    expect(ctx.app.state.parked[0]!.panes.slots[0]).toBe('made');
  });

  it('다른 컴퓨터의 스튜디오에 붙었으면 이 폴더로 세션을 만들지 않는다', async () => {
    const ctx = await withShell({ openHere: false });
    registered(ctx.client);
    await ctx.type();
    expect(ctx.answer()![0]).toBe('plain');
    expect(ctx.client.created).toEqual([]);
  });
});

describe('새 탭과 새 칸', () => {
  it('셸로 시작하고, 셸 칸에서 c는 새 탭의 셸이다', async () => {
    const ctx = setup([], {}, new FakeIo(160, 50));
    await tick();
    ctx.io.type('\x02|');
    await tick();
    expect(ctx.app.state.slots.slice(0, 2)).toEqual(['shell:1', 'shell:2']);
    ctx.io.type('\x02T');
    await tick();
    expect(ctx.app.state.slots[0]).toBe('shell:3');
    ctx.io.type('\x02c');
    await tick();
    expect(ctx.app.state.tabs).toHaveLength(3);
    expect(ctx.app.state.slots[0]).toBe('shell:4');
  });

  it('저절로 열린 셸은 글쇠가 가기 전까지만 세션에 자리를 내준다', async () => {
    const ctx = setup([item('a')]);
    await tick();
    expect(ctx.app.state.slots[0]).toBe('shell:1');
    ctx.io.type('\x02\r');
    await tick();
    expect(ctx.app.state.slots[0]).toBe('a');

    const typed = setup([item('a')]);
    await tick();
    typed.io.type('ls');
    typed.io.type('\x02\r');
    await tick();
    expect(typed.app.state.slots[0]).toBe('shell:1');
  });
});
