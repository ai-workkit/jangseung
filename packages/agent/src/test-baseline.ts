import { lstatSync } from 'node:fs';
import path from 'node:path';
import type { Sandbox } from '@jangseung/sandbox';
import type { LoadedProject } from '@jangseung/spec';
import type { CheckpointStore } from './checkpoints';
import { servicesForFiles } from './services';
import { CONTAINER_PROJECT_ROOT } from './test-run';

/**
 * 선언한 시험이 실패했을 때, 그 실패가 변경 전부터 있던 것인지 가르는 기준(이슈 #1435).
 *
 * **이 파일의 결과는 피드백 글에만 쓴다.** 통과·실패 판정, 재시도 횟수, 게이트 결과는 이 값을 읽지 않는다(판정은 Rust `gate_declared.rs`가 시험 종료 코드로 정한다).
 * 라벨은 셋이다: `before`(변경 전에도 실패), `now`(변경 전에는 통과했다 = 이번 변경으로 실패), `unknown`(모름).
 * 변경 전 나무를 만들지 못했거나, 시험이 실제로 돌았다는 표시를 받지 못했거나, 시간이 넘었으면 **언제나 `unknown`** 이다. `before`로 추정하는 길은 없다.
 *
 * 기준: 마지막 체크포인트. 작업 복사본은 그 체크포인트에 이번 실행의 변경(`pendingChanges`)이 얹힌 것이라, 변경 전 나무는 같은 서비스 컨테이너 **안**에서
 * 작업 폴더를 임시 폴더로 복사한 뒤 바뀐 파일만 체크포인트의 내용으로 되돌려 만든다. 호스트의 작업 복사본은 읽기만 하고(복사는 컨테이너 안에서 한다) 쓰지 않는다 —
 * 사용자의 변경을 되돌리거나 덮어쓸 길이 없다. 같은 컨테이너에서 도니 의존성·도구 체인이 그대로고 서비스를 다시 띄울 필요가 없다.
 */

export type BaselineReason = 'no-baseline' | 'timeout' | 'too-large' | 'untracked-changes' | 'unsupported-file' | 'outside-service' | 'setup-failed' | 'platform' | 'aborted';

export type BaselineLabel = { label: 'before' } | { label: 'now' } | { label: 'unknown'; reason: BaselineReason };

/** 기준 체크포인트와 작업 복사본이 다른 파일 하나. `content`가 null이면 기준에는 없던 파일(이번에 새로 만든 것)이다 */
export interface BaselineFile {
  /** 프로젝트 폴더 기준 경로 */
  path: string;
  content: Buffer | null;
  executable: boolean;
}

export type BaselineSnapshot = { kind: 'ok'; files: readonly BaselineFile[] } | { kind: 'unknown'; reason: BaselineReason };

/** 변경 전 나무를 만드는 데 필요한 것을 모은다. 못 모으면 이유를 담아 `unknown`으로 돌려준다(던지지 않는다) */
export interface BaselineSource {
  load(): Promise<BaselineSnapshot>;
}

/** 컨테이너의 표준 입력으로 보내는 크기 상한(원본 바이트). 넘으면 변경 전 나무를 만들지 않는다 */
export const MAX_BASELINE_BYTES = 256 * 1024;
export const MAX_BASELINE_FILES = 200;

/** 스크립트가 변경 전 나무를 다 만들고 시험을 시작하기 직전에 찍는 표시. 이 표시가 없으면 시험이 돈 것이 아니다 */
export const BASELINE_READY_MARK = '__B_STUDIO_BASELINE_READY__';

/** 이 종료 코드는 셸이 명령을 찾지 못했거나 실행하지 못한 것이다. 변경 전에 그 명령(시험 파일)이 없었을 수 있어 "변경 전에도 실패"로 읽지 않는다 */
const NOT_RUNNABLE_CODES = new Set([126, 127]);
/** 컨테이너 안의 시간 상한에 닿았다. 시험이 스스로 이 코드로 끝나도(명령 안의 `timeout`) 시간 초과로 읽는다 */
const TIMED_OUT_CODE = 124;

