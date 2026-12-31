import { existsSync } from 'node:fs';
import path from 'node:path';
import type { Sandbox } from '@jangseung/sandbox';
import type { LoadedProject, ManagedServiceSpec } from '@jangseung/spec';
import { servicesForFiles } from './services';
import { BASELINE_READY_MARK, baselineInput, locateTree, type BaselineReason, type BaselineSource } from './test-baseline';
import { isTestFilePath } from './test-discovery';
import { parseJestLikeJson, parseJUnitXml, type ParsedTestCase } from './test-results';
import { detectRunner, splitCollectedReports, type Runner } from './test-run';
import { readProjectFileSync } from './workspace';

/**
 * 시험 단계가 통과한 뒤, 이번에 더하거나 바꾼 시험 파일이 변경 전 코드에서도 통과하는지 한 번 본다(ADR-372).
 *
 * **게이트 판정을 바꾸지 않는다.** 결과는 알림과 구조화된 이벤트로만 남는다(리팩터링이면 변경 전에도 통과하는 것이 정상이다).
 * 변경 전 코드는 `test-baseline.ts`의 컨테이너 안 복사본 스크립트를 그대로 써서 만든다. 되돌리는 목록에서 시험 파일만 뺀다.
 * `fails_before`는 그 파일의 시험이 **단언 실패**로 끝난 것을 보고서에서 읽었을 때만이다. 컴파일·import 실패, 시간 초과, 환경 문제는 모두 `unknown`이다.
 */

export type NewTestReason =
  | BaselineReason
  | 'stateful-dependency'
  | 'unsupported-runner'
  | 'no-test-ran'
  | 'not-assertion';

export type NewTestFile = { path: string; service: string } & ({ verdict: 'fails_before' | 'passes_before' } | { verdict: 'unknown'; reason: NewTestReason });

export interface NewTestBaselineResult {
  files: NewTestFile[];
  /** 게이트에 더해진 시간 */
  durationMs: number;
}

/** 이 확인이 게이트에 더할 수 있는 시간의 상한. 서비스가 여럿이어도 합쳐서 이만큼이다(복사 시간 포함) */
export const NEW_TEST_TIMEOUT_MS = 2 * 60_000;
/** 서비스 폴더의 `package.json`을 읽는 크기 상한 */
const MAX_PACKAGE_JSON_BYTES = 1_000_000;
const REPORT_BOUNDARY = '@@@b-studio-test-report@@@';

/**
 * 복사본 안에서 시험을 돌리고 보고서를 표준 출력으로 낸다. 인자: 복사 시간까지 합친 초 상한, 실행기, 서비스 폴더, 시험 명령.
 * 보고서는 복사본 안에만 둔다(`/tmp`의 고정 경로에 쓰면 게이트 뒤의 보고서 수거가 변경 전 결과를 체크포인트의 근거로 가져간다).
 * 복사해 온 옛 보고서는 먼저 지우되, 그 폴더가 링크면 링크 너머(작업 폴더일 수 있다)를 지우지 않고 멈춘다.
 *
 * 시험이 띄운 프로세스는 시험이 어떻게 끝났든 모두 끝낸다(`sweep`). busybox `timeout`은 직접 띄운 하나만, coreutils는 새 세션으로 옮기지 않은 것만 끊어
 * 나머지가 서비스 컨테이너에 남는다. 우리가 띄운 것인지는 물려받은 환경 변수로 가린다. 값이 `mktemp` 폴더의 경로라 다른 프로세스와 겹치지 않는다.
 * `TERM`은 무시할 수 있어 처음부터 `KILL`을 보낸다. 상한에 닿아 끊긴 것(137)은 메모리가 모자라 끊긴 것과 걸린 시간으로 가려 124로 낸다.
 */
