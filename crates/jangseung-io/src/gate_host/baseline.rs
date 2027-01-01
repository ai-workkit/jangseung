//! 변경 전 기준 라벨(`declaredBaseline`, H6c-2b, ADR-315). 옛 TS는 `packages/agent/src/test-baseline.ts`의 `runAtBaseline`과 `gate-check.ts`의 `baselineLabel`이다.
//!
//! **이 라벨은 피드백 글에만 쓴다.** 통과·실패 판정, 재시도 횟수, 게이트 결과는 이 값을 읽지 않는다(`gate_declared::run_baseline`이 글 한 줄로만 바꾼다).
//! 그래도 열린 쪽으로 틀리지 않게 쓴다: `before`("변경 전에도 실패")는 아래 셋을 **모두** 만족할 때뿐이고, 나머지는 모두 `unknown`이다.
//! 1. 표준 출력이 정확히 `BASELINE_READY_MARK\n`로 시작한다(스크립트가 변경 전 나무를 다 만들고 시험을 시작하기 직전에 찍는다. 없으면 시험이 돈 것이 아니다)
//! 2. 종료 코드가 수이고 0이 아니다(0이면 `now`, 코드가 없으면 `unknown`)
//! 3. 종료 코드가 126·127이 아니다(셸이 명령을 찾지 못했거나 실행하지 못한 것: 변경 전에 그 시험 파일이 없었을 수 있다). 124는 시간 초과다
//!
//! 호출부별 막는 쪽/여는 쪽:
//! - 재료(`baseline_snapshot`)를 못 읽음·취소·상한 초과·모르는 사유: **여는 쪽에서 막는다** — 전부 `unknown`이다(`before`로 추정하는 길이 없다). 재료의 상한(파일 200·256KiB)은 재료를 만든 쪽이 이미 보지만 여기서 한 번 더 본다.
//! - 컨테이너 안 실행(`exec_with_input`): 효과 오류 `platform`, 시간 초과 `timeout`, 취소 `aborted`, 표시 없음·126·127·종료 코드 없음 `setup-failed`. 모두 `unknown`이다.
//! - 컨테이너의 작업 폴더가 프로젝트의 어디인지(`locate`): 확인하지 못하면 `setup-failed`, 되돌릴 수 없는 서비스 밖의 변경이 있으면 `outside-service`다. 짐작해서 되돌리면 지금 코드로 돌고 `before`가 나온다(#1991).
//! - 효과를 꽂지 않음: 재료 `no-baseline`(TS가 기준 출처가 없을 때와 같다), 실행 `platform`. 판정이 아니라 글이라 `check()`를 닫지 않는다(모두 `unknown`).
//!
//! 입력 꼴과 셸 스크립트는 TS와 바이트까지 같아야 한다(차등 벡터가 TS 상수를 기록해 견준다).

use std::time::Duration;

use base64::Engine as _;
use jangseung_guard::services::services_for_files;
use jangseung_guard::test_run::CONTAINER_PROJECT_ROOT;

use crate::checkpoint_changes::{BaselineFile, BaselineReason, BaselineSnapshot, MAX_BASELINE_BYTES, MAX_BASELINE_FILES};

use super::reads::{managed_of, text_or_empty};
use super::{lock, Core, HookRun, SandboxFailure};

/// 스크립트가 변경 전 나무를 다 만들고 시험을 시작하기 직전에 찍는 표시. 이 표시가 없으면 시험이 돈 것이 아니다
pub const BASELINE_READY_MARK: &str = "__B_STUDIO_BASELINE_READY__";

/// 이 종료 코드는 셸이 명령을 찾지 못했거나 실행하지 못한 것이다. 변경 전에 그 명령(시험 파일)이 없었을 수 있어 "변경 전에도 실패"로 읽지 않는다
const NOT_RUNNABLE_CODES: [i32; 2] = [126, 127];
/// 컨테이너 안의 시간 상한에 닿았다. 시험이 스스로 이 코드로 끝나도(명령 안의 `timeout`) 시간 초과로 읽는다
const TIMED_OUT_CODE: i32 = 124;