/**
 * 컨테이너 안에서 도는 셸 스크립트(`sh -c`의 인자, 시험 명령은 그 뒤 인자 배열로 넘기고 셸 문자열에 잇지 않는다). 표준 입력은 줄마다 `W|D <x|-> <경로 base64> <내용 base64>`다. 맨 앞의 `L <초>`는 복사부터 센 시간 상한이다(없으면 상한이 없다).
 * 작업 폴더(`pwd`)를 `mktemp -d` 폴더로 복사하고(`cp -a`: 링크는 링크 그대로 복사본 안에 둔다), 바뀐 파일만 복사본에서 기준의 내용으로 되돌린 뒤 거기서 시험 명령을 돈다.
 * 복사본 밖을 쓰지 못하게 닫는 자리: 경로가 절대 경로·`..`·빈 값이면 중단, 경로의 상위 폴더 중 링크가 있으면 중단(링크를 따라 원본을 쓰지 않는다),
 * 쓰기 전에 그 이름을 먼저 지워(`rm -f`) 파일 자체가 링크여도 링크 너머를 쓰지 않는다. 정리는 `mktemp`가 만든 폴더 하나를 `rm -rf`한다(안의 링크는 따라가지 않고 링크만 지운다).
 *
 * 시간 상한은 컨테이너 안에 있어야 한다(#2019). 부른 쪽이 끊는 것은 호스트의 docker 클라이언트뿐이고 컨테이너 안의 시험은 계속 돈다. 상한에 닿으면 124다. 호스트의 시계는 컨테이너의 것과 어긋날 수 있어 시작 시각도 여기서 읽는다.
 * 시험이 띄운 프로세스는 시험이 어떻게 끝났든 모두 끝낸다(`sweep`). busybox `timeout`은 직접 띄운 하나만, coreutils는 새 세션으로 옮기지 않은 것만 끊어 나머지가 서비스 컨테이너에 남는다.
 * 우리가 띄운 것인지는 물려받은 환경 변수로 가린다. 값이 `mktemp` 폴더의 경로라 다른 프로세스와 겹치지 않는다. `TERM`은 무시할 수 있어 처음부터 `KILL`을 보낸다.
 * `-s KILL`을 받는 `timeout`이 없는 이미지에서는 상한 없이 돈다. 끊긴 것(137)은 메모리가 모자라 끊긴 것과 걸린 시간으로 가린다.
 */
export const BASELINE_SCRIPT = [
  'set -u',
  'export JANGSEUNG_BASELINE_STARTED=$(date +%s)',
  'W=$(pwd -P) || exit 70',
  'B=$(mktemp -d "${TMPDIR:-/tmp}/b-studio-baseline.XXXXXX") || exit 70',
  '[ -n "$B" ] && [ -d "$B" ] || exit 70',
  'sweep() {',
  '  [ -r /proc/self/environ ] || return 0',
  '  for round in 1 2 3 4 5; do',
  '    found=',
  '    for p in /proc/[0-9]*; do',
  '      { tr \'\\0\' \'\\n\' < "$p/environ" | grep -qxF "JANGSEUNG_BASELINE_RUN=$B"; } 2>/dev/null || continue',
  '      found=1',
  '      kill -KILL "${p#/proc/}" 2>/dev/null',
  '    done',
  '    [ -n "$found" ] || return 0',
  '  done',
  '}',
  'trap \'rm -rf "$B"\' EXIT',
  "trap 'exit 143' HUP INT TERM",
  'case "$B/" in "$W"/*) exit 72;; esac',
  'cp -a "$W/." "$B/" || exit 71',
  'cd "$B" || exit 70',
  'limit=',
  'while IFS=" " read -r op mode p c; do',
  '  [ -n "$op" ] || continue',
  '  if [ "$op" = L ]; then limit=$mode; continue; fi',
  '  rel=$(printf %s "$p" | base64 -d) || exit 73',
  '  case "$rel" in ""|/*|..|../*|*/..|*/../*) exit 73;; esac',
  '  d=$(dirname "./$rel")',
  '  while [ "$d" != "." ] && [ "$d" != "/" ]; do',
  '    [ -L "$d" ] && exit 74',
  '    d=$(dirname "$d")',
  '  done',
  '  f="./$rel"',
  '  [ -d "$f" ] && [ ! -L "$f" ] && exit 75',
  '  rm -f "$f" || exit 75',
  '  if [ "$op" = W ]; then',
  '    mkdir -p "$(dirname "$f")" || exit 75',
  '    printf %s "$c" | base64 -d > "$f" || exit 75',
  '    if [ "$mode" = x ]; then chmod 755 "$f" || exit 75; else chmod 644 "$f" || exit 75; fi',
  '  fi',
  'done',
  'if [ -n "$limit" ]; then',
  '  limit=$((limit - ($(date +%s) - JANGSEUNG_BASELINE_STARTED)))',
  '  [ "$limit" -gt 0 ] || exit 124',
  'fi',
  `printf '%s\\n' ${BASELINE_READY_MARK}`,
  'began=$(date +%s)',
  'if [ -n "$limit" ] && timeout -s KILL 1 true 2>/dev/null; then',
  '  JANGSEUNG_BASELINE_RUN="$B" timeout -s KILL "$limit" "$@"',
  'else',
  '  JANGSEUNG_BASELINE_RUN="$B" "$@"',
  'fi',
  'rc=$?',
  'if [ -n "$limit" ] && [ "$rc" = 137 ] && [ "$(($(date +%s) - began))" -ge "$limit" ]; then rc=124; fi',
  'sweep',
  'exit "$rc"',
].join('\n');

