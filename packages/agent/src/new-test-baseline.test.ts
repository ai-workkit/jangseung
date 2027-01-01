import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ExecResult } from '@jangseung/sandbox';
import type { LoadedProject } from '@jangseung/spec';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkNewTests, judgeFile } from './new-test-baseline';
import { BASELINE_READY_MARK, LOCATE_SCRIPT, type BaselineFile } from './test-baseline';
import type { ParsedTestCase } from './test-results';

/** 명령 조립·보고서 판정만 본다. 컨테이너 안 스크립트를 실제로 돌리는 시험은 `gate-new-test-baseline.test.ts`(로컬 `sh`)와 `new-test-baseline-container.test.ts`(busybox)다 */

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

  // 아래 보고서는 Jest 30.5.2, pytest 9.2.0, Gradle 9.8.1(JUnit 5.13.4), Maven 3.10.0(Surefire 3.5.4)을 실제로 돌려 얻은 것을 줄인 것이다
  const report = (body: string) => `@@@b-studio-test-report@@@r\n${body}\n`;
  const jest = (failureMessage: string) => report(JSON.stringify({ testResults: [{ name: '/tmp/b-studio-baseline.x/order.test.js', status: 'failed', message: '', assertionResults: [{ title: 't', status: 'failed', failureMessages: [failureMessage] }] }] }));
  const junit = (classname: string, body: string) => report(`<?xml version="1.0" encoding="UTF-8"?>\n<testsuite name="s">\n  <testcase name="doubles" classname="${classname}" time="0.021">\n${body}\n  </testcase>\n</testsuite>`);
  const runners = {
    jest: { template: 'node', test: 'api/order.test.js', command: ['npx', 'jest'], code: 'api/order.js' },
    pytest: { template: 'fastapi', test: 'api/tests/test_order.py', command: ['pytest'], code: 'api/order.py' },
    gradle: { ...gradle, code: 'api/src/main/java/com/x/Order.java' },
    maven: { ...gradle, command: ['mvn', 'test'], code: 'api/src/main/java/com/x/Order.java' },
  };
  const real = async (runner: keyof typeof runners, text: string) => {
    const { code, ...rest } = runners[runner];
    await mkdir(path.join(root, 'api'), { recursive: true });
    if (runner === 'jest') await writeFile(path.join(root, 'api/package.json'), JSON.stringify({ devDependencies: { jest: '30' } }));
    if (runner === 'maven') await writeFile(path.join(root, 'api/pom.xml'), '<project/>');
    return check({ ...rest, pwd: '/workspace/api', reverted: [code], report: text, exitCode: 1 });
  };

  it.each([
    ['jest', 'expect', jest('Error: expect(received).toBe(expected) // Object.is equality\n\nExpected: 4\nReceived: 2\n    at Object.toBe (/w/order.test.js:1:76)')],
    ['jest', 'node:assert', jest('assert.strictEqual(received, expected)\n\nExpected value to strictly be equal to:\n  4\nReceived:\n  2')],
    ['pytest', 'assert', junit('tests.test_order', '<failure message="assert 2 == 4&#10; +  where 2 = total(2)">def test_double():\n&gt;       assert total(2) == 4\nE       assert 2 == 4</failure>')],
    ['pytest', 'raises', junit('tests.test_order', '<failure message="Failed: DID NOT RAISE ValueError">def test_raises():</failure>')],
    ['gradle', 'assertEquals', junit('com.x.OrderTest', '    <failure message="org.opentest4j.AssertionFailedError: expected: &lt;4&gt; but was: &lt;2&gt;" type="org.opentest4j.AssertionFailedError">org.opentest4j.AssertionFailedError: expected: &lt;4&gt; but was: &lt;2&gt;\n\tat com.x.OrderTest.doubles(OrderTest.java:4)</failure>')],
    ['maven', 'assertEquals(CDATA)', junit('com.x.OrderTest', '    <failure message="expected: &lt;4&gt; but was: &lt;2&gt;" type="org.opentest4j.AssertionFailedError"><![CDATA[org.opentest4j.AssertionFailedError: expected: <4> but was: <2>\n\tat com.x.OrderTest.doubles(OrderTest.java:4)\n]]></failure>')],
  ] as const)('실제 보고서의 단언 실패를 읽는다: %s %s', async (runner, _name, text) => {
    expect((await real(runner, text)).files).toEqual([{ path: runners[runner].test, service: 'api', verdict: 'fails_before' }]);
  });

  it.each([
    ['jest', '없는 함수를 부름', jest('TypeError: o.missing is not a function\n    at Object.missing (/w/order.test.js:1:55)')],
    ['jest', '없는 함수에 toThrow', jest('Error: expect(received).toThrow()\n\nMatcher error: received value must be a function\n\nReceived has value: undefined')],
    ['jest', '없는 함수에 toHaveBeenCalled', jest('Error: expect(received).toHaveBeenCalled()\n\nMatcher error: received value must be a mock or spy function\n\nReceived has value: undefined')],
    ['jest', '시간 초과', jest('Error: thrown: "Exceeded timeout of 200 ms for a test.\nAdd a timeout value to this test to increase the timeout')],
    ['pytest', '픽스처 준비 실패', junit('tests.test_order', '<error message="failed on setup with &quot;assert 2 == 4&quot;">@pytest.fixture</error>')],
    ['gradle', 'NullPointerException', junit('com.x.OrderTest', '    <failure message="java.lang.NullPointerException: x" type="java.lang.NullPointerException">java.lang.NullPointerException: x</failure>')],
    ['maven', 'NullPointerException(CDATA)', junit('com.x.OrderTest', '    <error message="x" type="java.lang.NullPointerException"><![CDATA[java.lang.NullPointerException: x\n]]></error>')],
  ] as const)('실제 보고서의 단언이 아닌 실패는 판단 못 함이다: %s %s', async (runner, _name, text) => {
    expect((await real(runner, text)).files).toEqual([{ path: runners[runner].test, service: 'api', verdict: 'unknown', reason: 'not-assertion' }]);
  });

  it('Vitest가 단언 오류로 적는 matcher 잘못 쓰기도 확인하는 시험으로 세지 않는다', () => {
    // Vitest 5.0.3에서 `expect(undefined)`에 toThrow·toHaveLength·toContain을 부른 결과
    for (const message of [
      'AssertionError: expected undefined to be a function',
      'AssertionError: Target cannot be null or undefined.',
      'AssertionError: the given combination of arguments (undefined and number) is invalid for this assertion.',
    ]) {
      expect(judgeFile([{ classOrFile: 'f', name: 'n', result: { status: 'fail', failureMessage: message } }]), message).toEqual({ verdict: 'unknown', reason: 'not-assertion' });
    }
  });

  it('pytest는 읽지 못한 시험 파일이 섞여도 나머지를 돌린다', async () => {
    const { calls } = await real('pytest', '');
    expect(calls[0]!.command.slice(-3)).toEqual(['pytest', '--continue-on-collection-errors', 'tests/test_order.py']);
  });
});
