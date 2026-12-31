import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ExecResult } from '@jangseung/sandbox';
import type { LoadedProject } from '@jangseung/spec';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkNewTests } from './new-test-baseline';
import { runAtBaseline } from './test-baseline';

/**
 * 변경 전 실행 스크립트를 진짜 컨테이너에서 돌린다(#1992, 실패한 시험의 재실행은 #2019). busybox의 `cp`·`mktemp`·`base64`·`timeout`은 coreutils와 다르고,
 * 남은 프로세스는 `/proc`이 있는 곳에서만 볼 수 있다. 시험 실행기(`pytest`)는 컨테이너 안의 가짜 셸 스크립트다.
 */

const docker = spawnSync('docker', ['info'], { stdio: 'ignore', timeout: 10_000 }).status === 0;

/** 시험 파일의 지시를 읽는다. `eq <파일> <값>`은 다르면 단언 실패, `leave`는 프로세스를 남기고 끝남, `hang`은 남기고 끝나지 않음 */
const FAKE_PYTEST = `#!/bin/sh
echo ran >> /tmp/pytest-ran
for a in "$@"; do case "$a" in --junitxml=*) out=\${a#--junitxml=};; esac; done
leave() {
  sleep 3611 &
  sh -c 'trap "" TERM; sleep 3612; :' &
  setsid sleep 3613 &
}
cases=
for a in "$@"; do
  case "$a" in -*) continue;; esac
  name=$(echo "\${a%.py}" | tr / .)
  read -r op file want < "$a"
  body=
  case "$op" in
    eq) got=$(cat "$file"); [ "$got" = "$want" ] || body="<failure message=\\"assert '$got' == '$want'\\">x</failure>";;
    leave) leave;;
    hang) trap '' TERM; leave; while :; do sleep 1; done;;
  esac
  cases="$cases<testcase classname=\\"$name\\" name=\\"t\\">$body</testcase>"
done
echo "<testsuites><testsuite>$cases</testsuite></testsuites>" > "$out"
`;