/**
 * 컨테이너의 작업 폴더가 프로젝트의 어디인지 보는 스크립트. 인자는 서비스 폴더의 접두사(`api/`)와 지금 호스트에 있는 바뀐 파일(프로젝트 루트 기준)이다.
 * 첫 줄은 작업 폴더, 둘째 줄은 두 글자다: 그 파일이 모두 루트 기준 경로로 보이는지, 서비스 안의 파일이 모두 서비스 기준 경로로 보이는지(`y`/`n`).
 */
export const LOCATE_SCRIPT = [
  'pwd -P || exit 70',
  'p=$1; shift',
  'r=y; s=y',
  'for f do',
  '  [ -e "./$f" ] || [ -L "./$f" ] || r=n',
  '  case "$f" in "$p"*) [ -e "./${f#"$p"}" ] || [ -L "./${f#"$p"}" ] || s=n;; esac',
  'done',
  'printf "%s%s\\n" "$r" "$s"',
].join('\n');

/** 복사본의 `dir`(첫 인자)에서 시험 명령을 돈다. 그 폴더가 없으면 시험이 돈 것이 아니므로 127이다 */
export const ENTER_SCRIPT = 'cd "./$1" || exit 127\nshift\n"$@"';

export type BaselineTree =
  | {
      kind: 'ok';
      /** 변경 전 나무를 만드는 스크립트(`BASELINE_SCRIPT`이거나, 복사할 자리로 먼저 옮기는 줄을 앞에 붙인 것) */
      script: string;
      /** 되돌릴 파일. 경로는 복사하는 폴더 기준이다 */
      files: readonly BaselineFile[];
      /** 복사본 안에서 원래 작업 폴더의 자리(`.`이면 복사본 맨 위) */
      cwd: string;
      /** 복사본 안에서 서비스 폴더의 자리 */
      serviceDir: string;
    }
  | { kind: 'unknown'; reason: 'outside-service' | 'setup-failed' };

/**
 * 복사할 자리와 되돌릴 목록을 정한다(#1991). 기준의 경로는 프로젝트 루트 기준이고 `BASELINE_SCRIPT`는 컨테이너의 작업 폴더를 복사하므로, 둘을 맞추지 않으면
 * 바뀐 파일은 그대로 두고 엉뚱한 자리에 새 파일을 만들어 **지금 코드로** 시험이 돈다. 컨테이너가 붙은 모양은 셋이다.
 * - 프로젝트 루트를 `/workspace`에 붙이고 서비스 폴더에서 돈다(ADR-088): 루트를 복사하고 서비스 폴더에서 돈다
 * - 서비스 폴더만 붙였다: 서비스 안의 경로로 바꾼다. 서비스 밖(다른 서비스와 문서 제외)의 코드가 바뀌었으면 되돌릴 수 없어 `outside-service`다
 * - 작업 폴더가 프로젝트 루트다: 그대로 쓴다
 * 뒤의 둘은 지금 있는 바뀐 파일이 컨테이너의 그 자리에 보이는지로 가린다. 어느 쪽인지 정하지 못하면 `setup-failed`다(짐작하지 않는다). 컨테이너 실행이 던지면 그대로 던진다.
 */
