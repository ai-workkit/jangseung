/**
 * desk의 「폴더 없음」과 두 동작: 새 요청의 프로젝트 고르기에서 x로 빼고(한 번 묻는다) m으로 새 자리에 다시 잇는다. 스튜디오는 가짜다
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeskApp, type DeskClient, type DeskIo } from './desk';
import type { FolderListingView, FolderProposalView } from './folder';
import { stripAnsi } from './screen';
import type { DeskItem, DeskProject } from './types';

const item: DeskItem = { kind: 'session', id: 'a', title: '요청', projectName: 'old', state: 'idle', backend: 'claude-code', lastActivityAt: '2026-10-23T00:00:00Z' };

class FakeIo implements DeskIo {
  out: string[] = [];
  #input: (chunk: string) => void = () => {};
  write(data: string) {
    this.out.push(data);
  }
  size() {
    return { cols: 140, rows: 40 };
  }
  onInput(listener: (chunk: string) => void) {
    this.#input = listener;
  }
  onResize() {}
  setRaw() {}
  type(chunk: string) {
    this.#input(chunk);
  }
}

function screenText(io: FakeIo): string {
  const rows: string[] = [];
  for (const chunk of io.out) {
    for (const match of chunk.matchAll(/\x1b\[(\d+);1H([^\x1b]*(?:\x1b(?!\[\d+;1H)[^\x1b]*)*)/g)) rows[Number(match[1]) - 1] = stripAnsi(match[2]!);
  }
  return rows.join('\n');
}

const listing: FolderListingView = { path: '/Users/me', parent: '/Users', children: [{ name: 'new', path: '/Users/me/new', hasChildren: false, hints: [] }], truncated: false, totalCount: 1 };
const proposal: FolderProposalView = { detection: { folder: '/Users/me/new', name: 'new', hasSpec: true, services: [], infra: [], defaultInfra: [], warnings: [] }, files: [] };

const shop: DeskProject = { id: 'shop', name: 'shop', folder: '/Users/me/shop' };
const gone: DeskProject = { id: 'old', name: 'old', folder: '/Users/me/old', missing: true, error: '폴더가 없습니다: /Users/me/old' };
const example: DeskProject = { id: 'orders', name: 'orders' };

class FakeClient implements DeskClient {
  calls: string[] = [];
  list: DeskProject[] = [shop, gone, example];
  proposal = proposal;
  async agents() {
    return { items: [item] };
  }
  async projects() {
    return this.list;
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
  async folders() {
    return listing;
  }
  async proposeFolder(folder: string) {
    this.calls.push(`propose ${folder}`);
    return this.proposal;
  }
  async registerFolder(folder: string): Promise<never> {
    throw new Error(`다시 잇기는 등록을 부르지 않는다: ${folder}`);
  }
  async removeProject(id: string) {
    this.calls.push(`remove ${id}`);
    this.list = this.list.filter((project) => project.id !== id);
    return { id, path: '/Users/me/old' };
  }
  async relinkProject(id: string, folder: string) {
    this.calls.push(`relink ${id} ${folder}`);
    this.list = this.list.map((project) => (project.id === id ? { id, name: 'new', folder } : project));
    return { id, path: folder, written: [], excluded: false };
  }
}

async function tick(ms = 50): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
}

async function open(client = new FakeClient()) {
  const io = new FakeIo();
  const app = new DeskApp(client, [item], io, {});
  void app.run();
  io.type('\x02n');
  await tick();
  return { client, io, app };
}

const DOWN = '\x1b[B';
const UP = '\x1b[A';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('폴더가 없어진 프로젝트', () => {
  it('프로젝트 고르기에 「폴더 없음」으로 보이고, Enter로는 요청을 쓰지 못한다', async () => {
    const ctx = await open();
    expect(ctx.app.state.prompt).toMatchObject({ step: 'project', projectIndex: 0 });
    expect(screenText(ctx.io)).toContain('폴더 없음 1개');
    ctx.io.type(DOWN);
    await tick();
    expect(screenText(ctx.io)).toContain('‹old · 폴더 없음›');
    expect(screenText(ctx.io)).toContain('m 다시 잇기');
    expect(screenText(ctx.io)).toContain('x 빼기');
    ctx.io.type('\r');
    await tick();
    expect(ctx.app.state.prompt?.step).toBe('project');
  });

  it('x는 한 번 묻고 파일과 기록이 남는다고 알린 뒤, y일 때만 뺀다', async () => {
    const ctx = await open();
    ctx.io.type(`${DOWN}x`);
    await tick();
    expect(screenText(ctx.io)).toContain('폴더 안의 파일과 세션 기록은 지우지 않습니다');
    expect(screenText(ctx.io)).toContain('y 빼기');
    ctx.io.type('n');
    await tick();
    expect(ctx.client.calls).toEqual([]);
    expect(ctx.app.state.prompt).toBeDefined();
    ctx.io.type('xy');
    await tick();
    expect(ctx.client.calls).toEqual(['remove old']);
    expect(ctx.app.state.message).toContain('‹old›을 목록에서 뺐습니다');
    expect(ctx.app.state.prompt?.projects.map((project) => project.id)).toEqual(['shop', 'orders']);
  });

  it('거절되면 까닭을 보인다', async () => {
    const client = new FakeClient();
    client.removeProject = async () => {
      throw new Error('열린 세션이 있습니다');
    };
    const ctx = await open(client);
    ctx.io.type('xy');
    await tick();
    expect(ctx.app.state.message).toContain('열린 세션이 있습니다');
  });

  it('m은 폴더 화면을 다시 잇기로 열고, y면 id를 유지해 잇는다', async () => {
    const ctx = await open();
    ctx.io.type(`${DOWN}m`);
    await tick();
    expect(ctx.app.state.folder).toMatchObject({ relink: { id: 'old', name: 'old' } });
    expect(screenText(ctx.io)).toContain('폴더 다시 잇기');
    ctx.io.type('new\r');
    await tick();
    expect(screenText(ctx.io)).toContain('y · Enter 이 폴더로 다시 잇기');
    ctx.io.type('y');
    await tick();
    expect(ctx.client.calls).toContain('relink old /Users/me/new');
    expect(ctx.app.state.message).toContain('다시 이었습니다');
    expect(ctx.app.state.prompt).toMatchObject({ step: 'request' });
  });

  it('다른 id로 등록한 폴더는 다시 잇지 못한다고 보인다', async () => {
    const client = new FakeClient();
    client.proposal = { ...proposal, registeredId: 'shop' };
    const ctx = await open(client);
    ctx.io.type(`${DOWN}m`);
    await tick();
    ctx.io.type('new\r');
    await tick();
    expect(screenText(ctx.io)).toContain('다른 프로젝트(shop)');
    ctx.io.type('y');
    await tick();
    expect(client.calls.some((call) => call.startsWith('relink'))).toBe(false);
  });

  it('폴더가 있는 프로젝트 하나뿐이어도 ↑로 고르기에 돌아가 뺄 수 있고, 예제는 빼지 않는다', async () => {
    const client = new FakeClient();
    client.list = [shop];
    const ctx = await open(client);
    expect(ctx.app.state.prompt?.step).toBe('request');
    ctx.io.type(`${UP}x`);
    await tick();
    expect(screenText(ctx.io)).toContain('‹shop›');
    ctx.io.type('y');
    await tick();
    expect(client.calls).toEqual(['remove shop']);

    const other = new FakeClient();
    other.list = [example, { id: 'blog', name: 'blog' }];
    const second = await open(other);
    second.io.type('xy');
    await tick();
    expect(other.calls).toEqual([]);
  });

  it('남은 것이 없어진 폴더뿐이면 폴더 열기가 아니라 고르기를 연다', async () => {
    const client = new FakeClient();
    client.list = [gone];
    const ctx = await open(client);
    expect(ctx.app.state.folder).toBeUndefined();
    expect(ctx.app.state.prompt).toMatchObject({ step: 'project', projects: [{ id: 'old', missing: true }] });
  });
});
