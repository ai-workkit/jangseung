import { spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ExecResult, Sandbox } from '@jangseung/sandbox';
import type { LoadedProject } from '@jangseung/spec';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AgentEvent } from './agent-types';
import { VerificationGate, type GateOptions } from './gate';
import type { BaselineFile, BaselineSource } from './test-baseline';
import { fakeSandbox } from './test-helpers';
import { Workspace } from './workspace';

/**
 * 시험 단계가 통과한 뒤, 이번에 더하거나 바꾼 시험 파일을 변경 전 코드 복사본에 얹어 한 번 돌리는 확인.
 * 컨테이너 안 스크립트는 로컬 `sh`로 그대로 돌리고, 시험 실행기(`npx vitest`)와 선언한 시험 명령(`pnpm test`)은 임시 폴더의 가짜 실행 파일이다.
 * 가짜 실행기는 시험 파일의 지시를 읽는다: `eq <파일> <값>`은 내용이 다르면 단언 실패, `import <파일>`은 파일이 없으면 파일 전체를 읽지 못함, `sleep`은 끝나지 않음.
 */

const FAKE_NPX = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const out = args.find((a) => a.startsWith('--outputFile=')).slice('--outputFile='.length);
const files = args.slice(2).filter((a) => !a.startsWith('--'));
const testResults = files.map((file) => {
  const assertionResults = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\\n').filter(Boolean)) {
    const [op, target, want] = line.split(' ');
    if (op === 'sleep') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);
    if (op === 'import' && !fs.existsSync(target)) return { name: path.resolve(file), status: 'failed', message: 'Cannot find module ' + target, assertionResults: [] };
    if (op === 'write') fs.writeFileSync(target, want);
    if (op === 'eq') {
      const got = fs.readFileSync(target, 'utf8').trim();
      assertionResults.push(got === want
        ? { title: line, status: 'passed', failureMessages: [] }
        : { title: line, status: 'failed', failureMessages: ['AssertionError: expected ' + got + ' to be ' + want] });
    }
    if (op === 'throw') assertionResults.push({ title: line, status: 'failed', failureMessages: ['TypeError: discount is not a function'] });
  }
  return { name: path.resolve(file), status: 'passed', assertionResults };
});
fs.writeFileSync(out, JSON.stringify({ testResults }));
process.exit(testResults.some((f) => f.assertionResults.some((a) => a.status === 'failed') || f.status === 'failed') ? 1 : 0);
`;

let root: string;
let bin: string;
let scratch: string;
let execs: string[][];

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'gate-new-test-'));
  bin = await mkdtemp(path.join(tmpdir(), 'gate-new-test-bin-'));
  scratch = await mkdtemp(path.join(tmpdir(), 'gate-new-test-tmp-'));
  execs = [];
  await mkdir(path.join(root, 'web/src'), { recursive: true });
  await writeFile(path.join(root, 'web/package.json'), JSON.stringify({ scripts: { test: 'vitest run' }, devDependencies: { vitest: '1' } }));
  await writeFile(path.join(root, 'web/src/value.txt'), 'old');
  await writeFile(path.join(root, 'compose.yaml'), 'services:\n  web: { build: ./web }\n');
  await writeFile(path.join(bin, 'npx'), FAKE_NPX);
  await writeFile(path.join(bin, 'pnpm'), '#!/bin/sh\nexit 0\n');
  await chmod(path.join(bin, 'npx'), 0o755);
  await chmod(path.join(bin, 'pnpm'), 0o755);
});
afterEach(() => Promise.all([root, bin, scratch].map((dir) => rm(dir, { recursive: true, force: true }))));

function project(overrides: { tests?: unknown[]; dependsOn?: Record<string, string[]>; databases?: unknown[] } = {}): LoadedProject {
  return {
    root,
    spec: { name: 'p', workflow: { tests: overrides.tests ?? [{ name: 'web-test', service: 'web', command: ['pnpm', 'test'] }] } },
    managed: [['web', { source: 'managed', template: 'nextjs', path: 'web', port: 3000, preview: 'browser' }]],
    dependsOn: overrides.dependsOn ?? {},
    databases: overrides.databases ?? [],
    composeServices: ['web'],
  } as unknown as LoadedProject;
}

function sandboxFor(loaded: LoadedProject): Sandbox {
  const sandbox = fakeSandbox(loaded, []);
  sandbox.exec = (service: string, command: string[], options?: { input?: string; signal?: AbortSignal }): Promise<ExecResult> => {
    // 게이트가 시험 직전에 보내는 보고서 지우기는 호스트의 /tmp를 건드리므로 돌리지 않는다
    if (command[2]?.startsWith('rm -f /tmp/')) return Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
    execs.push(command);
    return new Promise((resolve, reject) => {
      const child = spawn(command[0]!, command.slice(1), { cwd: path.join(root, service), env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TMPDIR: scratch }, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => (stdout += String(chunk)));
      child.stderr.on('data', (chunk) => (stderr += String(chunk)));
      const abort = () => {
        process.kill(-child.pid!, 'SIGKILL');
        reject(new Error('aborted'));
      };
      options?.signal?.addEventListener('abort', abort, { once: true });
      child.on('error', reject);
      child.on('close', (code) => {
        options?.signal?.removeEventListener('abort', abort);
        resolve({ exitCode: code ?? -1, stdout, stderr });
      });
      child.stdin.on('error', () => {});
      child.stdin.end(options?.input ?? '');
    });
  };
  return sandbox;
}

const baselineFile = (name: string, content: string | null): BaselineFile => ({ path: name, content: content === null ? null : Buffer.from(content), executable: false });

/** 이번 변경(web/src/value.txt를 old→new, 그리고 주어진 파일)을 만들고 게이트를 한 번 돌린다 */
async function run(files: Record<string, string>, options: { project?: LoadedProject; baseline?: BaselineSource | null; timeoutMs?: number; code?: boolean; gate?: Partial<GateOptions> } = {}) {
  const loaded = options.project ?? project();
  const events: AgentEvent[] = [];
  const workspace = new Workspace(root);
  const baseline: BaselineSource = {
    load: async () => ({
      kind: 'ok',
      files: [...(options.code === false ? [] : [baselineFile('web/src/value.txt', 'old')]), ...Object.keys(files).map((name) => baselineFile(name, null))],
    }),
  };
  const gateOptions: GateOptions = {
    project: loaded,
    sandbox: sandboxFor(loaded),
    workspace,
    allowBreaking: false,
    maxVerifyAttempts: 3,
    fetcher: async () => ({}) as never,
    onEvent: (event) => events.push(event),
    ...(options.baseline === null ? {} : { baseline: options.baseline ?? baseline }),
    ...(options.timeoutMs ? { newTestTimeoutMs: options.timeoutMs } : {}),
    ...options.gate,
  };
  const gate = await VerificationGate.create(gateOptions);
  if (options.code !== false) await workspace.write('web/src/value.txt', 'new');
  for (const [name, content] of Object.entries(files)) await workspace.write(name, content);
  const outcome = await gate.check();
  const event = events.find((entry) => entry.type === 'new_test_baseline');
  const warnings = events.flatMap((entry) => (entry.type === 'warning' ? [entry.message] : []));
  return { outcome, result: event?.type === 'new_test_baseline' ? event.result : undefined, warnings };
}

const baselineRuns = () => execs.filter((command) => command.join(' ').includes('.b-studio-new-test-report')); // 실패한 선언 시험의 변경 전 실행(ADR-235)은 세지 않는다

describe('새로 더하거나 바꾼 시험을 변경 전 코드에서 돌려 보기', () => {
  it('변경 전 코드에서 단언이 실패하면 확인하는 시험, 통과하면 알림, 읽지 못하면 판단 못 함이고 게이트 판정은 통과 그대로다', async () => {
    await writeFile(path.join(root, 'web/src/added.txt'), 'x');
    const { outcome, result, warnings } = await run({
      'web/src/a.test.ts': 'eq src/value.txt new\n',
      'web/src/b.test.ts': 'eq src/value.txt old\n',
      'web/src/c.test.ts': 'import src/helper.txt\n',
      'web/src/d.test.ts': 'throw\n',
      'web/src/helper.txt': 'h',
    });
    expect(outcome.kind).toBe('pass');
    // b는 지금 코드에서는 실패할 내용이지만 선언한 시험(가짜 pnpm)이 통과했다 — 여기서 보는 것은 변경 전 코드의 결과뿐이다
    expect(result?.files).toEqual([
      { path: 'web/src/a.test.ts', service: 'web', verdict: 'fails_before' },
      { path: 'web/src/b.test.ts', service: 'web', verdict: 'passes_before' },
      { path: 'web/src/c.test.ts', service: 'web', verdict: 'unknown', reason: 'no-test-ran' },
      { path: 'web/src/d.test.ts', service: 'web', verdict: 'unknown', reason: 'not-assertion' },
    ]);
    expect(warnings).toEqual([expect.stringContaining('바꾸기 전 코드에서도 통과해 이번 변경을 확인하지 않습니다: web/src/b.test.ts')]);
    expect(baselineRuns()).toHaveLength(1);
  });

  it('변경 전 복사본은 작업 폴더를 바꾸지 않고, 끝나면 지워진다', async () => {
    await run({ 'web/src/a.test.ts': 'write src/value.txt broken\nwrite src/side.txt made\neq src/value.txt broken\n' });
    expect(await readFile(path.join(root, 'web/src/value.txt'), 'utf8')).toBe('new');
    expect((await readdir(path.join(root, 'web/src'))).sort()).toEqual(['a.test.ts', 'value.txt']);
    expect(await readdir(path.join(root, 'web'))).toEqual(['package.json', 'src']);
    expect((await readdir(scratch)).filter((name) => name.startsWith('b-studio-baseline.'))).toEqual([]);
  });

  it('데이터 저장소에 기대는 서비스의 시험은 DB를 바꿀 수 있어 돌리지 않는다', async () => {
    for (const loaded of [
      project({ dependsOn: { web: ['db'] }, databases: [['db', { dependents: ['web'] }]] }),
      project({ dependsOn: { web: ['cache'] } }),
      project({ databases: [['db', { dependents: ['web'] }]] }),
    ]) {
      execs = [];
      const { result, outcome } = await run({ 'web/src/a.test.ts': 'eq src/value.txt new\n' }, { project: loaded });
      expect(outcome.kind).toBe('pass');
      expect(result?.files).toEqual([{ path: 'web/src/a.test.ts', service: 'web', verdict: 'unknown', reason: 'stateful-dependency' }]);
      expect(baselineRuns()).toEqual([]);
    }
  });

  it('시험 파일이 바뀌지 않았거나, 변경 전 기준이 없거나, 시험 명령이 선언되지 않았으면 돌리지 않고 결과도 남기지 않는다', async () => {
    const cases = [
      await run({}),
      await run({ 'web/src/a.test.ts': 'eq src/value.txt new\n' }, { baseline: null }),
      await run({ 'web/src/a.test.ts': 'eq src/value.txt new\n' }, { baseline: { load: async () => ({ kind: 'unknown', reason: 'no-baseline' }) } }),
      await run({ 'web/src/a.test.ts': 'eq src/value.txt new\n' }, { project: project({ tests: [] }) }),
    ];
    expect(cases.map((entry) => entry.result)).toEqual([undefined, undefined, undefined, undefined]);
    expect(baselineRuns()).toEqual([]);
  });

  it('시험만 더하고 코드를 바꾸지 않았으면 돌리지 않는다', async () => {
    const { result } = await run({ 'web/src/a.test.ts': 'eq src/value.txt old\n' }, { code: false });
    expect(result).toBeUndefined();
    expect(baselineRuns()).toEqual([]);
  });

  it('복사본의 옛 보고서를 지울 때 링크 너머를 지우지 않는다', async () => {
    const outside = path.join(root, 'kept');
    await mkdir(path.join(outside, 'test-results'), { recursive: true });
    await writeFile(path.join(outside, 'test-results/report.xml'), '남아야 함');
    await symlink(outside, path.join(root, 'web/build'));
    const { result } = await run({ 'web/src/a.test.ts': 'eq src/value.txt new\n' });
    expect(result?.files[0]).toMatchObject({ verdict: 'unknown' });
    expect(await readFile(path.join(outside, 'test-results/report.xml'), 'utf8')).toBe('남아야 함');
  });

  it('선언한 명령이 시험 실행기가 아니면(lint 등) 돌리지 않고 판단 못 함이다', async () => {
    await writeFile(path.join(bin, 'pnpm'), '#!/bin/sh\nexit 0\n');
    const { result } = await run({ 'web/src/a.test.ts': 'eq src/value.txt new\n' }, { project: project({ tests: [{ name: 'lint', service: 'web', command: ['pnpm', 'lint'] }] }) });
    expect(result?.files).toEqual([{ path: 'web/src/a.test.ts', service: 'web', verdict: 'unknown', reason: 'unsupported-runner' }]);
    expect(baselineRuns()).toEqual([]);
  });

  it('변경 전 기준을 만들 수 없으면 판단 못 함이다', async () => {
    const { result } = await run({ 'web/src/a.test.ts': 'eq src/value.txt new\n' }, { baseline: { load: async () => ({ kind: 'unknown', reason: 'too-large' }) } });
    expect(result?.files).toEqual([{ path: 'web/src/a.test.ts', service: 'web', verdict: 'unknown', reason: 'too-large' }]);
  });

  it('시간 상한을 넘으면 판단 못 함이고 게이트는 통과 그대로다', async () => {
    const started = Date.now();
    const { outcome, result, warnings } = await run({ 'web/src/a.test.ts': 'sleep\n' }, { timeoutMs: 3_000 });
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(outcome.kind).toBe('pass');
    expect(result?.files).toEqual([{ path: 'web/src/a.test.ts', service: 'web', verdict: 'unknown', reason: 'timeout' }]);
    expect(warnings).toEqual([]);
  }, 30_000);

  it('시험 단계가 실패했거나, 돌지 않았거나(가볍게 확인), 게이트가 돌려보내면 돌리지 않는다', async () => {
    const files = { 'web/src/a.test.ts': 'eq src/value.txt new\n' };
    const light = await run(files, { gate: { verify: 'light' } });
    expect(light.outcome.kind).toBe('pass');
    // 시험은 통과했지만 리뷰가 실패한다(지운 시험 파일)
    const rejected = await run(files, { gate: { testChanges: async () => [{ status: 'D', path: 'web/src/old.test.ts' }] } });
    expect(rejected.outcome.kind).toBe('retry');
    await writeFile(path.join(bin, 'pnpm'), '#!/bin/sh\nexit 1\n');
    const failed = await run(files);
    expect(failed.outcome.kind).toBe('retry');
    expect([light.result, rejected.result, failed.result]).toEqual([undefined, undefined, undefined]);
    expect(baselineRuns()).toEqual([]);
  });
});
