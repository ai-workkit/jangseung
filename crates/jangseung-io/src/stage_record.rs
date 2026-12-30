//! 게이트가 돈 단계·검사의 시작·끝 시각과 돌린 명령(#1997). `gate_done.timings`에 실린다.
//!
//! **판정은 이 값을 읽지 않는다.** 사람이 보는 기록일 뿐이라 `WorkflowCheck`에도, 모델에게 돌려주는 글에도 넣지 않는다.
//! 명령은 비밀 값과 홈 경로를 가린 뒤에 자른다. 가리지 못하면 남기지 않는다.

use std::time::{Instant, SystemTime, UNIX_EPOCH};

use jangseung_guard::check_evidence;
use jangseung_guard::js_json::{self, JsValue};

use crate::gate_declared::{enc, lossy_str, redact_soft};
use crate::verify_io::{Hook, Res};

/// 잰 구간. 끝 시각은 시작 시각에 단조 시계의 경과를 더해, 벽시계가 뒤로 가도 시작보다 앞서지 않는다
#[derive(Clone, Copy)]
pub(crate) struct Span {
    started_at: f64,
    ended_at: f64,
}

#[derive(Clone, Copy)]
pub(crate) struct Start {
    at: f64,
    clock: Instant,
}

impl Start {
    pub(crate) fn now() -> Self {
        let at = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0.0, |elapsed| elapsed.as_millis() as f64);
        Start { at, clock: Instant::now() }
    }

    pub(crate) fn end(self) -> Span {
        Span { started_at: self.at, ended_at: self.at + self.clock.elapsed().as_millis() as f64 }
    }
}

impl Span {
    /// 기록 한 줄. `name`이 없으면 단계 전체의 구간이다
    pub(crate) fn record(self, stage: &str, name: Option<&str>, command: Option<String>) -> JsValue {
        js_json::object(vec![
            ("stage", Some(JsValue::str(stage))),
            ("name", name.map(JsValue::str)),
            ("startedAt", Some(JsValue::Num(self.started_at))),
            ("endedAt", Some(JsValue::Num(self.ended_at))),
            ("command", command.map(JsValue::Str)),
        ])
    }
}

/// `home` 아래 경로를 `~`로 바꾼다. 이름이 더 이어지는 다른 폴더(`/Users/a` 옆의 `/Users/ab`)는 건드리지 않는다
fn mask_home(text: &str, home: &str) -> String {
    if home.len() <= 1 {
        return text.to_owned();
    }
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find(home) {
        let after = &rest[at + home.len()..];
        let longer = after.chars().next().is_some_and(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'));
        out.push_str(&rest[..at]);
        out.push_str(if longer { home } else { "~" });
        rest = after;
    }
    out.push_str(rest);
    out
}

/// 홈과, 링크를 지난 실제 경로
fn homes() -> Vec<String> {
    let Ok(home) = std::env::var("HOME") else { return Vec::new() };
    let home = home.trim_end_matches('/').to_owned();
    let real = std::fs::canonicalize(&home).ok().and_then(|path| path.to_str().map(str::to_owned));
    let mut all = vec![home];
    all.extend(real.filter(|real| *real != all[0]));
    // 긴 경로부터 바꾼다
    all.sort_by_key(|path| std::cmp::Reverse(path.len()));
    all
}

/// 기록에 남길 명령: 비밀 값을 가리고, 홈 경로를 가린 뒤에 자른다. `command`는 경계의 꼴(TS가 보낸 글자)이다
pub(crate) async fn recorded_command(hook: &Hook, command: &str) -> Res<Option<String>> {
    let Ok(redacted) = redact_soft(hook, command).await? else { return Ok(None) };
    let safe = homes().iter().fold(lossy_str(&redacted), |text, home| mask_home(&text, home));
    Ok(Some(enc(&check_evidence::clamp_evidence_line(safe))))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 홈_아래_경로만_물결표로_바꾼다() {
        assert_eq!(mask_home("a /Users/a/x /Users/ab/y /Users/a", "/Users/a"), "a ~/x /Users/ab/y ~");
        assert_eq!(mask_home("/x", "/"), "/x");
    }
}
