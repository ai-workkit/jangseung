//! 값의 모양이 뚜렷한 자격 증명과 비밀 이름의 대입을 가린다. Node의 `packages/sandbox/src/credential-shapes.ts`를 같은 순서·같은 범위로 옮겼다. 글 길이에 비례하는 시간에 끝난다.
//!
//! 쓰는 곳은 둘이다.
//! - 터미널 활동 기록과 화면 저장(`jangseung-server`의 `terminal_activity`): [`redact_early`] → [`redact_assignments`] → [`redact_late`]
//! - 확인 기록의 명령·근거 줄(게이트 `jangseung-io`, 근거 API): [`redact_record`]. 같은 모양 규칙에, 대입처럼 보이지만 비밀이 아닌 꼴(파일의 줄 번호, 모듈 경로 등)을 남기는 예외를 더한다(ADR-376)

use std::sync::OnceLock;

use regex::Regex;

use crate::js::is_js_whitespace;

/// JS의 `\s`는 Rust의 `\s`(유니코드 White_Space)와 다르다(JS는 U+FEFF를 넣고 U+0085를 뺀다): 같은 집합을 직접 쓴다
const JS_WS: &str = r"[\t\n\x0B\x0C\r \x{A0}\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}]";
const MASK: &str = "***";

/// 접두 뒤에 이어지는 같은 글자 무리의 끝과, 좁은 조건에 쓰는 요약. 한 무리는 한 번만 읽는다
#[derive(Clone, Copy, Default)]
struct Run {
    end: usize,
    digit: Option<usize>,
    upper: Option<usize>,
    lower: Option<usize>,
    /// 무작위 값으로 보이는(32자 이상, 대소문자와 숫자 둘 이상) 마지막 영숫자 조각의 시작
    random: Option<usize>,
}

/// 접두 앞 글자가 낱말의 일부로 보일 때 더 거는 조건
#[derive(Clone, Copy)]
enum Narrow {
    No,
    ModelKey,
    PaymentKey,
    Digit,
}

struct Shape {
    head: Regex,
    tail: fn(u8) -> bool,
    min: usize,
    /// 길이가 정해진 값
    length: Option<usize>,
    narrow: Narrow,
}

fn wide(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-')
}
fn alnum(b: u8) -> bool {
    b.is_ascii_alphanumeric()
}
fn upper_digit(b: u8) -> bool {
    b.is_ascii_uppercase() || b.is_ascii_digit()
}
fn alnum_underscore(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}
fn alnum_hyphen(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'-'
}

fn shape(head: &str, tail: fn(u8) -> bool, min: usize) -> Shape {
    Shape { head: Regex::new(head).expect("접두 정규식"), tail, min, length: None, narrow: Narrow::No }
}

/// 대입 가림 앞에 거는 모양(Node의 `SHAPES`)
fn shapes() -> &'static [Shape] {
    static SHAPES: OnceLock<Vec<Shape>> = OnceLock::new();
    SHAPES.get_or_init(|| {
        vec![
            Shape { length: Some(16), ..shape("AKIA", upper_digit, 16) },
            shape("gh[pousr]_", alnum, 20),
            shape("github_pat_", alnum_underscore, 20),
            shape("xox[baprs]-", alnum_hyphen, 10),
            Shape { narrow: Narrow::ModelKey, ..shape("sk-", wide, 16) },
            Shape { narrow: Narrow::PaymentKey, ..shape("sk_(?:live|test)_", alnum, 12) },
            shape("AIza", wide, 30),
        ]
    })
}

/// 대입 가림 뒤에 거는 모양(Node의 `LATE_SHAPES`)
fn late_shapes() -> &'static [Shape] {
    static SHAPES: OnceLock<Vec<Shape>> = OnceLock::new();
    SHAPES.get_or_init(|| vec![Shape { narrow: Narrow::Digit, ..shape("npm_", alnum, 30) }, shape("glpat-", wide, 20)])
}

