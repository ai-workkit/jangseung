import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import type { Sandbox } from '@jangseung/sandbox';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * 실제 게이트를 지난 체크포인트의 근거가 그 체크포인트에 묶여 나오는지(#1983).
 * 작업 복사본·체크포인트·게이트·기록은 실제 sessions.ts 코드가 돈다(가짜는 샌드박스와 `./session-terminal`뿐이다). 시험은 임시 폴더만 쓴다.
 */
const fake = vi.hoisted(() => ({ root: '' }));
const SECRET = 'not-a-real-secret-value-1983';

vi.mock('@jangseung/sandbox', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@jangseung/sandbox')>();
  const sandbox = {
    id: 'studio-checkpoint-evidence-fake',
    name: 'fake',
    async start() {
      return [];
    },
    async restart(service: string) {
      return { service, containerPort: 8080, url: 'http://127.0.0.1:1' };
    },
    async sync() {
      return { elapsedMs: 0, checks: 1 };
    },
    async endpoint(service: string) {
      return { service, containerPort: 8080, url: 'http://127.0.0.1:1' };
    },
    async state() {
      return 'running';
    },
    async stats() {
      return [];
    },
    async *logs() {},
    async exec() {
      return { exitCode: 0, stdout: '', stderr: '' };
    },
    async execToFile() {
      return { exitCode: 0, stdout: '', stderr: '' };
    },
    async execFromFile() {
      return { exitCode: 0, stdout: '', stderr: '' };
    },
    redact: (text: string) => text.replaceAll(SECRET, '[가림]'),
    findSecrets: () => [],
    async callExternal() {
      return { decision: 'deny' as const, status: 404, body: '', masked: 0 };
    },
    async destroy() {},
  } as unknown as Sandbox;
  return { ...actual, providerFromEnv: () => ({ name: 'fake', isolation: undefined, create: async () => sandbox }) };
});

vi.mock('./projects', () => ({ findProject: async () => (await import('@jangseung/spec')).loadProject(fake.root) }));
vi.mock('./session-terminal', async () => (await import('./test-support/session-terminal-stub')).sessionTerminalStub('host'));

import { checkpointEvidence, createSession, getSnapshot, stopSession } from './sessions';
import { completeTerminalRun } from './test-support/terminal-run';

const saved = { mode: process.env.JANGSEUNG_MODE, auth: process.env.JANGSEUNG_AUTH, sessions: process.env.JANGSEUNG_SESSIONS_DIR };

beforeEach(async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'jangseung-checkpoint-evidence-'));
  const project = path.join(root, 'project');
  await mkdir(path.join(project, 'api/src'), { recursive: true });
  await writeFile(
    path.join(project, 'studio.yaml'),
    `version: 1
name: evidence
services:
  api: { source: managed, template: spring-boot, path: api, port: 8080, preview: openapi }
workflow:
  required: [plan, implement, run, contract_check, test, checkpoint]
  tests:
    - { name: unit, service: api, command: [sh, -c, "echo ${SECRET} ${homedir()}/.m2 \\u001b[31m"] }
review:
  auto: false
`,
  );
  await writeFile(path.join(project, 'compose.yaml'), 'services:\n  api: { build: ./api }\n');
  await writeFile(path.join(project, 'api/src/Order.java'), 'class Order {}\n');
  fake.root = project;
  process.env.JANGSEUNG_MODE = 'api';
  process.env.JANGSEUNG_AUTH = 'none';
  process.env.JANGSEUNG_SESSIONS_DIR = path.join(root, 'sessions');
  Object.assign(process.env, {
    GIT_AUTHOR_NAME: 'verify',
    GIT_AUTHOR_EMAIL: 'verify@example.com',
    GIT_COMMITTER_NAME: 'verify',
    GIT_COMMITTER_EMAIL: 'verify@example.com',
    JANGSEUNG_GIT_AUTHOR_NAME: 'verify',
    JANGSEUNG_GIT_AUTHOR_EMAIL: 'verify@example.com',
  });
});

afterAll(() => {
  for (const [key, value] of [
    ['JANGSEUNG_MODE', saved.mode],
    ['JANGSEUNG_AUTH', saved.auth],
    ['JANGSEUNG_SESSIONS_DIR', saved.sessions],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

async function open(): Promise<string> {
  const id = (await createSession('evidence', 'kim', 'copy')).id;
  const started = Date.now();
  while (getSnapshot(id)?.status !== 'ready') {
    if (Date.now() - started > 10_000) throw new Error(`세션이 준비되지 않았습니다 (${getSnapshot(id)?.status})`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return id;
}

describe('체크포인트의 근거 (실제 게이트, #1983)', () => {
  it('통과한 테스트의 명령과 걸린 시간이 그 체크포인트의 근거로 나오고, 비밀 값·홈 경로·제어 문자는 나가지 않는다', async () => {
    const id = await open();
    const start = getSnapshot(id)!.checkpoints[0]!.sha;
    await completeTerminalRun(id, '주문에 메모 필드 추가', { 'api/src/Order.java': 'class Order { String memo; }\n' });
    const sha = getSnapshot(id)!.checkpoints[0]!.sha;

    const view = await checkpointEvidence(id, sha);
    expect(view).toMatchObject({ sha, record: 'gate' });
    const results = Object.fromEntries(view.stages.map((stage) => [stage.stage, stage.result]));
    expect(results).toMatchObject({ run: 'passed', contract_check: 'passed', test: 'passed', browser_check: 'not_run', load_check: 'not_run' });
    const [check] = view.stages.find((stage) => stage.stage === 'test')!.checks;
    expect(check!.name).toContain('unit');
    expect(check!.evidence.join('\n')).toContain('api에서 `sh -c echo [가림] ~/.m2');
    expect(check!.evidence.join('\n')).toContain('걸린 시간');
    const text = JSON.stringify(view);
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain(homedir());
    expect(text).not.toContain('\\u001b');

    // 세션 시작 체크포인트는 게이트를 지나지 않았다
    const first = await checkpointEvidence(id, start);
    expect(first.sha).toBe(start);
    expect(first.stages.every((stage) => stage.result === 'no_record')).toBe(true);
    await expect(checkpointEvidence(id, 'f'.repeat(40))).rejects.toThrow('체크포인트를 찾을 수 없습니다');

    // 멈춘 세션에서도 같은 근거를 읽는다
    await stopSession(id);
    expect((await checkpointEvidence(id, sha)).record).toBe('gate');
    await rm(path.dirname(fake.root), { recursive: true, force: true });
  }, 60_000);
});