const RUN_SCRIPT = [
  'set -u',
  'limit=$1; kind=$2',
  'cd "./$3" || exit 70',
  'shift 3',
  'export PYTHONPATH="$PWD:$PWD/src${PYTHONPATH:+:$PYTHONPATH}"',
  'R="$PWD/.b-studio-new-test-report"',
  'rm -rf "$R" || exit 70',
  'for d in build target; do',
  '  if [ -L "$d" ] || [ -L "$d/test-results" ] || [ -L "$d/surefire-reports" ]; then exit 74; fi',
  'done',
  'rm -rf build/test-results target/surefire-reports || exit 70',
  'sweep() {',
  '  [ -r /proc/self/environ ] || return 0',
  '  for round in 1 2 3 4 5; do',
  '    found=',
  '    for p in /proc/[0-9]*; do',
  `      { tr '\\0' '\\n' < "$p/environ" | grep -qxF "JANGSEUNG_NEW_TEST_RUN=$R"; } 2>/dev/null || continue`,
  '      found=1',
  '      kill -KILL "${p#/proc/}" 2>/dev/null',
  '    done',
  '    [ -n "$found" ] || return 0',
  '  done',
  '}',
  'case $kind in',
  '  vitest|jest) set -- "$@" "--outputFile=$R" ;;',
  '  pytest) set -- "$@" "--junitxml=$R" ;;',
  'esac',
  // 큰 `node_modules`는 복사만 1분이 넘는다. 남은 시간이 없으면 시작하지 않는다(부른 쪽이 이미 떠나 아무도 읽지 않는다)
  'started=$(date +%s)',
  'limit=$((limit - (started - JANGSEUNG_NEW_TEST_STARTED)))',
  '[ "$limit" -gt 0 ] || exit 124',
  'if command -v timeout >/dev/null 2>&1; then JANGSEUNG_NEW_TEST_RUN="$R" timeout -s KILL "$limit" "$@" >/dev/null 2>&1; else JANGSEUNG_NEW_TEST_RUN="$R" "$@" >/dev/null 2>&1; fi',
  'rc=$?',
  'if [ "$rc" = 137 ] && [ "$(($(date +%s) - started))" -ge "$limit" ]; then rc=124; fi',
  'sweep',
  'case $kind in',
  '  gradle) set -- build/test-results/test/*.xml ;;',
  '  maven) set -- target/surefire-reports/*.xml ;;',
  '  *) set -- "$R" ;;',
  'esac',
  `for f in "$@"; do [ -f "$f" ] && { echo '${REPORT_BOUNDARY}'"$f"; cat "$f"; echo; }; done`,
  'exit "$rc"',
].join('\n');

/** 변경 전 나무를 만드는 스크립트에 시작 시각을 남긴다. 호스트의 시계는 컨테이너의 것과 어긋날 수 있어 컨테이너 안에서 읽는다 */
const withStart = (script: string): string => script.replace('set -u\n', () => 'set -u\nexport JANGSEUNG_NEW_TEST_STARTED=$(date +%s)\n');

/** 선언한 명령이 그 실행기의 시험을 돌리는 것으로 보이는지. `pnpm lint` 같은 명령이면 시험 단계가 이 파일을 돌렸다고 볼 수 없다 */
function runsTests(command: readonly string[], runner: Runner): boolean {
  const line = command.join(' ');
  if (runner === 'gradle') return /\bgradlew?\b/.test(line) && /\btest\b/.test(line);
  if (runner === 'maven') return /\bmvnw?\b/.test(line) && /\b(test|verify)\b/.test(line);
  if (runner === 'pytest') return /\bpytest\b/.test(line);
  return /\b(vitest|jest)\b/.test(line) || /\b(npm|pnpm|yarn)( run)? test(:[\w-]+)?(\s|$)/.test(line);
}

/** `src/test/java/com/x/FooTest.java` → `com.x.FooTest` */
function jvmClassName(file: string): string | undefined {
  return /(?:^|\/)src\/[^/]*[Tt]est[^/]*\/(?:java|kotlin)\/(.+)\.(?:java|kt)$/.exec(file)?.[1]?.replaceAll('/', '.');
}

/** 실행기와 시험 파일(서비스 폴더 기준)로 명령을 만든다. 만들 수 없으면 undefined */
function commandFor(runner: Runner, files: readonly string[], wrapper: boolean): string[] | undefined {
  const args = files.map((file) => (file.startsWith('-') ? `./${file}` : file));
  if (runner === 'vitest') return ['npx', 'vitest', 'run', '--reporter=json', ...args];
  if (runner === 'jest') return ['npx', 'jest', '--json', '--runTestsByPath', ...args];
  // 읽지 못한 파일(새로 만든 함수를 import함)이 하나라도 있으면 pytest는 나머지도 돌리지 않는다
  if (runner === 'pytest') return ['pytest', '--continue-on-collection-errors', ...args];
  const classes = files.map(jvmClassName);
  if (classes.some((name) => name === undefined)) return undefined;
  // `clean`: 복사본에 남은 이번 변경의 클래스 파일로 시험이 통과하지 않게 처음부터 다시 만든다
  if (runner === 'gradle') return [wrapper ? './gradlew' : 'gradle', 'clean', 'test', '--no-daemon', '--console=plain', '--continue', ...classes.flatMap((name) => ['--tests', name!])];
  return [wrapper ? './mvnw' : 'mvn', '-q', 'clean', 'test', `-Dtest=${classes.join(',')}`, '-Dsurefire.failIfNoSpecifiedTests=false'];
}

/** 보고서의 시험 케이스가 이 파일의 것인지 */
function belongsTo(testCase: ParsedTestCase, runner: Runner, file: string): boolean {
  const owner = testCase.classOrFile;
  if (runner === 'vitest' || runner === 'jest') return owner === file || owner.endsWith(`/${file}`);
  if (runner === 'pytest') {
    const module = file.replace(/\.py$/, '').replaceAll('/', '.');
    return owner === module || owner.startsWith(`${module}.`);
  }
  const name = jvmClassName(file);
  return owner === name || owner.startsWith(`${name}$`);
}