fn read_run(bytes: &[u8], from: usize, tail: fn(u8) -> bool) -> Run {
    let mut run = Run::default();
    let (mut start, mut digits, mut upper, mut lower) = (from, 0usize, false, false);
    let mut at = from;
    loop {
        let byte = bytes.get(at).copied().filter(|b| tail(*b));
        match byte {
            Some(b) if b.is_ascii_digit() => {
                run.digit = Some(at);
                digits += 1;
            }
            Some(b) if b.is_ascii_uppercase() => {
                run.upper = Some(at);
                upper = true;
            }
            Some(b) if b.is_ascii_lowercase() => {
                run.lower = Some(at);
                lower = true;
            }
            _ => {
                if at - start >= 32 && upper && lower && digits >= 2 {
                    run.random = Some(start);
                }
                (start, digits, upper, lower) = (at + 1, 0, false, false);
            }
        }
        if byte.is_none() {
            break;
        }
        at += 1;
    }
    run.end = at;
    run
}

/// 종류를 이름에 담은 sk-ant 접두(api03·oat01 꼴)
fn ant_kind(rest: &[u8]) -> bool {
    let Some(rest) = rest.strip_prefix(b"ant-") else { return false };
    let letters = rest.iter().take(9).take_while(|b| b.is_ascii_lowercase()).count();
    (2..=8).contains(&letters) && matches!(rest.get(letters..letters + 3), Some([a, b, b'-']) if a.is_ascii_digit() && b.is_ascii_digit())
}

fn passes(narrow: Narrow, run: &Run, from: usize, bytes: &[u8]) -> bool {
    let has = |at: Option<usize>| at.is_some_and(|at| at >= from);
    match narrow {
        Narrow::No => true,
        Narrow::ModelKey => ant_kind(&bytes[from..]) || has(run.random),
        Narrow::PaymentKey => run.end - from >= 24 && has(run.digit) && has(run.upper) && has(run.lower),
        Narrow::Digit => has(run.digit),
    }
}

/// 범위들을 `***`로 바꿔 쓴다(범위는 앞에서부터이고 겹치지 않는다)
fn cover(text: &str, spans: &[(usize, usize)]) -> String {
    let mut out = String::with_capacity(text.len());
    let mut done = 0;
    for &(from, to) in spans {
        out.push_str(&text[done..from]);
        out.push_str(MASK);
        done = to;
    }
    out.push_str(&text[done..]);
    out
}

fn cover_shape(text: &str, shape: &Shape) -> String {
    let bytes = text.as_bytes();
    let mut spans = Vec::new();
    let mut run: Option<Run> = None;
    let mut search = 0;
    while let Some(found) = shape.head.find_at(text, search) {
        let (at, from) = (found.start(), found.end());
        if run.is_none_or(|run| from > run.end) {
            run = Some(read_run(bytes, from, shape.tail));
        }
        let run = run.expect("방금 채웠다");
        // Node처럼 sk- 꼴과 npm_은 앞이 영문자일 때만 좁은 조건을 건다
        let inside = at > 0 && bytes[at - 1].is_ascii_alphabetic();
        if run.end - from < shape.min || (inside && !passes(shape.narrow, &run, from, bytes)) {
            search = at + 1;
            continue;
        }
        let to = shape.length.map_or(run.end, |length| from + length);
        spans.push((at, to));
        search = to;
    }
    cover(text, &spans)
}

