import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { repositoryNote } from './repository-note';

let root: string | undefined;
afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

describe('결과를 브랜치로 받을 수 없는 폴더', () => {
  it('Git이 아니거나 커밋이 없거나 저장소의 하위 폴더면 까닭과 할 일을, 커밋이 있으면 아무것도 내지 않는다', async () => {
    root = await realpath(await mkdtemp(path.join(tmpdir(), 'jangseung-note-')));
    const app = path.join(root, 'app');
    const web = path.join(app, 'web');
    await mkdir(web, { recursive: true });
    const git = (...args: string[]) => promisify(execFile)('git', ['-C', app, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args]);

    expect(await repositoryNote(app, false)).toContain('git init');
    await git('init', '-q');
    expect(await repositoryNote(app, false)).toContain('아직 커밋이 없습니다');
    await writeFile(path.join(app, 'a.txt'), 'a');
    await git('add', '-A');
    await git('commit', '-q', '--no-verify', '-m', '시작');
    expect(await repositoryNote(app, false)).toBeUndefined();
    expect(await repositoryNote(web, false)).toContain(`${app}를 등록하세요`);
    // studio.yaml이 모노레포로 선언했을 수 있다
    expect(await repositoryNote(web, true)).toBeUndefined();
  });
});