/// 컨테이너 안에서 도는 셸 스크립트(`sh -c`의 인자, 시험 명령은 그 뒤 인자 배열로 넘기고 셸 문자열에 잇지 않는다). TS `BASELINE_SCRIPT`와 **바이트까지 같다**.
/// 표준 입력은 줄마다 `W|D <x|-> <경로 base64> <내용 base64>`다. 작업 폴더(`pwd`)를 `mktemp -d` 폴더로 복사하고(`cp -a`), 바뀐 파일만 복사본에서 기준의 내용으로 되돌린 뒤 거기서 시험 명령을 돈다.
/// 복사본 밖을 쓰지 못하게 닫는 자리: 경로가 절대 경로·`..`·빈 값이면 중단, 경로의 상위 폴더 중 링크가 있으면 중단, 쓰기 전에 그 이름을 먼저 지운다(`rm -f`). 정리는 `mktemp`가 만든 폴더 하나만 `rm -rf`한다.
/// 맨 앞의 `L <초>`는 복사부터 센 시간 상한이다. 효과 Future를 버려도 컨테이너 안의 시험은 계속 돌아 안에서 끊는다(닿으면 124). 시험이 띄운 프로세스는 환경 변수 표시로 찾아 모두 끝낸다(#2019, 까닭은 TS 쪽 주석)
pub const BASELINE_SCRIPT: &str = r##"set -u
export JANGSEUNG_BASELINE_STARTED=$(date +%s)
W=$(pwd -P) || exit 70
B=$(mktemp -d "${TMPDIR:-/tmp}/b-studio-baseline.XXXXXX") || exit 70
[ -n "$B" ] && [ -d "$B" ] || exit 70
sweep() {
  [ -r /proc/self/environ ] || return 0
  for round in 1 2 3 4 5; do
    found=
    for p in /proc/[0-9]*; do
      { tr '\0' '\n' < "$p/environ" | grep -qxF "JANGSEUNG_BASELINE_RUN=$B"; } 2>/dev/null || continue
      found=1
      kill -KILL "${p#/proc/}" 2>/dev/null
    done
    [ -n "$found" ] || return 0
  done
}
trap 'rm -rf "$B"' EXIT
trap 'exit 143' HUP INT TERM
case "$B/" in "$W"/*) exit 72;; esac
cp -a "$W/." "$B/" || exit 71
cd "$B" || exit 70
limit=
while IFS=" " read -r op mode p c; do
  [ -n "$op" ] || continue
  if [ "$op" = L ]; then limit=$mode; continue; fi
  rel=$(printf %s "$p" | base64 -d) || exit 73
  case "$rel" in ""|/*|..|../*|*/..|*/../*) exit 73;; esac
  d=$(dirname "./$rel")
  while [ "$d" != "." ] && [ "$d" != "/" ]; do
    [ -L "$d" ] && exit 74
    d=$(dirname "$d")
  done
  f="./$rel"
  [ -d "$f" ] && [ ! -L "$f" ] && exit 75
  rm -f "$f" || exit 75
  if [ "$op" = W ]; then
    mkdir -p "$(dirname "$f")" || exit 75
    printf %s "$c" | base64 -d > "$f" || exit 75
    if [ "$mode" = x ]; then chmod 755 "$f" || exit 75; else chmod 644 "$f" || exit 75; fi
  fi
done
if [ -n "$limit" ]; then
  limit=$((limit - ($(date +%s) - JANGSEUNG_BASELINE_STARTED)))
  [ "$limit" -gt 0 ] || exit 124
fi
printf '%s\n' __B_STUDIO_BASELINE_READY__
began=$(date +%s)
if [ -n "$limit" ] && timeout -s KILL 1 true 2>/dev/null; then
  JANGSEUNG_BASELINE_RUN="$B" timeout -s KILL "$limit" "$@"
else
  JANGSEUNG_BASELINE_RUN="$B" "$@"
fi
rc=$?
if [ -n "$limit" ] && [ "$rc" = 137 ] && [ "$(($(date +%s) - began))" -ge "$limit" ]; then rc=124; fi
sweep
exit "$rc""##;

/// 컨테이너의 작업 폴더가 프로젝트의 어디인지 보는 스크립트. TS `LOCATE_SCRIPT`와 **바이트까지 같다**. 인자는 서비스 폴더의 접두사(`api/`)와 지금 호스트에 있는 바뀐 파일(프로젝트 루트 기준)이다.
/// 첫 줄은 작업 폴더, 둘째 줄은 두 글자다: 그 파일이 모두 루트 기준 경로로 보이는지, 서비스 안의 파일이 모두 서비스 기준 경로로 보이는지(`y`/`n`)
pub const LOCATE_SCRIPT: &str = r##"pwd -P || exit 70
p=$1; shift
r=y; s=y
for f do
  [ -e "./$f" ] || [ -L "./$f" ] || r=n
  case "$f" in "$p"*) [ -e "./${f#"$p"}" ] || [ -L "./${f#"$p"}" ] || s=n;; esac
done
printf "%s%s\n" "$r" "$s""##;

/// 복사본의 `dir`(첫 인자)에서 시험 명령을 돈다. 그 폴더가 없으면 시험이 돈 것이 아니므로 127이다. TS `ENTER_SCRIPT`와 바이트까지 같다
pub const ENTER_SCRIPT: &str = "cd \"./$1\" || exit 127\nshift\n\"$@\"";

/// 변경 전 나무를 만들어 시험을 돌릴 준비: `exec_with_input`에 넘길 명령과 표준 입력
struct Prepared {
    argv: Vec<String>,
    input: String,
}

fn argv(script: String, command: &[String]) -> Vec<String> {
    ["sh".to_owned(), "-c".to_owned(), script, "sh".to_owned()].into_iter().chain(command.iter().cloned()).collect()
}

/// 표준 입력으로 보낼 글. 파일마다 한 줄: 기준에 없던 파일은 `D - <경로 base64> `(끝의 공백까지), 있던 파일은 `W <x|-> <경로 base64> <내용 base64>`다(TS `baselineInput`)
pub fn baseline_input(files: &[BaselineFile]) -> String {
    let b64 = |bytes: &[u8]| base64::engine::general_purpose::STANDARD.encode(bytes);
    files
        .iter()
        .map(|file| match &file.content {
            None => format!("D - {} \n", b64(file.path.as_bytes())),
            Some(content) => format!("W {} {} {}\n", if file.executable { 'x' } else { '-' }, b64(file.path.as_bytes()), b64(content)),
        })
        .collect()
}

/// 변경 전 기준 라벨 하나. `Before`·`Now`만 이 검사 안에서 기억한다(`unknown`은 다음에 다시 해 본다)
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum BaselineLabel {
    Before,
    Now,
    Unknown(BaselineReason),
}

/// 시험이 실제로 돈 뒤의 결과를 라벨로 읽는다. 표시·종료 코드의 조건은 모듈 머리말과 같다
fn label_of_run(stdout: &str, exit_code: Option<i32>) -> BaselineLabel {
    // 시험이 돌기 전에 멈췄으면(복사·되돌리기 실패, 셸·base64 없음 등) 표시가 없다. 그 종료 코드는 시험의 것이 아니다
    let marked = stdout.strip_prefix(BASELINE_READY_MARK).is_some_and(|rest| rest.starts_with('\n'));
    match exit_code {
        // 복사하는 데 상한을 다 써서 시험을 시작하지 않았으면 표시도 없다
        Some(TIMED_OUT_CODE) => BaselineLabel::Unknown(BaselineReason::Timeout),
        _ if !marked => BaselineLabel::Unknown(BaselineReason::SetupFailed),
        Some(0) => BaselineLabel::Now,
        Some(code) if !NOT_RUNNABLE_CODES.contains(&code) => BaselineLabel::Before,
        _ => BaselineLabel::Unknown(BaselineReason::SetupFailed),
    }
}

/// 컨테이너 안의 시간 상한(초). 부른 쪽의 상한보다 짧게 잡아, 게이트가 다음으로 넘어가기 전에 컨테이너 안이 먼저 정리되게 한다(TS `limitSeconds`)
fn limit_seconds(timeout_ms: f64) -> u64 {
    ((timeout_ms * 0.9 / 1000.0).floor() as u64).max(1)
}

/// 재료의 상한을 다시 본다(재료를 만든 쪽이 이미 본 값이지만 효과가 다른 규칙으로 읽어 왔을 수 있다). 넘으면 변경 전 나무를 만들지 않는다
fn within_limits(files: &[BaselineFile]) -> bool {
    files.len() <= MAX_BASELINE_FILES && files.iter().try_fold(0usize, |bytes, file| bytes.checked_add(file.content.as_ref().map_or(0, Vec::len))).is_some_and(|bytes| bytes <= MAX_BASELINE_BYTES)
}

impl HookRun {
    /// 같은 검사 안에서 같은 시험은 한 번만 돌린다(재시도마다 다시 돌리지 않는다). `unknown`은 담지 않는다 — 다음 시도에 다시 해 본다
    pub(super) async fn baseline_label_cached(&self, service: &str, command: &[String]) -> BaselineLabel {
        let key = (service.to_owned(), command.to_vec());
        if let Some(found) = lock(&self.baselines).get(&key) {
            return *found;
        }
        let found = self.core.baseline_label(service, command).await;
        if !matches!(found, BaselineLabel::Unknown(_)) {
            lock(&self.baselines).insert(key, found);
        }
        found
    }
}

impl BaselineLabel {
    /// 콜백 응답의 `label`·`reason` 쌍(TS `BaselineLabel`)
    pub(super) fn answer(self) -> Vec<(&'static str, jangseung_guard::js_json::JsValue)> {
        use jangseung_guard::js_json::JsValue;
        match self {
            BaselineLabel::Before => vec![("label", JsValue::str("before"))],
            BaselineLabel::Now => vec![("label", JsValue::str("now"))],
            BaselineLabel::Unknown(reason) => vec![("label", JsValue::str("unknown")), ("reason", JsValue::str(reason.as_str()))],
        }
    }
}

impl Core {
    /// 선언한 시험 하나의 변경 전 기준 라벨. 던지지 않고(`Err` 없음) 어떤 실패도 `Unknown`이다
    pub(super) async fn baseline_label(&self, service: &str, command: &[String]) -> BaselineLabel {
        if command.is_empty() {
            return BaselineLabel::Unknown(BaselineReason::SetupFailed);
        }
        let snapshot = match self.guarded(|| self.effects.baseline_snapshot()).await {
            Err(_) => return BaselineLabel::Unknown(BaselineReason::Aborted),
            Ok(Err(failure)) if failure.missing => return BaselineLabel::Unknown(BaselineReason::NoBaseline),
            Ok(Err(_)) => return BaselineLabel::Unknown(BaselineReason::SetupFailed),
            Ok(Ok(snapshot)) => snapshot,
        };
        let files = match snapshot {
            BaselineSnapshot::Unknown(reason) => return BaselineLabel::Unknown(reason),
            BaselineSnapshot::Ok(files) => files,
        };
        if !within_limits(&files) {
            return BaselineLabel::Unknown(BaselineReason::TooLarge);
        }
        let ms = self.options.test_timeout_ms;
        if !ms.is_finite() || ms <= 0.0 {
            return BaselineLabel::Unknown(BaselineReason::SetupFailed);
        }
        let limit = Duration::from_secs_f64(ms / 1000.0);
        let work = async {
            let prepared = match self.locate(service, command, &files).await? {
                Ok(prepared) => prepared,
                Err(reason) => return Ok(BaselineLabel::Unknown(reason)),
            };
            let input = format!("L {}\n{}", limit_seconds(ms), prepared.input);
            let done = self.effects.exec_with_input(service.to_owned(), prepared.argv, input).await?;
            Ok(label_of_run(&done.stdout, done.exit_code))
        };
        match self.guarded(|| tokio::time::timeout(limit, work)).await {
            Err(_) => BaselineLabel::Unknown(BaselineReason::Aborted),
            Ok(Err(_elapsed)) => BaselineLabel::Unknown(BaselineReason::Timeout),
            Ok(Ok(Err::<_, SandboxFailure>(_))) => BaselineLabel::Unknown(BaselineReason::Platform),
            Ok(Ok(Ok(label))) => label,
        }
    }

    /// 복사할 자리와 되돌릴 목록을 정한다(TS `locateTree`, #1991). 재료의 경로는 프로젝트 루트 기준이고 스크립트는 컨테이너의 작업 폴더를 복사하므로, 둘을 맞추지 않으면
    /// 바뀐 파일은 그대로 두고 엉뚱한 자리에 새 파일을 만들어 **지금 코드로** 시험이 돈다. 컨테이너가 붙은 모양은 셋이다: 프로젝트 루트를 `/workspace`에 붙이고 서비스 폴더에서 돎(ADR-088),
    /// 서비스 폴더만 붙임, 작업 폴더가 프로젝트 루트임. 뒤의 둘은 지금 있는 바뀐 파일이 컨테이너의 그 자리에 보이는지로 가린다. 정하지 못하면 `setup-failed`다(짐작하지 않는다)
    async fn locate(&self, service: &str, command: &[String], files: &[BaselineFile]) -> Result<Result<Prepared, BaselineReason>, SandboxFailure> {
        let setup_failed = Ok(Err(BaselineReason::SetupFailed));
        let project = self.gate.with_state(|state| state.project.clone());
        let (Ok(managed), Ok(root), Ok(compose_path)) = (managed_of(&project), text_or_empty(&project, "root"), text_or_empty(&project, "composePath")) else { return setup_failed };
        let Some(folder) = managed.iter().find(|entry| entry.name == service).map(|entry| entry.path.trim_end_matches('/')) else { return setup_failed };
        let same = || Prepared { argv: argv(BASELINE_SCRIPT.to_owned(), command), input: baseline_input(files) };
        if folder == "." || files.is_empty() {
            return Ok(Ok(same()));
        }
        let prefix = format!("{folder}/");
        let present: Vec<&str> = files.iter().map(|file| file.path.as_str()).filter(|file| std::fs::symlink_metadata(format!("{root}/{file}")).is_ok()).collect();
        let probe: Vec<String> = std::iter::once(prefix.as_str()).chain(present.iter().copied()).map(str::to_owned).collect();
        let seen = self.effects.exec(service.to_owned(), argv(LOCATE_SCRIPT.to_owned(), &probe)).await?;
        let lines: Vec<&str> = seen.stdout.split('\n').collect();
        let (Some(0), [pwd, seen, ""]) = (seen.exit_code, lines.as_slice()) else { return setup_failed };
        if *pwd == format!("{CONTAINER_PROJECT_ROOT}/{folder}") {
            let enter: Vec<String> = ["sh", "-c", ENTER_SCRIPT, "sh", folder].into_iter().map(str::to_owned).chain(command.iter().cloned()).collect();
            return Ok(Ok(Prepared { argv: argv(format!("cd {CONTAINER_PROJECT_ROOT} || exit 70\n{BASELINE_SCRIPT}"), &enter), input: baseline_input(files) }));
        }
        let inside: Vec<BaselineFile> = files.iter().filter_map(|file| file.path.strip_prefix(&prefix).map(|path| BaselineFile { path: path.to_owned(), ..file.clone() })).collect();
        let at_root = !present.is_empty() && seen.starts_with('y');
        let at_service = present.iter().any(|file| file.starts_with(&prefix)) && seen.chars().nth(1) == Some('y');
        if at_root && !at_service {
            return Ok(Ok(same()));
        }
        // 서비스 안의 바뀐 파일이 있는데 그 자리를 확인하지 못했거나(지운 파일뿐이거나 보이지 않음) 두 자리에 다 보인다
        if at_root || (!inside.is_empty() && !at_service) {
            return setup_failed;
        }
        let unrelated = |file: &str| {
            let owners = services_for_files(&managed, root, compose_path, &self.options.cwd, &[file.to_owned()]).services;
            file.ends_with(".md") || (!owners.iter().any(|index| managed[*index].name == service) && managed.iter().any(|entry| file.starts_with(&format!("{}/", entry.path.trim_end_matches('/')))))
        };
        if !files.iter().all(|file| file.path.starts_with(&prefix) || unrelated(&file.path)) {
            return Ok(Err(BaselineReason::OutsideService));
        }
        Ok(Ok(Prepared { argv: argv(BASELINE_SCRIPT.to_owned(), command), input: baseline_input(&inside) }))
    }
}