fn is_word(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

/// 점으로 나뉜 세 조각의 토큰(JWT). 낱말 안에서 시작하면 둘째 조각도 JSON 꼴이어야 한다
fn cover_jwt(text: &str) -> String {
    let bytes = text.as_bytes();
    let end_of = |from: usize| from + bytes[from..].iter().take_while(|b| wide(**b)).count();
    let mut spans = Vec::new();
    let mut first: Option<usize> = None;
    // 첫 조각 뒤 두 조각의 끝(모자라면 없음)
    let mut rest: Option<usize> = None;
    let mut search = 0;
    while let Some(at) = text[search..].find("eyJ").map(|found| search + found) {
        let from = at + 3;
        if first.is_none_or(|first| from > first) {
            let head_end = end_of(from);
            first = Some(head_end);
            rest = None;
            if bytes.get(head_end) == Some(&b'.') {
                let second = end_of(head_end + 1);
                if second - head_end > 8 && bytes.get(second) == Some(&b'.') {
                    let third = end_of(second + 1);
                    if third - second > 4 {
                        rest = Some(third);
                    }
                }
            }
        }
        let head_end = first.expect("방금 채웠다");
        let inside = at > 0 && is_word(bytes[at - 1]);
        match rest {
            Some(to) if head_end - from >= 8 && (!inside || bytes[head_end + 1..].starts_with(b"eyJ")) => {
                spans.push((at, to));
                search = to;
            }
            _ => search = at + 1,
        }
    }
    cover(text, &spans)
}

struct Phrases {
    bearer: Regex,
    bearer_any: Regex,
    header: Regex,
    header_inside: Regex,
}

fn phrases() -> &'static Phrases {
    static PHRASES: OnceLock<Phrases> = OnceLock::new();
    PHRASES.get_or_init(|| {
        let compile = |pattern: String| Regex::new(&pattern).expect("자격 증명 정규식");
        Phrases {
            // JS의 `\b`는 ASCII 낱말 경계다(`(?-u:\b)`)
            bearer: compile(format!(r"(?i)(?-u:\b)(Bearer)({JS_WS}+)[A-Za-z0-9._~+/=-]{{8,}}")),
            bearer_any: compile(format!(r"(?i)(Bearer)({JS_WS}+)([A-Za-z0-9._~+/=-]{{8,}})")),
            header: compile(format!(r"(?i)(?-u:\b)(authorization|x-api-key|api-key|proxy-authorization)({JS_WS}*[:=]{JS_WS}*)[^\r\n]+")),
            header_inside: compile(format!(
                r"([Aa]uthorization)({JS_WS}*[:=]{JS_WS}*)(?:[Bb]asic|[Tt]oken|[Aa]pi[Kk]ey|[Dd]igest)[ \t]+[A-Za-z0-9._~+/=-]*(?:[0-9+/=]|[a-z][A-Z])[^\r\n]*"
            )),
        }
    })
}

/// 낱말 안에 든 것만 가린다(Node의 뒤돌아보기). 맞지 않으면 한 글자 뒤부터 다시 찾는다
fn cover_inside(text: &str, pattern: &Regex, accept: fn(&regex::Captures) -> bool) -> String {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let (mut done, mut search) = (0, 0);
    while let Some(captures) = pattern.captures_at(text, search) {
        let whole = captures.get(0).expect("전체 일치");
        if whole.start() == 0 || !is_word(bytes[whole.start() - 1]) || !accept(&captures) {
            search = whole.start() + 1;
            continue;
        }
        out.push_str(&text[done..captures.get(2).expect("구분자").end()]);
        out.push_str(MASK);
        (done, search) = (whole.end(), whole.end());
    }
    out.push_str(&text[done..]);
    out
}

/// 개인 키와 모양으로 아는 자격 증명을 가린다(대입 가림 앞)
pub fn redact_early(value: &str) -> String {
    static KEY: OnceLock<Regex> = OnceLock::new();
    let key = KEY.get_or_init(|| Regex::new(r"(?s)-----BEGIN [A-Z ]*PRIVATE KEY-----.*?(?:-----END [A-Z ]*PRIVATE KEY-----|\z)").expect("개인 키 정규식"));
    let mut result = key.replace_all(value, "[개인 키 가림]").into_owned();
    for shape in shapes() {
        result = cover_shape(&result, shape);
    }
    result = cover_jwt(&result);
    let phrases = phrases();
    result = phrases.bearer.replace_all(&result, "${1}${2}***").into_owned();
    result = cover_inside(&result, &phrases.bearer_any, |captures| captures[3].bytes().any(|b| b.is_ascii_digit()));
    result = phrases.header.replace_all(&result, "${1}${2}***").into_owned();
    cover_inside(&result, &phrases.header_inside, |_| true)
}

/// 대입 가림 뒤에 거는 모양
pub fn redact_late(value: &str) -> String {
    late_shapes().iter().fold(value.to_owned(), |result, shape| cover_shape(&result, shape))
}

// ── 비밀 이름의 대입 ─────────────────────────────────────────────────────

fn secret_name() -> &'static Regex {
    static NAME: OnceLock<Regex> = OnceLock::new();
    NAME.get_or_init(|| Regex::new(r"(?i)password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential|auth").expect("비밀 이름 정규식"))
}

