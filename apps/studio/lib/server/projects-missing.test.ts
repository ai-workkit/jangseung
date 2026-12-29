import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listProjects } from './projects';

const roots: string[] = [];
let base: string;

beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), 'jangseung-missing-'));
  roots.push(base);
  await mkdir(path.join(base, 'examples'));
  vi.stubEnv('JANGSEUNG_PROJECTS_DIR', path.join(base, 'examples'));
  vi.stubEnv('JANGSEUNG_PROJECT_REGISTRY', path.join(base, 'projects.json'));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function register(entries: Record<string, string>): Promise<void> {
  const projects = Object.entries(entries).map(([id, folder]) => ({ id, path: folder, addedAt: '2026-01-01T00:00:00.000Z' }));
  await writeFile(path.join(base, 'projects.json'), JSON.stringify({ version: 1, projects }));
}

const byId = async () => Object.fromEntries((await listProjects()).map((project) => [project.id, project]));

describe('등록한 폴더가 없음을 설정 오류와 구분한다', () => {
  it('폴더가 없거나 그 자리가 파일이면 missing이고, 설정이 틀린 폴더는 missing이 아니다', async () => {
    await mkdir(path.join(base, 'broken'));
    await writeFile(path.join(base, 'broken', 'studio.yaml'), 'name: [\n');
    await mkdir(path.join(base, 'empty'));
    await writeFile(path.join(base, 'file'), 'x');
    await register({ gone: path.join(base, 'gone'), file: path.join(base, 'file'), under: path.join(base, 'file', 'sub'), broken: path.join(base, 'broken'), empty: path.join(base, 'empty') });

    const projects = await byId();
    for (const id of ['gone', 'file', 'under']) {
      expect(projects[id], id).toMatchObject({ missing: true, folder: expect.any(String), error: expect.stringContaining('폴더가 없습니다') });
    }
    for (const id of ['broken', 'empty']) {
      expect(projects[id]!.error, id).toBeTruthy();
      expect(projects[id]!.missing, id).toBeUndefined();
    }
  });

  it.skipIf(process.getuid?.() === 0)('읽을 권한이 없어 확인하지 못하면 없음으로 적지 않는다', async () => {
    const locked = path.join(base, 'locked');
    await mkdir(path.join(locked, 'app'), { recursive: true });
    await register({ app: path.join(locked, 'app') });
    await chmod(locked, 0o000);
    try {
      const projects = await byId();
      expect(projects.app!.missing).toBeUndefined();
      expect(projects.app!.error).toContain('폴더를 확인하지 못했습니다');
    } finally {
      await chmod(locked, 0o700);
    }
  });
});