export async function locateTree(sandbox: Pick<Sandbox, 'exec'>, project: LoadedProject, service: string, files: readonly BaselineFile[], signal: AbortSignal): Promise<BaselineTree> {
  const folder = project.managed.find(([name]) => name === service)?.[1].path.replace(/\/+$/, '');
  if (folder === undefined) return { kind: 'unknown', reason: 'setup-failed' };
  const same: BaselineTree = { kind: 'ok', script: BASELINE_SCRIPT, files, cwd: '.', serviceDir: folder };
  if (folder === '.' || files.length === 0) return same;
  const prefix = `${folder}/`;
  const present = files.map((file) => file.path).filter((file) => lstatSync(path.join(project.root, file), { throwIfNoEntry: false }) !== undefined);
  const { exitCode, stdout } = await sandbox.exec(service, ['sh', '-c', LOCATE_SCRIPT, 'sh', prefix, ...present], { signal });
  const [pwd, seen, ...rest] = stdout.split('\n');
  if (exitCode !== 0 || rest.length !== 1 || rest[0] !== '') return { kind: 'unknown', reason: 'setup-failed' };
  if (pwd === `${CONTAINER_PROJECT_ROOT}/${folder}`) {
    return { kind: 'ok', script: `cd ${CONTAINER_PROJECT_ROOT} || exit 70\n${BASELINE_SCRIPT}`, files, cwd: folder, serviceDir: folder };
  }
  const inside = files.filter((file) => file.path.startsWith(prefix));
  const probed = present.some((file) => file.startsWith(prefix));
  const atRoot = present.length > 0 && seen![0] === 'y';
  const atService = probed && seen![1] === 'y';
  if (atRoot && !atService) return same;
  // 서비스 안의 바뀐 파일이 있는데 그 자리를 확인하지 못했거나(지운 파일뿐이거나 보이지 않음) 두 자리에 다 보인다
  if (atRoot || (inside.length > 0 && !atService)) return { kind: 'unknown', reason: 'setup-failed' };
  const unrelated = (file: string): boolean =>
    file.endsWith('.md') || (!servicesForFiles(project, [file]).services.includes(service) && project.managed.some(([, spec]) => file.startsWith(`${spec.path.replace(/\/+$/, '')}/`)));
  if (!files.every((file) => file.path.startsWith(prefix) || unrelated(file.path))) return { kind: 'unknown', reason: 'outside-service' };
  return { kind: 'ok', script: BASELINE_SCRIPT, files: inside.map((file) => ({ ...file, path: file.path.slice(prefix.length) })), cwd: '.', serviceDir: '.' };
}

export function baselineInput(files: readonly BaselineFile[]): string {
  const b64 = (value: string | Buffer): string => Buffer.from(value).toString('base64');
  return files.map((file) => (file.content === null ? `D - ${b64(file.path)} \n` : `W ${file.executable ? 'x' : '-'} ${b64(file.path)} ${file.content.toString('base64')}\n`)).join('');
}

/** 컨테이너 안의 시간 상한(초). 부른 쪽의 상한보다 짧게 잡아, 게이트가 다음으로 넘어가기 전에 컨테이너 안이 먼저 정리되게 한다 */
const limitSeconds = (timeoutMs: number): number => Math.max(1, Math.floor((timeoutMs * 0.9) / 1000));

/**
 * 같은 서비스 컨테이너에서 변경 전 나무에 시험 명령을 돌려 라벨을 정한다. 던지지 않는다. 되돌릴 자리는 `locateTree`가 정하고, 정하지 못하면 시험을 돌리지 않는다.
 * `before`는 "표시를 받았고(시험이 실제로 시작했다) 0이 아닌 코드로 끝났고 명령을 찾지 못한 코드(126·127)가 아닐 때"뿐이다
 */