/** 단언 실패로 확실히 읽히는 모양만. 그 밖의 오류(import·컴파일·타입 오류 등)는 이번 변경을 확인했다고 말하지 않는다 */
const ASSERTION = /^(?:[\w$.]*(?:AssertionError|AssertionFailedError|ComparisonFailure)\b|(?:Error: )?expect\(|Error: Snapshot |assert(?:\.\w+)?[\s(]|Failed: DID NOT |org\.mockito\.exceptions\.verification\.)/;
/** 단언처럼 적히지만 견주지도 못한 것: 변경 전에 없던 함수를 `expect(없음).toThrow()`에 넘기는 식이다. 앞은 Jest, 뒤 셋은 Vitest */
const MISUSED_MATCHER = /^Matcher error: |^AssertionError: (?:expected (?:undefined|null) to be a function|Target cannot be null or undefined|the given combination of arguments \()/m;

export function isAssertionFailure(testCase: ParsedTestCase): boolean {
  const { failureMessage = '', stack = [] } = testCase.result;
  if (MISUSED_MATCHER.test([failureMessage, ...stack].join('\n'))) return false;
  // Surefire는 스택을 CDATA로 싸고, 예외 이름은 그 첫 줄에만 있다
  return [failureMessage, (stack[0] ?? '').replace('<![CDATA[', '')].some((text) => ASSERTION.test(text.trim()));
}

export function judgeFile(cases: readonly ParsedTestCase[]): { verdict: 'fails_before' | 'passes_before' } | { verdict: 'unknown'; reason: NewTestReason } {
  const failed = cases.filter((entry) => entry.result.status === 'fail');
  if (failed.some(isAssertionFailure)) return { verdict: 'fails_before' };
  if (failed.length > 0) return { verdict: 'unknown', reason: 'not-assertion' };
  return cases.some((entry) => entry.result.status === 'pass') ? { verdict: 'passes_before' } : { verdict: 'unknown', reason: 'no-test-ran' };
}

/** 서비스가 (compose의 depends_on을 따라) 데이터베이스나 플랫폼이 관리하지 않는 부가 서비스에 기대는지. 그러면 시험을 한 번 더 돌리는 것이 데이터를 바꿀 수 있다 */
function dependsOnState(project: LoadedProject, service: string): boolean {
  const managed = new Set(project.managed.map(([name]) => name));
  if ((project.databases ?? []).some(([, database]) => database.dependents.includes(service))) return true;
  const seen = new Set<string>();
  const queue = [...(project.dependsOn?.[service] ?? [])];
  while (queue.length > 0) {
    const name = queue.pop()!;
    if (seen.has(name)) continue;
    seen.add(name);
    if (!managed.has(name)) return true;
    queue.push(...(project.dependsOn?.[name] ?? []));
  }
  return false;
}

function runnerOf(root: string, service: ManagedServiceSpec): Runner | undefined {
  let packageJson: Parameters<typeof detectRunner>[0]['packageJson'];
  try {
    const read = readProjectFileSync(root, path.posix.join(service.path, 'package.json'), MAX_PACKAGE_JSON_BYTES);
    if (read.kind === 'text') packageJson = JSON.parse(read.content) as typeof packageJson;
  } catch {
    packageJson = undefined;
  }
  return detectRunner({ template: service.template, hasPomXml: existsSync(path.join(root, service.path, 'pom.xml')), packageJson });
}

export interface NewTestInput {
  project: LoadedProject;
  sandbox: Pick<Sandbox, 'exec'>;
  /** 이번에 바뀐 파일(프로젝트 루트 기준) */
  changedFiles: readonly string[];
  baseline: BaselineSource;
  signal?: AbortSignal | undefined;
  timeoutMs?: number | undefined;
}

/**
 * 돌릴 것이 없으면(시험 파일이 바뀌지 않음, 시험 말고 바뀐 것이 없음, 변경 전 기준이 없음, 그 서비스에 선언한 시험 명령이 없음) undefined.
 * 취소는 던진다. 그 밖의 실패는 파일별 `unknown`이 된다.
 */
export async function checkNewTests(input: NewTestInput): Promise<NewTestBaselineResult | undefined> {
  const { project, sandbox, signal } = input;
  const tests = project.spec.workflow?.tests ?? [];
  const changedTests = input.changedFiles.filter((file) => isTestFilePath(file) && existsSync(path.join(project.root, file)));
  if (tests.length === 0 || changedTests.length === 0) return undefined;

  const targets = project.managed.flatMap(([name, spec]) => {
    const declared = tests.filter((test) => test.service === name);
    const files = changedTests.filter((file) => servicesForFiles(project, [file]).services.includes(name));
    return declared.length > 0 && files.length > 0 ? [{ name, spec, declared, files }] : [];
  });
  if (targets.length === 0) return undefined;

  const started = Date.now();
  const timeoutMs = input.timeoutMs ?? NEW_TEST_TIMEOUT_MS;
  const deadline = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const snapshot = await input.baseline.load();
  if (snapshot.kind !== 'ok' && snapshot.reason === 'no-baseline') return undefined;
  // 시험 파일(지운 것 포함)은 지금 모습 그대로 두고 나머지만 변경 전으로 되돌린다
  const reverted = snapshot.kind === 'ok' ? snapshot.files.filter((file) => !isTestFilePath(file.path)) : [];
  // 시험만 더한 변경은 확인할 코드 변경이 없다
  if (snapshot.kind === 'ok' && reverted.every((file) => file.path.endsWith('.md'))) return undefined;

  const results: NewTestFile[] = [];
  for (const target of targets) {
    const all = (reason: NewTestReason, files: readonly string[] = target.files): void => {
      results.push(...files.map((file): NewTestFile => ({ path: file, service: target.name, verdict: 'unknown', reason })));
    };
    if (snapshot.kind !== 'ok') {
      all(snapshot.reason);
      continue;
    }
    if (dependsOnState(project, target.name)) {
      all('stateful-dependency');
      continue;
    }
    const runner = runnerOf(project.root, target.spec);
    if (!runner || !target.declared.some((test) => runsTests(test.command, runner))) {
      all('unsupported-runner');
      continue;
    }
    const prefix = target.spec.path === '.' ? '' : `${target.spec.path.replace(/\/+$/, '')}/`;
    const inside = target.files.filter((file) => file.startsWith(prefix));
    all('outside-service', target.files.filter((file) => !file.startsWith(prefix)));
    if (inside.length === 0) continue;
    const local = inside.map((file) => file.slice(prefix.length));
    const wrapper = existsSync(path.join(project.root, target.spec.path, runner === 'maven' ? 'mvnw' : 'gradlew'));
    const command = commandFor(runner, local, wrapper);
    if (!command) {
      all('unsupported-runner', inside);
      continue;
    }
    try {
      const tree = await locateTree(sandbox, project, target.name, reverted, combined);
      if (tree.kind !== 'ok') {
        all(tree.reason, inside);
        continue;
      }
      const limit = Math.max(1, Math.floor(((timeoutMs - (Date.now() - started)) * 0.9) / 1000));
      const output = await sandbox.exec(target.name, ['sh', '-c', withStart(tree.script), 'sh', 'sh', '-c', RUN_SCRIPT, 'sh', String(limit), runner, tree.serviceDir, ...command], {
        signal: combined,
        input: baselineInput(tree.files),
      });
      if (!output.stdout.startsWith(`${BASELINE_READY_MARK}\n`)) {
        all('setup-failed', inside);
        continue;
      }
      const cases = casesOf(runner, output.stdout.slice(BASELINE_READY_MARK.length + 1));
      const timedOut = output.exitCode === 124;
      inside.forEach((file, index) => {
        const judged = judgeFile(cases.filter((entry) => belongsTo(entry, runner, local[index]!)));
        results.push({ path: file, service: target.name, ...(timedOut && judged.verdict === 'unknown' ? { verdict: 'unknown', reason: 'timeout' } : judged) });
      });
    } catch {
      signal?.throwIfAborted();
      all(deadline.aborted ? 'timeout' : 'platform', inside);
    }
  }
  results.sort((a, b) => a.path.localeCompare(b.path));
  return { files: results, durationMs: Date.now() - started };
}

function casesOf(runner: Runner, output: string): ParsedTestCase[] {
  const reports = splitCollectedReports(output).map((part) => part.content);
  try {
    return reports.flatMap((report) => (runner === 'vitest' || runner === 'jest' ? parseJestLikeJson(report) : parseJUnitXml(report)).cases);
  } catch {
    return [];
  }
}

/** 변경 전에도 통과한 시험이 있으면 사람에게 보일 한 줄. 없으면 undefined */
export function newTestNotice(result: NewTestBaselineResult): string | undefined {
  const passing = result.files.filter((file) => file.verdict === 'passes_before').map((file) => file.path);
  if (passing.length === 0) return undefined;
  const shown = passing.slice(0, 5).join(', ').replace(/[\p{Cc}\p{Cf}]/gu, '?');
  return `이 시험은 바꾸기 전 코드에서도 통과해 이번 변경을 확인하지 않습니다: ${shown}${passing.length > 5 ? ` 외 ${passing.length - 5}개` : ''} (리팩터링이면 정상입니다)`;
}
