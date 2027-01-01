//! CLI 시작 창(폴더 신뢰 등) 판정과, 그 창에 스크립트가 보내도 되는 키. Node `apps/studio/lib/server/start-screen.ts`와 같은 규칙이다(#1873, ADR-352).
//!
//! 판정은 한 곳에 둔다: 목록의 터미널 상태(`agents_overview::terminal_status`)와 시작 창 키 보내기(`TerminalCore::write_start_keys`)가 같은 [`pending`]을 부른다.
//! - 상태: 표시다(막지도 열지도 않는다).
//! - 키 보내기: **여는 쪽(허용 목록)**. [`pending`]은 필요 조건일 뿐이다. CLI가 시작 창에서 끝나 셸로 떨어진 뒤에도 참으로 남으므로,
//!   셸에 키가 들어가지 않는다는 근거는 앞(전경) 프로세스가 우리 설정으로 뜬 CLI라는 확인(`terminal_host::host_foreground`)이다.

/// 첫 요청을 넘긴 뒤 이만큼 지나도 CLI가 뜨지 않으면 시작 창에서 멈춘 것으로 본다(#966)
pub(super) const START_PENDING_MS: u64 = 8_000;
pub(super) const START_PENDING_MESSAGE: &str = "그 칸에서 폴더 신뢰 등 CLI 시작 창에 답하세요";
/// 한 번에 보내는 키 수의 상한(옮기는 키 여럿 + 답하는 키 하나)
pub(super) const MAX_START_KEYS: usize = 16;

/// CLI가 시작 창에서 사람을 기다린다고 **보는가**: 첫 요청을 넘겨 연 터미널에서 CLI가 시작 훅을 보내지 않은 채 정해진 시간이 지났다
pub(super) fn pending(cli_alive: bool, start_pending_since: Option<u64>, now: u64) -> bool {
    !cli_alive && start_pending_since.is_some_and(|since| now.saturating_sub(since) >= START_PENDING_MS)
}

/// 옮기는 키: 위·아래·오른쪽·왼쪽·Tab·Shift-Tab. 셸에 들어가도 명령을 실행하지 않는다
fn moves(key: &str) -> bool {
    matches!(key, "\x1b[A" | "\x1b[B" | "\x1b[C" | "\x1b[D" | "\t" | "\x1b[Z")
}

/// 답하는 키: Enter·Esc·번호 1~9. 보낸 뒤에는 이 시작 창에 더 보내지 않는다
pub(super) fn answers(key: &str) -> bool {
    matches!(key, "\r" | "\x1b") || matches!(key.as_bytes(), [b'1'..=b'9'])
}

/// 시작 창에 보낼 키 묶음이 받을 만한가. 안 되면 까닭이다(여는 쪽이라 좁게: 표에 없는 바이트는 모두 거절한다).
/// 답하는 키는 맨 끝에 하나만 둔다: 답하면 CLI가 끝나 셸로 떨어질 수 있고, 이어 보낸 키(위 → Enter)가 지난 명령을 다시 실행한다
pub(super) fn keys_problem(keys: &[String]) -> Option<String> {
    if keys.is_empty() {
        return Some("보낼 키가 없습니다".to_owned());
    }
    if keys.len() > MAX_START_KEYS {
        return Some(format!("시작 창에는 한 번에 키를 {MAX_START_KEYS}개까지만 보냅니다"));
    }
    for (at, key) in keys.iter().enumerate() {
        if moves(key) {
            continue;
        }
        if !answers(key) {
            return Some("시작 창에는 방향키·Tab·Enter·Esc·숫자 1~9만 보냅니다".to_owned());
        }
        if at != keys.len() - 1 {
            return Some("시작 창에는 Enter·Esc·숫자 같은 답하는 키를 맨 끝에 하나만 보냅니다".to_owned());
        }
    }
    None
}

/// 터미널 입력이 프로그램의 질의에 터미널이 **저절로 한 답**뿐인가(Node `isTerminalReply`). 이 답은 사람의 키와 같은 길(터미널 입력 라우트)로 온다.
/// 참이면 사람의 입력으로 세지 않으므로 **여는 쪽(허용 목록)**이다: 아는 꼴로만 이뤄진 글만 참이고, 하나라도 섞이면 사람의 입력이다
pub(super) fn terminal_reply(data: &str) -> bool {
    let mut rest = data;
    while !rest.is_empty() {
        match after_reply(rest) {
            Some(next) => rest = next,
            None => return false,
        }
    }
    !data.is_empty()
}

