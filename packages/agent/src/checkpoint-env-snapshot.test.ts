import { execFile, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { native } from '@jangseung/sandbox';
import { afterEach, beforeEach, expect, it } from 'vitest';

/**
 * 네이티브 모듈의 git 일은 tokio 스레드에서 돈다. 그 스레드가 환경 변수를 직접 읽으면 JS가 `process.env`를 바꾸는 순간과 겹쳐 프로세스가 SIGSEGV로 죽는다(#1904).
 * 앞의 두 시험은 "일을 시작할 때 뜬 환경만 쓴다"를 순서를 고정해 확인하고, 마지막 시험은 실제로 겹치게 돌려 죽지 않는지 본다.
 */

let root: string;
let saved: NodeJS.ProcessEnv;

beforeEach(async () => {
  saved = { ...process.env };
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'checkpoint-env-')));
});
afterEach(async () => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
  await rm(root, { recursive: true, force: true });
});

/** 부를 때마다 `ENV_MARK`·`TMPDIR`·인자를 적고, 첫 호출은 `go` 파일이 생길 때까지 기다리는 git 껍데기 */
async function gatedGit(): Promise<{ file: string; log: string; go: string }> {
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const bin = path.join(root, 'bin');
  const [file, log, go] = [path.join(bin, 'git'), path.join(root, 'calls.log'), path.join(root, 'go')];
  await mkdir(bin);
  await writeFile(file, `#!/bin/sh\nprintf '%s|%s|%s\\n' "$ENV_MARK" "$TMPDIR" "$*" >> '${log}'\nn=0\nwhile [ ! -e '${go}' ] && [ $n -lt 1000 ]; do sleep 0.01; n=$((n+1)); done\nexec '${realGit}' "$@"\n`);
  await chmod(file, 0o755);
  return { file, log, go };
}

async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 1000 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  expect(done()).toBe(true);
}

/** 첫 git 호출이 도는 동안 환경을 바꾸고 이어 가게 한 뒤, git 호출마다 본 `[ENV_MARK, TMPDIR, 인자]`를 돌려준다 */
async function changeEnvDuring(work: Promise<string>, { log, go }: { log: string; go: string }): Promise<{ result: string; calls: string[][] }> {
  await until(() => existsSync(log));
  process.env.ENV_MARK = 'after';
  process.env.TMPDIR = path.join(root, 'tmp-after');
  await writeFile(go, '');
  const result = await work;
  const calls = (await readFile(log, 'utf8')).trim().split('\n').map((line) => line.split('|'));
  return { result, calls };
}

it('체크포인트 연산이 도는 동안 process.env가 바뀌어도 시작할 때의 환경으로 끝까지 돈다', async () => {
  const git = await gatedGit();
  const repo = path.join(root, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-q', '--allow-empty', '-m', 'first']);
  process.env.ENV_MARK = 'before';
  const { result, calls } = await changeEnvDuring(native.checkpointRemote('headState', JSON.stringify({ root: repo, gitBin: git.file }), async () => '{}'), git);
  expect(JSON.parse(result)).toMatchObject({ ok: true });
  expect(calls.length).toBeGreaterThan(1);
  expect(calls.map(([mark]) => mark)).toEqual(calls.map(() => 'before'));
});

it('병합 미리 재생도 시작할 때의 환경과 임시 폴더를 쓴다', async () => {
  const git = await gatedGit();
  const [tmpBefore, a, b] = [path.join(root, 'tmp-before'), path.join(root, 'a'), path.join(root, 'b')];
  for (const dir of [tmpBefore, path.join(root, 'tmp-after'), path.join(a, 'objects'), path.join(b, 'objects')]) await mkdir(dir, { recursive: true });
  process.env.ENV_MARK = 'before';
  process.env.TMPDIR = tmpBefore;
  process.env.PATH = `${path.dirname(git.file)}:${process.env.PATH}`;
  const { calls } = await changeEnvDuring(native.mergePreviewReplay(a, 'a'.repeat(40), b, 'b'.repeat(40), 15_000), git);
  expect(calls.length).toBeGreaterThan(1);
  expect(calls.map(([mark]) => mark)).toEqual(calls.map(() => 'before'));
  // 임시 저장소도 시작할 때의 임시 폴더 아래에 만든다
  expect(calls.find(([, , args]) => args?.includes('init'))?.[2]).toContain(tmpBefore);
});

it('git 연산과 process.env 쓰기를 겹쳐도 프로세스가 죽지 않는다', async () => {
  const addon = fileURLToPath(new URL('../../sandbox/native/jangseung_node.node', import.meta.url));
  const script = `
    const { checkpointRemote } = require(process.argv[1]);
    const input = JSON.stringify({ root: '/', gitBin: '/usr/bin/true' });
    const end = Date.now() + 1000;
    let inflight = 0;
    (async () => {
      while (Date.now() < end) {
        while (inflight < 16) { inflight++; checkpointRemote('remoteUrl', input, async () => '{}').finally(() => { inflight--; }); }
        for (let i = 0; i < 4000; i++) process.env['RACE_' + (i % 200)] = 'x'.repeat(1 + ((i * 37) % 3000));
        for (let i = 0; i < 200; i++) delete process.env['RACE_' + i];
        await new Promise(setImmediate);
      }
      process.exit(0);
    })();`;
  const signal = await new Promise((resolve) => {
    execFile(process.execPath, ['-e', script, addon], { timeout: 30_000 }, (error) => resolve(error ? (error.signal ?? `종료 코드 ${error.code}`) : null));
  });
  expect(signal).toBeNull();
}, 40_000);
