/** 등록에서 빼기와 새 자리로 다시 잇기. 폴더는 임시 폴더, 세션 목록은 가짜다 */
import { mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ sessions: [] as Array<{ projectId: string; status: string }> }));
vi.mock('./sessions', () => ({ listSessions: async () => mocks.sessions }));

import { relinkProject, removeProject } from './project-admin';
import { readRegistry, registerFolder } from './project-registry';
import { listProjects } from './projects';

const roots: string[] = [];
let base: string;
let file: string;

beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), 'jangseung-admin-'));
  roots.push(base);
  file = path.join(base, 'projects.json');
  mocks.sessions = [];
  await mkdir(path.join(base, 'examples'));
  vi.stubEnv('JANGSEUNG_PROJECTS_DIR', path.join(base, 'examples'));
  vi.stubEnv('JANGSEUNG_PROJECT_REGISTRY', file);
  vi.stubEnv('JANGSEUNG_PROJECTS_STATE_DIR', path.join(base, 'state'));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function source(name: string): Promise<string> {
  const folder = path.join(base, name);
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, 'main.sh'), 'true\n');
  return folder;
}

async function registered(name: string): Promise<{ id: string; folder: string }> {
  const folder = await source(name);
  const { id } = await registerFolder(folder, new Set(), file, { workspace: { test: ['true'] } });
  return { id, folder };
}

/** 폴더 안의 모든 파일과 내용 */
async function snapshot(folder: string): Promise<Record<string, string>> {
  const entries = await readdir(folder, { recursive: true, withFileTypes: true });
  const files = entries.filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name));
  return Object.fromEntries(await Promise.all(files.sort().map(async (name) => [path.relative(folder, name), await readFile(name, 'utf8')] as const)));
}

describe('등록에서 빼기', () => {
  it('목록의 항목만 지우고 폴더 안의 파일(생성 파일 포함)은 그대로 둔다', async () => {
    const app = await registered('app');
    const other = await registered('other');
    mocks.sessions = [{ projectId: app.id, status: 'stopped' }, { projectId: other.id, status: 'ready' }];
    const before = await snapshot(app.folder);
    expect(Object.keys(before)).toContain('studio.yaml');

    await expect(removeProject(app.id)).resolves.toEqual({ id: app.id, path: app.folder });

    expect((await readRegistry(file)).map((entry) => entry.id)).toEqual([other.id]);
    expect(await snapshot(app.folder)).toEqual(before);
  });

  it('폴더가 없어진 항목도 뺀다', async () => {
    const app = await registered('app');
    await rm(app.folder, { recursive: true });
    await removeProject(app.id);
    expect(await readRegistry(file)).toEqual([]);
  });

  it.each(['idle', 'starting', 'ready', 'failed'])('%s 세션이 있으면 409로 거절한다', async (status) => {
    const app = await registered('app');
    mocks.sessions = [{ projectId: app.id, status }];
    await expect(removeProject(app.id)).rejects.toMatchObject({ status: 409 });
    expect(await readRegistry(file)).toHaveLength(1);
  });

  it('예제 폴더 프로젝트는 400, 모르는 id는 404다', async () => {
    const example = await source('examples/demo');
    await writeFile(path.join(example, 'studio.yaml'), 'name: [\n');
    await expect(removeProject('demo')).rejects.toMatchObject({ status: 400 });
    await expect(removeProject('nope')).rejects.toMatchObject({ status: 404 });
    expect(await readdir(example)).toContain('studio.yaml');
  });
});

describe('새 자리로 다시 잇기', () => {
  it('옮긴 폴더를 같은 id로 잇는다', async () => {
    const app = await registered('app');
    const moved = path.join(base, 'moved');
    await rename(app.folder, moved);
    const before = await snapshot(moved);

    await expect(relinkProject(app.id, moved)).resolves.toMatchObject({ id: app.id, path: moved, written: [] });

    expect(await readRegistry(file)).toEqual([expect.objectContaining({ id: app.id, path: moved, addedAt: expect.any(String), generatedHashes: expect.any(Object) })]);
    expect(await snapshot(moved)).toEqual(before);
    expect((await listProjects())[0]).toMatchObject({ id: app.id, folder: moved });
    expect((await listProjects())[0]!.error).toBeUndefined();
  });

  it('다른 id로 등록한 폴더는 링크로 가리켜도 409이고 아무것도 바꾸지 않는다', async () => {
    const app = await registered('app');
    const other = await registered('other');
    await symlink(other.folder, path.join(base, 'alias'));
    const before = await readFile(file, 'utf8');

    for (const target of [other.folder, path.join(base, 'alias'), `${other.folder}/`]) {
      await expect(relinkProject(app.id, target), target).rejects.toMatchObject({ status: 409 });
    }
    expect(await readFile(file, 'utf8')).toBe(before);
  });

  it('도는 세션이 있으면 409이고 새 폴더에 아무것도 쓰지 않는다', async () => {
    const app = await registered('app');
    const next = await source('next');
    mocks.sessions = [{ projectId: app.id, status: 'ready' }];

    await expect(relinkProject(app.id, next, { workspace: { test: ['true'] } })).rejects.toMatchObject({ status: 409 });

    expect(await readdir(next)).toEqual(['main.sh']);
    expect((await readRegistry(file))[0]!.path).toBe(app.folder);
  });

  it('폴더 열기와 같은 검사를 거친다: 없는 폴더, 돌릴 것이 없는 폴더, 읽지 못하는 studio.yaml은 잇지 않는다', async () => {
    const app = await registered('app');
    const plain = await source('plain');
    const broken = await source('broken');
    await writeFile(path.join(broken, 'studio.yaml'), 'name: [\n');

    for (const target of [path.join(base, 'nope'), plain, broken]) await expect(relinkProject(app.id, target), target).rejects.toThrow();

    expect((await readRegistry(file))[0]!.path).toBe(app.folder);
    expect(await readdir(plain)).toEqual(['main.sh']);
  });

  it('예제 프로젝트의 폴더와 예제 id는 거절한다', async () => {
    const app = await registered('app');
    const example = await source('examples/demo');
    await writeFile(path.join(example, 'studio.yaml'), 'name: [\n');

    await expect(relinkProject(app.id, example)).rejects.toMatchObject({ status: 409 });
    await expect(relinkProject('demo', app.folder)).rejects.toMatchObject({ status: 400 });
  });
});