/// 앞에 있는 답 하나를 뗀 나머지. 장치 속성, 모드 상태, 상태(`0n`)와 커서 위치, 창 크기, 설정 읽기(DECRQSS)만 안다.
/// `\x1b[1;2R`~`\x1b[1;8R`은 첫 줄 커서 위치의 답이면서 Shift·Alt·Ctrl을 누른 F3이라 가를 수 없다. 답으로 보지 않는다
fn after_reply(text: &str) -> Option<&str> {
    if let Some(body) = text.strip_prefix("\x1bP") {
        let (body, rest) = body.split_once("\x1b\\")?;
        let set = |value: &str| ["m", "r", "\"p", "\"q", " q"].iter().any(|end| value.strip_suffix(end).is_some_and(|value| value.bytes().all(|byte| byte.is_ascii_digit() || byte == b';')));
        return (body == "0$r" || body.strip_prefix("1$r").is_some_and(set)).then_some(rest);
    }
    let text = text.strip_prefix("\x1b[")?;
    let (mark, text) = match text.as_bytes().first()? {
        mark @ (b'?' | b'>') => (Some(*mark), &text[1..]),
        _ => (None, text),
    };
    let end = text.bytes().position(|byte| !byte.is_ascii_digit() && byte != b';')?;
    let numbers: Vec<&str> = text[..end].split(';').collect();
    if numbers.iter().any(|number| number.is_empty()) {
        return None;
    }
    let place = |number: &str| !number.starts_with('0');
    let (known, last) = match (mark, numbers.as_slice()) {
        (Some(_), _) if text[end..].starts_with('c') => (true, "c"),
        (None | Some(b'?'), [_, "0" | "1" | "2" | "3" | "4"]) if text[end..].starts_with("$y") => (true, "$y"),
        (None, ["0"]) => (true, "n"),
        (None, ["1", "2" | "3" | "4" | "5" | "6" | "7" | "8"]) => return None,
        (None | Some(b'?'), [row, column]) => (place(row) && place(column), "R"),
        (None, ["8", _, _]) => (true, "t"),
        _ => return None,
    };
    text[end..].strip_prefix(last).filter(|_| known)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Node `session-terminal-start-keys.test.ts`와 같은 목록이다
    #[test]
    fn 저절로_한_답만으로_이뤄진_입력만_답이다() {
        let replies = ["\x1b[?1;2c", "\x1b[>0;276;0c", "\x1b[0n", "\x1b[12;40R", "\x1b[1;1R", "\x1b[1;9R", "\x1b[?12;40R", "\x1b[4;2$y", "\x1b[?2026;0$y", "\x1b[8;32;120t", "\x1bP1$r0m\x1b\\", "\x1bP0$r\x1b\\"];
        for reply in replies {
            assert!(terminal_reply(reply), "{reply:?}");
        }
        assert!(terminal_reply(&replies.concat()));
        for data in [
            "", "\r", "\x1b", "\x1b[A", "\x1b[Z", "\x1b[1;2A", "\x1b[1;2R", "\x1b[1;8R", "\x1b[R", "\x1b[;R", "\x1b[1;R", "\x1b[5n", "\x1b[c", "\x1b[?1;2cx", "x\x1b[0n", "\x1b[0n\r", "\x1b[I",
            "\x1b[200~\x1b[0n\x1b[201~", "\x1b[<0;1;1M", "\x1bP1$r0m", "\x1bP1$rls\r\x1b\\", "\x1bP1$rls\rm\x1b\\", "\x1b[9;1;1t", "\x1b[0;0R", "\x1b[１;40R",
        ] {
            assert!(!terminal_reply(data), "{data:?}");
        }
    }

    #[test]
    fn 글자는_받지_않고_답하는_키는_맨_끝에_하나만_받는다() {
        let problem = |keys: &[&str]| keys_problem(&keys.iter().map(|key| (*key).to_owned()).collect::<Vec<_>>());
        for keys in [&["\x1b[A", "\x1b[B", "\x1b[C", "\x1b[D", "\t", "\x1b[Z", "\r"][..], &["1"], &["9"], &["\x1b"], &["\t"; 16]] {
            assert_eq!(problem(keys), None, "{keys:?}");
        }
        for key in ["r", "y", "0", " ", "", "\n", "\x03", "\x04", "\x7f", "\x1b[H", "\x1b[200~", "ls\r", "\r\r", "11", "１"] {
            assert!(problem(&[key]).is_some_and(|reason| reason.contains("방향키")), "{key:?}");
        }
        for keys in [["\r", "\x1b[A"], ["2", "\x1b[A"], ["\x1b", "\r"]] {
            assert!(problem(&keys).is_some_and(|reason| reason.contains("맨 끝")), "{keys:?}");
        }
        assert!(problem(&[]).is_some());
        assert!(problem(&["\t"; 17]).is_some());
    }

    #[test]
    fn 시작_창은_첫_요청으로_연_뒤_8초부터다() {
        assert!(!pending(false, Some(1_000), 8_999));
        assert!(pending(false, Some(1_000), 9_000));
        assert!(!pending(true, Some(1_000), 9_000));
        assert!(!pending(false, None, u64::MAX));
        assert!(!pending(false, Some(9_000), 1_000), "시계가 뒤로 갔다");
    }
}
