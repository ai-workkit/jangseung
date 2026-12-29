/** 등록 파일을 바꾸는 동안 다른 항목을 잃지 않고, 읽지 못하는 파일을 덮어쓰지 않는다 */
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readRegistry, registerFolder, unregisterProject } from './project-registry';

const roots: string[] = [];
let base: string;
let file: string;

beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), 'jangseung-registry-safety-'));
  roots.push(base);
  file = path.join(base, 'projects.json');
  vi.stubEnv('JANGSEUNG_PROJECTS_STATE_DIR', path.join(base, 'state'));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function source(name: string): Promise<string> {
  const folder = path.join(base, name);
  await mkdir(folder);
  await writeFile(path.join(folder, 'main.sh'), 'true\n');
  return folder;
}

const workspace = { workspace: { test: ['true'] } };

describe('등록 파일 안전', () => {
  it.each([['{"version":1,"projects":[{"id":"a",'], ['{"projects":{}}'], ['null']])('읽지 못하는 등록 파일(%s)은 덮어쓰지 않고, 폴더에도 아무것도 쓰지 않는다', async (text) => {
    await writeFile(file, text);
    const folder = await source('app');

    await expect(registerFolder(folder, new Set(), file, workspace)).rejects.toThrow('등록 파일');
    await expect(unregisterProject('a', file)).rejects.toThrow('등록 파일');

    expect(await readFile(file, 'utf8')).toBe(text);
    expect(await readdir(folder)).toEqual(['main.sh']);
  });

  it('동시에 등록해도 모든 항목이 남는다', async () => {
    const folders = await Promise.all(Array.from({ length: 6 }, (_, index) => source(`app-${index}`)));

    await Promise.all(folders.map((folder) => registerFolder(folder, new Set(), file, workspace)));

    expect((await readRegistry(file)).map((entry) => entry.path).sort()).toEqual(folders.sort());
  });

  it('하나를 빼도 읽지 않는 항목과 모르는 필드는 그대로 둔다', async () => {
    const odd = { id: 'Not An Id', path: '/x', note: 'hand' };
    await writeFile(file, JSON.stringify({ version: 1, extra: 1, projects: [{ id: 'a', path: '/a', pinned: true }, odd, { id: 'b', path: '/b' }] }));

    expect(await unregisterProject('b', file)).toBe(true);

    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ version: 1, extra: 1, projects: [{ id: 'a', path: '/a', pinned: true }, odd] });
  });
});
