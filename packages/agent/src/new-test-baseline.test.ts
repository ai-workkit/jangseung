import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ExecResult } from '@jangseung/sandbox';
import type { LoadedProject } from '@jangseung/spec';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkNewTests, judgeFile } from './new-test-baseline';
import { BASELINE_READY_MARK, LOCATE_SCRIPT, type BaselineFile } from './test-baseline';
import type { ParsedTestCase } from './test-results';

/** 명령 조립·보고서 판정만 본다. 컨테이너 안 스크립트를 실제로 돌리는 시험은 `gate-new-test-baseline.test.ts`다 */

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'new-test-unit-'));
});
afterEach(() => rm(root, { recursive: true, force: true }));

const file = (name: string): BaselineFile => ({ path: name, content: Buffer.from('old'), executable: false });

async function check(options: { pwd: string; template: string; test: string; command: string[]; reverted: string[]; report: string; exitCode?: number }) {
  await mkdir(path.dirname(path.join(root, options.test)), { recursive: true });
  await writeFile(path.join(root, options.test), 'x');
  for (const name of options.reverted) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await writeFile(path.join(root, name), 'new');
  }
  const calls: Array<{ command: string[]; input?: string }> = [];
  const sandbox = {
    exec: async (_service: string, command: string[], exec?: { input?: string }): Promise<ExecResult> => {
      // 작업 폴더에서 바뀐 파일이 서비스 기준 경로로만 보인다
      if (command[2] === LOCATE_SCRIPT) return { exitCode: 0, stdout: `${options.pwd}\nny\n`, stderr: '' };
      calls.push({ command, ...(exec?.input !== undefined ? { input: exec.input } : {}) });
      return { exitCode: options.exitCode ?? 0, stdout: `${BASELINE_READY_MARK}\n${options.report}`, stderr: '' };
    },
  };
  const project = {
    root,
    spec: { workflow: { tests: [{ name: 't', service: 'api', command: options.command }] } },
    managed: [
      ['api', { path: 'api', template: options.template }],
      ['web', { path: 'web', template: 'nextjs' }],
    ],
    dependsOn: {},
    databases: [],
  } as unknown as LoadedProject;
  const result = await checkNewTests({ project, sandbox, changedFiles: [options.test], baseline: { load: async () => ({ kind: 'ok', files: options.reverted.map(file) }) } });
  return { files: result?.files, calls };
}

const JUNIT = (body: string) => `@@@b-studio-test-report@@@build/test-results/test/r.xml\n<testsuite><testcase classname="com.x.OrderTest" name="m">${body}</testcase></testsuite>\n`;
const gradle = { template: 'spring-boot', test: 'api/src/test/java/com/x/OrderTest.java', command: ['./gradlew', 'test'] };

describe('새 시험의 변경 전 실행: 명령과 판정', () => {
  it('프로젝트 루트를 /workspace에 붙인 컨테이너는 거기서 복사하고 서비스 폴더에서 돈다', async () => {
    const { files, calls } = await check({ ...gradle, pwd: '/workspace/api', reverted: ['api/src/main/java/com/x/Order.java', 'shared/rule.txt'], report: JUNIT('<failure message="expected: &lt;1&gt; but was: &lt;2&gt;">org.opentest4j.AssertionFailedError: expected</failure>') });
    expect(files).toEqual([{ path: gradle.test, service: 'api', verdict: 'fails_before' }]);
    const [call] = calls;
    expect(call!.command[2]!.startsWith('cd /workspace || exit 70\n')).toBe(true);
    expect(call!.command).toContain('api');
    expect(call!.command.slice(-7)).toEqual(['gradle', 'clean', 'test', '--no-daemon', '--console=plain', '--continue', '--tests', 'com.x.OrderTest'].slice(-7));
    expect(call!.input).toContain(Buffer.from('api/src/main/java/com/x/Order.java').toString('base64'));
    expect(call!.input).toContain(Buffer.from('shared/rule.txt').toString('base64'));
  });

  it('서비스 폴더만 붙인 컨테이너는 서비스 안의 경로로 바꾸고, 다른 서비스와 문서의 변경은 뺀다', async () => {
    const { files, calls } = await check({ ...gradle, pwd: '/app', reverted: ['api/src/main/java/com/x/Order.java', 'web/page.tsx', 'docs/a.md'], report: JUNIT('') });
    expect(files).toEqual([{ path: gradle.test, service: 'api', verdict: 'passes_before' }]);
    expect(calls[0]!.command[2]!.startsWith('set -u\n')).toBe(true);
    expect(calls[0]!.input!.trim().split('\n')).toHaveLength(1);
    expect(calls[0]!.input).toContain(` ${Buffer.from('src/main/java/com/x/Order.java').toString('base64')} `);
  });

  it('서비스 폴더만 붙였는데 서비스 밖의 코드가 바뀌었으면 변경 전 코드를 만들 수 없어 판단 못 함이다', async () => {
    const { files, calls } = await check({ ...gradle, pwd: '/app', reverted: ['api/src/main/java/com/x/Order.java', 'shared/rule.txt'], report: JUNIT('') });
    expect(files).toEqual([{ path: gradle.test, service: 'api', verdict: 'unknown', reason: 'outside-service' }]);
    expect(calls).toEqual([]);
  });

  it('보고서가 없으면(컴파일 실패) 판단 못 함이고, timeout 종료 코드면 시간 초과다', async () => {
    const base = { ...gradle, pwd: '/workspace/api', reverted: ['api/src/main/java/com/x/Order.java'], report: '' };
    expect((await check({ ...base, exitCode: 1 })).files).toEqual([{ path: gradle.test, service: 'api', verdict: 'unknown', reason: 'no-test-ran' }]);
    expect((await check({ ...base, exitCode: 124 })).files).toEqual([{ path: gradle.test, service: 'api', verdict: 'unknown', reason: 'timeout' }]);
  });

  it('단언 실패로 확실히 읽히는 것만 확인하는 시험으로 센다', () => {
    const failed = (failureMessage: string, first?: string): ParsedTestCase => ({ classOrFile: 'f', name: 'n', result: { status: 'fail', failureMessage, ...(first ? { stack: [first] } : {}) } });
    for (const message of ['AssertionError: expected 1 to be 2', 'AssertionError [ERR_ASSERTION]: x', 'Error: expect(received).toBe(expected)', 'assert 1 == 2', 'org.opentest4j.AssertionFailedError: x', 'java.lang.AssertionError', 'Failed: DID NOT RAISE <class>']) {
      expect(judgeFile([failed(message)]), message).toEqual({ verdict: 'fails_before' });
    }
    expect(judgeFile([failed('expected: <1> but was: <2>', 'org.opentest4j.AssertionFailedError: expected')])).toEqual({ verdict: 'fails_before' });
    for (const message of ['TypeError: x is not a function', "ModuleNotFoundError: No module named 'app.x'", 'Error: Test timed out in 5000ms.', 'java.lang.NoClassDefFoundError: com/x/A', 'collection failure']) {
      expect(judgeFile([failed(message)]), message).toEqual({ verdict: 'unknown', reason: 'not-assertion' });
    }
    expect(judgeFile([{ classOrFile: 'f', name: 'n', result: { status: 'skip' } }])).toEqual({ verdict: 'unknown', reason: 'no-test-ran' });
  });
});