fn is_name_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-')
}

/// `password: "값"`·`API_KEY=값` 같은 대입의 값을 가린다(`redactAssignments`). 이름과 빈칸의 길이에 상한이 없다.
/// 정규식 하나로 하지 않고 "이름+구분자"를 차례로 찾아 이름에 비밀 낱말이 있을 때만 값을 읽는다: 글자마다 한 번씩만 읽어 글 길이에 비례한다.
/// 이름은 앞 글자가 이름 글자가 아닌 곳에서만 시작한다. 비밀 이름이 아닌 대입은 값을 건너뛰지 않으므로 `x=token=값`의 안쪽 대입도 본다
pub fn redact_assignments(value: &str) -> String {
    assignments(value, |_| false)
}

/// 대입처럼 읽힌 자리. `name..name_end`가 이름, `name_end..head_end`가 구분자, `head_end..value_end`가 값이다
struct Assignment<'a> {
    chars: &'a [char],
    name: usize,
    name_end: usize,
    head_end: usize,
    value_end: usize,
}

/// `keep`이 참이면 그 자리는 가리지 않고, 값 안쪽의 대입은 이어서 본다
fn assignments(value: &str, keep: impl Fn(&Assignment) -> bool) -> String {
    let chars: Vec<char> = value.chars().collect();
    let n = chars.len();
    let mut out = String::with_capacity(value.len());
    let mut from = 0usize;
    let mut i = 0usize;
    let mut plain_end: Option<usize> = None;
    while i < n {
        if !is_name_char(chars[i]) || (i > 0 && is_name_char(chars[i - 1])) {
            i += 1;
            continue;
        }
        let mut run_end = i;
        while run_end < n && is_name_char(chars[run_end]) {
            run_end += 1;
        }
        let mut k = run_end;
        if k < n && matches!(chars[k], '"' | '\'') {
            k += 1;
        }
        while k < n && is_js_whitespace(chars[k]) {
            k += 1;
        }
        if k >= n || !matches!(chars[k], ':' | '=') {
            i = run_end;
            continue;
        }
        k += 1;
        while k < n && is_js_whitespace(chars[k]) {
            k += 1;
        }
        let head_end = k;
        let name: String = chars[i..run_end].iter().collect();
        if !secret_name().is_match(&name) {
            i = head_end;
            continue;
        }
        // 남긴 자리 안쪽에서 다시 읽으면 따옴표 없는 값의 끝은 앞에서 찾은 것과 같다: 다시 훑지 않는다(글 길이에 비례)
        let found = match plain_end {
            Some(end) if head_end < end && !matches!(chars[head_end], '"' | '\'' | ',' | ';' | '&' | ')') && !is_js_whitespace(chars[head_end]) => Some(end),
            _ => {
                let found = value_end(&chars, head_end);
                if found.is_some() && !matches!(chars[head_end], '"' | '\'') {
                    plain_end = found;
                }
                found
            }
        };
        let Some(value_end) = found else {
            i = head_end;
            continue;
        };
        if keep(&Assignment { chars: &chars, name: i, name_end: run_end, head_end, value_end }) {
            i = head_end;
            continue;
        }
        out.extend(&chars[from..head_end]);
        out.push_str("***");
        from = value_end;
        i = value_end;
    }
    out.extend(&chars[from..]);
    out
}

/// `"[^"\n]*"|'[^'\n]*'|[^\s,;&)"']+`가 `at`에서 이어 붙는 끝 위치
fn value_end(chars: &[char], at: usize) -> Option<usize> {
    let n = chars.len();
    let first = *chars.get(at)?;
    if first == '"' || first == '\'' {
        let mut j = at + 1;
        while j < n && chars[j] != first && chars[j] != '\n' {
            j += 1;
        }
        if j < n && chars[j] == first {
            return Some(j + 1);
        }
        // 닫는 따옴표가 없으면 세 번째 갈래도 따옴표로 시작할 수 없다
        return None;
    }
    let mut j = at;
    while j < n && !is_js_whitespace(chars[j]) && !matches!(chars[j], ',' | ';' | '&' | ')' | '"' | '\'') {
        j += 1;
    }
    (j > at).then_some(j)
}