export async function runAtBaseline(
  sandbox: Pick<Sandbox, 'exec'>,
  project: LoadedProject,
  service: string,
  command: readonly string[],
  snapshot: BaselineSnapshot,
  options: { signal?: AbortSignal | undefined; timeoutMs: number },
): Promise<BaselineLabel> {
  if (snapshot.kind !== 'ok') return { label: 'unknown', reason: snapshot.reason };
  if (command.length === 0) return { label: 'unknown', reason: 'setup-failed' };
  const timeout = AbortSignal.timeout(options.timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  let result;
  try {
    const tree = await locateTree(sandbox, project, service, snapshot.files, signal);
    if (tree.kind !== 'ok') return { label: 'unknown', reason: tree.reason };
    const inTree = tree.cwd === '.' ? command : ['sh', '-c', ENTER_SCRIPT, 'sh', tree.cwd, ...command];
    result = await sandbox.exec(service, ['sh', '-c', tree.script, 'sh', ...inTree], { signal, input: `L ${limitSeconds(options.timeoutMs)}\n${baselineInput(tree.files)}` });
  } catch {
    if (options.signal?.aborted) return { label: 'unknown', reason: 'aborted' };
    return { label: 'unknown', reason: timeout.aborted ? 'timeout' : 'platform' };
  }
  // 상한에 닿았다. 복사하는 데 다 써서 시험을 시작하지 않았으면 표시도 없다
  if (result.exitCode === TIMED_OUT_CODE) return { label: 'unknown', reason: 'timeout' };
  // 시험이 돌기 전에 멈췄으면(복사·되돌리기 실패, 셸·base64 없음 등) 표시가 없다. 그 종료 코드는 시험의 것이 아니다
  if (!result.stdout.startsWith(`${BASELINE_READY_MARK}\n`)) return { label: 'unknown', reason: 'setup-failed' };
  if (result.exitCode === 0) return { label: 'now' };
  if (typeof result.exitCode !== 'number' || NOT_RUNNABLE_CODES.has(result.exitCode)) return { label: 'unknown', reason: 'setup-failed' };
  return { label: 'before' };
}

type StoreLike = Pick<CheckpointStore, 'pendingChanges' | 'blobAt' | 'pendingExcludedFiles'>;

/**
 * 체크포인트 저장소에서 기준을 모은다. 기준은 서버가 아는 마지막 체크포인트(`checkpointSha`)다 — 저장소의 HEAD가 아니다.
 * 다음이면 기준을 만들지 않고 `unknown`이다(정확한 변경 전 나무를 약속할 수 없다):
 * 체크포인트가 없음, 체크포인트가 추적하지 않는 생성 파일이 바뀜(`pendingExcludedFiles`: 되돌릴 내용이 없다), 링크·서브모듈이 바뀜, 파일이 너무 많거나 큼, git이 실패함
 */
export function baselineFromCheckpoints(store: StoreLike, checkpointSha: () => string | undefined): BaselineSource {
  return {
    async load(): Promise<BaselineSnapshot> {
      const sha = checkpointSha();
      if (!sha) return { kind: 'unknown', reason: 'no-baseline' };
      try {
        const changes = await store.pendingChanges();
        if (changes.length > MAX_BASELINE_FILES) return { kind: 'unknown', reason: 'too-large' };
        if ((await store.pendingExcludedFiles()).length > 0) return { kind: 'unknown', reason: 'untracked-changes' };
        const files: BaselineFile[] = [];
        let bytes = 0;
        for (const { file } of changes) {
          const blob = await store.blobAt(file, sha);
          if (blob.kind === 'unsupported') return { kind: 'unknown', reason: 'unsupported-file' };
          if (blob.kind === 'file') {
            bytes += blob.content.length;
            if (bytes > MAX_BASELINE_BYTES) return { kind: 'unknown', reason: 'too-large' };
            files.push({ path: file, content: blob.content, executable: blob.executable });
          } else {
            files.push({ path: file, content: null, executable: false });
          }
        }
        return { kind: 'ok', files };
      } catch {
        return { kind: 'unknown', reason: 'setup-failed' };
      }
    },
  };
}