describe.skipIf(!docker)('변경 전 실행: 실제 컨테이너(busybox:1.37)', () => {
  const name = `b-studio-new-test-${process.pid}-${Date.now()}`;
  let root: string;

  /** `signal`이 서면 제품처럼 호스트의 docker 클라이언트만 죽는다 */
  const execIn = (command: string[], input = '', signal?: AbortSignal): Promise<ExecResult> =>
    new Promise((resolve, reject) => {
      const child = spawn('docker', ['exec', '-i', '-w', '/app', name, ...command], { signal, killSignal: 'SIGKILL' });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => (stdout += String(chunk)));
      child.stderr.on('data', (chunk) => (stderr += String(chunk)));
      child.on('error', reject);
      child.on('close', (code) => resolve({ exitCode: code ?? -1, stdout, stderr }));
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    });
  const put = async (file: string, content: string) => {
    const { exitCode, stderr } = await execIn(['sh', '-c', 'mkdir -p "$(dirname "$1")" && cat > "$1" && chmod 755 "$1"', 'sh', file], content);
    if (exitCode !== 0) throw new Error(`컨테이너에 ${file}을 쓰지 못함: ${stderr}`);
  };
  /** 컨테이너에 있는 `sleep`의 인자. 서비스와 이 시험이 띄운 것까지 모두 */
  const sleeping = async () => (await execIn(['sh', '-c', 'for p in /proc/[0-9]*; do tr "\\0" " " < "$p/cmdline"; echo; done 2>/dev/null | sed -n "s/^sleep \\(36[0-9]*\\) $/\\1/p" | sort'])).stdout.trim().split('\n');

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'new-test-container-'));
    await mkdir(path.join(root, 'tests'));
    execFileSync('docker', ['run', '-d', '--init', '--memory', '64m', '-w', '/app', '--name', name, 'busybox:1.37', 'sleep', '3600'], { stdio: 'ignore' });
    await put('/bin/pytest', FAKE_PYTEST);
    await put('/app/value.txt', 'new');
  }, 60_000);
  afterEach(async () => {
    spawnSync('docker', ['rm', '-f', name], { stdio: 'ignore' });
    await rm(root, { recursive: true, force: true });
  }, 60_000);

  async function check(tests: Record<string, string>, timeoutMs?: number) {
    for (const [file, content] of Object.entries(tests)) {
      await writeFile(path.join(root, file), content);
      await put(`/app/${file}`, content);
    }
    const project = {
      root,
      spec: { workflow: { tests: [{ name: 't', service: 'api', command: ['pytest'] }] } },
      managed: [['api', { path: '.', template: 'fastapi' }]],
      dependsOn: {},
      databases: [],
    } as unknown as LoadedProject;
    return checkNewTests({
      project,
      sandbox: { exec: (_service, command, options) => execIn(command, options?.input) },
      changedFiles: Object.keys(tests),
      baseline: { load: async () => ({ kind: 'ok', files: [{ path: 'value.txt', content: Buffer.from('old'), executable: false }] }) },
      ...(timeoutMs ? { timeoutMs } : {}),
    });
  }
  const left = async () => (await execIn(['sh', '-c', 'cat value.txt; ls -d /tmp/b-studio-baseline.* 2>/dev/null'])).stdout;

  it('변경 전 코드에서 단언 실패와 통과를 가르고, 작업 폴더와 복사본을 남기지 않는다', async () => {
    const result = await check({ 'tests/test_new.py': 'eq value.txt new\n', 'tests/test_old.py': 'eq value.txt old\n' });
    expect(result?.files).toEqual([
      { path: 'tests/test_new.py', service: 'api', verdict: 'fails_before' },
      { path: 'tests/test_old.py', service: 'api', verdict: 'passes_before' },
    ]);
    expect(await left()).toBe('new');
  }, 60_000);

  it('시간 상한에 끊으면 시험이 띄운 프로세스를 새 세션으로 옮긴 것까지 끝내고, 서비스의 프로세스는 두고 본다', async () => {
    execFileSync('docker', ['exec', '-d', name, 'sleep', '3601']);
    const result = await check({ 'tests/test_hang.py': 'hang\n' }, 10_000);
    expect(result?.files).toEqual([{ path: 'tests/test_hang.py', service: 'api', verdict: 'unknown', reason: 'timeout' }]);
    expect(await sleeping()).toEqual(['3600', '3601']);
    expect(await left()).toBe('new');
  }, 60_000);

  it('제때 끝난 시험이 남긴 프로세스도 끝낸다', async () => {
    const result = await check({ 'tests/test_leave.py': 'leave\n' });
    expect(result?.files).toEqual([{ path: 'tests/test_leave.py', service: 'api', verdict: 'passes_before' }]);
    expect(await sleeping()).toEqual(['3600']);
  }, 60_000);

  it('복사하는 데 상한을 다 쓰면 시험을 시작하지 않는다', async () => {
    await put('/usr/local/bin/cp', '#!/bin/sh\nsleep 7\nexec /bin/cp "$@"\n');
    const result = await check({ 'tests/test_old.py': 'eq value.txt old\n' }, 6_000);
    expect(result?.files).toEqual([{ path: 'tests/test_old.py', service: 'api', verdict: 'unknown', reason: 'timeout' }]);
    expect((await execIn(['cat', '/tmp/pytest-ran'])).exitCode).not.toBe(0);
    expect(await left()).toBe('new');
  }, 60_000);

  describe('실패한 시험의 재실행(#2019)', () => {
    const LEAVE = `sleep 3611 & sh -c 'trap "" TERM; sleep 3612; :' & setsid sleep 3613 & touch /tmp/started`;
    const HANG = ['sh', '-c', `trap '' TERM; ${LEAVE}; while :; do sleep 1; done`];
    const rerun = (command: string[], options: { timeoutMs: number; signal?: AbortSignal }) =>
      runAtBaseline(
        { exec: (_service, argv, exec) => execIn(argv, exec?.input, exec?.signal) },
        { root, managed: [['api', { path: '.', template: 'fastapi' }]] } as unknown as LoadedProject,
        'api',
        command,
        { kind: 'ok', files: [{ path: 'value.txt', content: Buffer.from('old'), executable: false }] },
        options,
      );
    const started = async () => (await execIn(['test', '-e', '/tmp/started'])).exitCode === 0;

    it('시간 상한에 끊으면 시험이 띄운 프로세스와 복사본을 남기지 않고, 서비스의 프로세스는 두고 본다', async () => {
      execFileSync('docker', ['exec', '-d', name, 'sleep', '3601']);
      expect(await rerun(HANG, { timeoutMs: 8_000 })).toEqual({ label: 'unknown', reason: 'timeout' });
      expect(await started()).toBe(true);
      expect(await sleeping()).toEqual(['3600', '3601']);
      expect(await left()).toBe('new');
    }, 60_000);

    it('부른 쪽이 먼저 떠나도 컨테이너 안에서 상한에 끝난다', async () => {
      const cancel = new AbortController();
      const result = rerun(HANG, { timeoutMs: 8_000, signal: cancel.signal });
      await vi.waitUntil(started, { timeout: 6_000, interval: 100 });
      cancel.abort();
      expect(await result).toEqual({ label: 'unknown', reason: 'aborted' });
      await vi.waitFor(async () => {
        expect(await sleeping()).toEqual(['3600']);
        expect(await left()).toBe('new');
      }, { timeout: 15_000, interval: 500 });
    }, 60_000);

    it('제때 끝난 시험이 남긴 프로세스도 끝내고, 라벨은 시험의 종료 코드로 정한다', async () => {
      expect(await rerun(['sh', '-c', `${LEAVE}; test "$(cat value.txt)" = new`], { timeoutMs: 20_000 })).toEqual({ label: 'before' });
      expect(await rerun(['sh', '-c', `${LEAVE}; test "$(cat value.txt)" = old`], { timeoutMs: 20_000 })).toEqual({ label: 'now' });
      expect(await rerun(['없는-명령'], { timeoutMs: 20_000 })).toEqual({ label: 'unknown', reason: 'setup-failed' });
      expect(await sleeping()).toEqual(['3600']);
    }, 60_000);

    it('복사하는 데 상한을 다 쓰면 시험을 시작하지 않는다', async () => {
      await put('/usr/local/bin/cp', '#!/bin/sh\nsleep 5\nexec /bin/cp "$@"\n');
      expect(await rerun(['touch', '/tmp/started'], { timeoutMs: 4_000 })).toEqual({ label: 'unknown', reason: 'timeout' });
      await vi.waitFor(async () => expect(await left()).toBe('new'), { timeout: 10_000, interval: 500 });
      expect(await started()).toBe(false);
    }, 60_000);

    it('`timeout`이 `-s KILL`을 받지 않으면 상한 없이 돌려 라벨은 그대로 낸다', async () => {
      await put('/usr/local/bin/timeout', '#!/bin/sh\nexit 1\n');
      expect(await rerun(['test', '-e', 'value.txt'], { timeoutMs: 20_000 })).toEqual({ label: 'now' });
    }, 60_000);
  });
});