// ── 확인 기록(#2010) ─────────────────────────────────────────────────────

/// 가리고 남은 개인 키 끝 표시가 있으면 글 전체를 이것으로 바꾼다(앞이 잘린 키 본문은 모양으로 가릴 수 없다)
const KEY_LEFTOVER_MASK: &str = "[개인 키 가림]";

/// 남기는지 볼 값의 길이 상한(글자)
const MAX_KEPT_VALUE: usize = 400;

/// 줄 번호 앞의 이름으로 치는 확장자
const SOURCE_EXTENSIONS: [&str; 24] = ["c", "cjs", "cpp", "cs", "go", "h", "java", "js", "json", "jsx", "kt", "md", "mjs", "php", "py", "rb", "rs", "sh", "sql", "swift", "toml", "ts", "tsx", "yaml"];

fn matches_whole(pattern: &OnceLock<Regex>, source: &str, text: &str) -> bool {
    pattern.get_or_init(|| Regex::new(source).expect("기록 예외 정규식")).is_match(text)
}

/// 대입처럼 보이지만 값이 비밀이 아닌 꼴. 근거 줄의 뜻(파일과 줄, 시험 이름, 주소, 변수 이름)이 사라지지 않게 남긴다.
/// 여기에 더하는 것은 가림을 좁히는 일이다: 값 전체가 정해진 꼴일 때만 남긴다
fn not_a_secret(found: &Assignment) -> bool {
    let Assignment { chars, name, name_end, head_end, value_end } = *found;
    // 이미 가린 자리(`[NAME 가림]`). 표시 뒤에 값이 더 이어지면 가린다
    if already_masked(chars, head_end) {
        return true;
    }
    let colon = chars.get(name_end) == Some(&':');
    // 모듈 경로·시험 이름(`auth::tests::x`, `test_auth.py::test_login`)
    if colon && chars.get(name_end + 1) == Some(&':') {
        return true;
    }
    // 아래는 값 전체의 꼴을 본다. 긴 값은 남기는 꼴이 아니다
    if value_end - head_end > MAX_KEPT_VALUE {
        return false;
    }
    let value: String = chars[head_end..value_end].iter().collect();
    let bare = value.trim_matches(|c| c == '"' || c == '\'');
    // 값 자리가 환경 변수 참조다
    static VARIABLE: OnceLock<Regex> = OnceLock::new();
    if matches_whole(&VARIABLE, r"^\$(?:[A-Z_][A-Z0-9_]*|\{[A-Z_][A-Z0-9_]*\})$", bare) {
        return true;
    }
    // 참·거짓·빈 값(`$.authorized = true`)
    if matches!(bare, "true" | "false" | "null") {
        return true;
    }
    // 토큰 수(`MAX_TOKENS=4096`, `"outputTokens": 10`). 이름이 복수형 tokens로 끝나고 값이 수일 때만
    let called: String = chars[name..name_end].iter().collect();
    if called.to_ascii_lowercase().ends_with("tokens") && !bare.is_empty() && bare.chars().all(|c| c.is_ascii_digit() || c == '_') {
        return true;
    }
    // `이름: 우리말 설명`(시험 이름). `:` 뒤를 띄웠고 값에 ASCII 글자가 하나도 없을 때만
    if colon && head_end > name_end + 1 && !bare.is_empty() && !bare.is_ascii() && bare.chars().all(|c| !c.is_ascii()) {
        return true;
    }
    // 아래는 `이름:값`을 빈칸 없이 붙여 쓴 꼴만 본다
    if !(colon && head_end == name_end + 1) {
        return false;
    }
    // 파일의 줄·열 번호(`auth.ts:12:5`)
    static POSITION: OnceLock<Regex> = OnceLock::new();
    let extension: String = chars[name..name_end].iter().rev().take_while(|c| **c != '.').collect::<Vec<_>>().into_iter().rev().collect();
    if extension.len() < name_end - name && SOURCE_EXTENSIONS.contains(&extension.as_str()) && matches_whole(&POSITION, r"^[0-9]+(?::[0-9]+)*:?$", &value) {
        return true;
    }
    // 주소의 호스트와 포트(`http://auth:3000/health`)
    static PORT: OnceLock<Regex> = OnceLock::new();
    if name >= 3 && chars[name - 3..name] == [':', '/', '/'] && matches_whole(&PORT, r"^[0-9]{1,5}(?:[/?#][^@=]*)?$", &value) {
        return true;
    }
    // 콜론으로 이은 스크립트 이름의 가운데(`test:auth:e2e`)
    static SEGMENT: OnceLock<Regex> = OnceLock::new();
    if name >= 1 && chars[name - 1] == ':' && matches_whole(&SEGMENT, r"^[a-z][a-z0-9-]{0,15}$", &value) {
        return true;
    }
    // 이미지·패키지의 판(`oauth2-proxy:v7.5.1`)
    static TAG: OnceLock<Regex> = OnceLock::new();
    matches_whole(&TAG, r"^(?:latest|v?[0-9]+(?:\.[0-9]+)+(?:-[a-z0-9.]+)?)$", &value)
}

/// `at`(따옴표 하나는 건너뛴다)에서 `[… 가림]`이 시작하고 바로 뒤에서 값이 끝난다
fn already_masked(chars: &[char], at: usize) -> bool {
    let at = if matches!(chars.get(at), Some('"' | '\'')) { at + 1 } else { at };
    if chars.get(at) != Some(&'[') {
        return false;
    }
    // 선언 이름은 짧다. 닫는 괄호를 글 끝까지 찾지 않는다(글 길이에 비례)
    let Some(close) = chars[at..].iter().take(MAX_KEPT_VALUE).position(|c| *c == ']').map(|found| at + found) else { return false };
    chars[..close].ends_with(&[' ', '가', '림']) && chars.get(close + 1).is_none_or(|c| is_js_whitespace(*c) || matches!(c, ',' | ';' | '&' | ')' | '"' | '\''))
}

/// 확인 기록에 거는 모양 규칙: 주소 속 계정 정보 → 모양 → 비밀 이름의 대입 → 늦게 거는 모양
pub fn mask_record_shapes(value: &str) -> String {
    let result = redact_late(&assignments(&redact_early(&crate::checkpoint_git::redact_credentials(value)), not_a_secret));
    if result.contains("PRIVATE KEY-----") {
        return KEY_LEFTOVER_MASK.to_owned();
    }
    result
}

/// 셸이 읽는 대로 따옴표와 역슬래시를 푼 글(POSIX 따옴표와 `$\'…\'`)
fn unquoted_shell(text: &str) -> String {
    #[derive(Clone, Copy, PartialEq)]
    enum Quote {
        No,
        Single,
        Double,
        Ansi,
    }
    let mut out = String::with_capacity(text.len());
    let mut quote = Quote::No;
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        match (quote, c) {
            (Quote::No, '\'') => quote = Quote::Single,
            (Quote::No, '"') => quote = Quote::Double,
            (Quote::No, '$') if matches!(chars.peek(), Some('\'' | '"')) => quote = if chars.next() == Some('"') { Quote::Double } else { Quote::Ansi },
            (Quote::No, '\\') => out.extend(chars.next().filter(|next| *next != '\n')),
            (Quote::Single | Quote::Ansi, '\'') | (Quote::Double, '"') => quote = Quote::No,
            (Quote::Double, '\\') => match chars.peek() {
                Some('$' | '`' | '"' | '\\' | '\n') => out.extend(chars.next().filter(|next| *next != '\n')),
                _ => out.push(c),
            },
            (Quote::Ansi, '\\') => out.extend(chars.next().map(|next| match next {
                'n' => '\n',
                't' => '\t',
                'r' => '\r',
                other => other,
            })),
            _ => out.push(c),
        }
    }
    out
}

/// 따옴표 짝을 보지 않고 따옴표를 빼고 `\x`를 `x`로 푼 글(앞의 홑따옴표 하나가 짝을 어긋나게 해도 찾는다)
fn unquoted_loose(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars();
    while let Some(c) = chars.next() {
        match c {
            '\'' | '"' => {}
            '\\' => out.extend(chars.next()),
            other => out.push(other),
        }
    }
    out
}

/// 선언한 값을 셸에서 이스케이프한 꼴로 적었는지 보려고 푸는 차례. 두 번째 것은 따옴표를 두 겹 감싼 꼴이다
pub const UNQUOTE_STEPS: [fn(&str) -> String; 3] = [unquoted_shell, unquoted_shell, unquoted_loose];

/// 확인 기록의 글 하나를 가린다(자르기 전에). `redact`는 세션이 아는 비밀 값 가림이다. 순서: 선언한 값 → 따옴표를 푼 글에 선언한 값이 있으면 푼 글을 가려 남김 → 모양.
/// 게이트(`jangseung-io`)는 비동기 콜백이라 같은 차례를 따로 짠다
pub fn redact_record(text: &str, redact: &dyn Fn(&str) -> Result<String, String>) -> Result<String, String> {
    let mut result = redact(text)?;
    for step in UNQUOTE_STEPS {
        let plain = step(&result);
        if plain == result {
            continue;
        }
        let redacted = redact(&plain)?;
        if redacted != plain {
            result = redacted;
        }
    }
    Ok(mask_record_shapes(&result))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 시험 값은 실행할 때 조각을 이어 만든다
    fn body(length: usize) -> String {
        "aB3".chars().cycle().take(length).collect()
    }

    fn redact(value: &str) -> String {
        redact_late(&redact_early(value))
    }

    #[test]
    fn 가림_규칙_범위() {
        let values = [
            ["AK", "IA", &"A7".repeat(8)].concat(),
            ["gh", "p_", &body(36)].concat(),
            ["github", "_pat_", &body(40)].concat(),
            ["xo", "xb-", &body(24)].concat(),
            ["s", "k-", &body(48)].concat(),
            ["s", "k-", "ant-api", "03-", &body(80)].concat(),
            ["s", "k-", "proj-", &body(100)].concat(),
            ["s", "k_", "live_", &body(24)].concat(),
            ["AI", "za", &body(35)].concat(),
            ["ey", "J", &body(20), ".", "ey", "J", &body(20), ".", &body(30)].concat(),
            ["np", "m_", &body(36)].concat(),
            ["glp", "at-", &body(20)].concat(),
        ];
        for value in &values {
            for before in ["", " ", "abc", "Z", "7", "_", "name_", "\\n", "%3D", "값"] {
                assert_eq!(redact(&format!("{before}{value} end")), format!("{before}*** end"), "{before:?}");
            }
        }
        for before in ["", "x", "7"] {
            let token = body(32);
            assert_eq!(redact(&format!("{before}Bearer {token}")), format!("{before}Bearer ***"));
            assert_eq!(redact(&format!("{before}Authorization: Basic {token}")), format!("{before}Authorization: ***"));
        }
    }

    #[test]
    fn 평범한_글은_그대로_둔다() {
        let hex = format!("task-{}", "3f2a9c1e8b7d4a6f".repeat(2));
        for text in [
            "task-manager-frontend-service-configuration",
            "disk-usage-monitoring-and-alerting-rules",
            "ask-me-anything-about-the-deployment",
            "task-ant-colony-optimization-solver",
            &hex,
            "task-RefactorPaymentServiceAndAddIntegrationCoverage",
            "task_test_configuration",
            "risk_live_monitoring_dashboard",
            "keyJsonParserFactory.configuration.load",
            "surveyJsonDocument.definitions.items",
            "torchbearer responsibilities",
            "pnpm_config_store_dir=/cache/pnpm",
            "highs_and_lows of ghost_pages",
        ] {
            assert_eq!(redact(text), text);
        }
    }

    #[test]
    fn 기록_규칙은_경로와_줄_번호와_해시와_시험_이름을_남긴다() {
        let sha = "0f".repeat(32);
        for text in [
            "src/auth.ts:12:5",
            "at apps/studio/lib/server/oauth.ts:88",
            "tests/test_auth.py::test_login",
            "cargo test auth::tests::rejects_anonymous",
            "authorizeSession: 보기·닫기용 검사",
            "pnpm test:auth:e2e",
            "PGPASSWORD=$DB_PASSWORD psql",
            "TOKEN=${API_TOKEN} run",
            "http://auth:3000/health",
            "docker run quay.io/oauth2-proxy:v7.5.1",
            "keycloak/keycloak-auth:latest",
            "MAX_TOKENS=4096 pnpm bench",
            "$.authorized = true",
            "API_KEY=[PAYMENT_API_KEY 가림]",
            &format!("sha256:{sha}"),
            &format!("commit {}", &sha[..40]),
            &format!("integrity sha512-{}==", body(86)),
            "3f2a9c1e-8b7d-4a6f-9c1e-8b7d4a6f3f2a",
            "echo $PATH --token-env PAYMENT_API_KEY",
            "GET /api/auth/callback?next=%2Forders",
        ] {
            assert_eq!(mask_record_shapes(text), text);
        }
    }

    #[test]
    fn 남기는_꼴에_들지_않는_비밀_이름의_값은_가린다() {
        let value = body(20);
        for (text, shown) in [
            (format!("API_KEY={value}"), "API_KEY=***".to_owned()),
            (format!("password: {value}"), "password: ***".to_owned()),
            (format!("password:{value}"), "password:***".to_owned()),
            (format!("auth.ts:{value}"), "auth.ts:***".to_owned()),
            (format!("db.password:{}", "4".repeat(12)), "db.password:***".to_owned()),
            (format!("MAX_TOKENS={value}"), "MAX_TOKENS=***".to_owned()),
            (format!("token={}", "4".repeat(12)), "token=***".to_owned()),
            (format!("password: 비밀{value}"), "password: ***".to_owned()),
            (format!("PASSWORD=$x{value}"), "PASSWORD=***".to_owned()),
            (format!("TOKEN=${{TOKEN:-{value}}}"), "TOKEN=***".to_owned()),
            (format!("API_KEY=[X 가림]{value}"), "API_KEY=*** 가림]".to_owned() + &value),
            (format!("https://auth:{value}"), "https://auth:***".to_owned()),
        ] {
            let masked = mask_record_shapes(&text);
            if text.contains("[X 가림]") {
                assert!(masked.starts_with("API_KEY=***"), "{masked}");
            } else {
                assert_eq!(masked, shown, "{text}");
            }
        }
    }

    #[test]
    fn 기록_규칙은_다시_걸어도_결과가_같다() {
        let value = body(36);
        for text in [format!("API_KEY={value} Authorization: Bearer {value}"), format!("https://u:{value}@h/x ghp_{value}"), "auth.ts:12 -----END PRIVATE KEY-----".to_owned()] {
            let once = mask_record_shapes(&text);
            assert!(!once.contains(&value), "{once}");
            assert_eq!(mask_record_shapes(&once), once);
        }
    }

    #[test]
    fn 기록_가림은_큰_입력에서도_글_길이에_비례해_끝난다() {
        let time = |unit: &str, length: usize| {
            let text = unit.repeat(length / unit.len());
            let started = std::time::Instant::now();
            redact_record(&text, &|line| Ok(line.to_owned())).expect("가림");
            started.elapsed()
        };
        let started = std::time::Instant::now();
        for unit in ["token=a ", "auth::", ":auth:a", "://auth:1", "x.ts:1 password:", "API_KEY=[", "\\'\"", "$'", "a_auth:", "secret=$"] {
            time(unit, 800_000);
        }
        assert!(started.elapsed() < std::time::Duration::from_secs(60), "{:?}", started.elapsed());
    }

    #[test]
    fn 큰_입력에서도_글_길이에_비례해_끝난다() {
        let started = std::time::Instant::now();
        for unit in ["AKIA", "ghp_", "github_pat_", "xoxb-", "ask-", "sk-", "sk_test_", "AIza", "eyJ", "eyJ-", "npm_", "glpat-", "xBearer ", "xauthorization: Basic "] {
            redact(&unit.repeat(200_000 / unit.len()));
        }
        redact(&format!("{}.{}.x", "eyJ".repeat(30_000), "eyJ".repeat(30_000)));
        assert!(started.elapsed() < std::time::Duration::from_secs(20), "{:?}", started.elapsed());
    }
}
