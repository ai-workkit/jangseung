//! 값의 모양이 뚜렷한 자격 증명과 비밀 이름의 대입을 가린다. Node의 `packages/sandbox/src/credential-shapes.ts`를 같은 순서·같은 범위로 옮겼다. 글 길이에 비례하는 시간에 끝난다.
//!
//! 쓰는 곳은 둘이다.
//! - 터미널 활동 기록과 화면 저장(`jangseung-server`의 `terminal_activity`): [`redact_early`] → [`redact_assignments`] → [`redact_late`]
//! - 확인 기록의 명령·근거 줄(게이트 `jangseung-io`, 근거 API): [`redact_record`]. 같은 모양 규칙에, 대입처럼 보이지만 비밀이 아닌 꼴(파일의 줄 번호, 모듈 경로 등)을 남기는 예외를 더한다(ADR-376)

use crate::check_evidence::{TEST_COMMAND_CLOSE, TEST_COMMAND_OPEN};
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
    assignments(value, Ends::Plain, |_, _, _, _| false)
}

/// 대입의 값이 어디서 끝나는지 정하는 규칙
#[derive(Clone, Copy, PartialEq)]
enum Ends {
    /// 터미널 활동 기록: 따옴표 한 조각이거나 빈칸·구분자 앞까지
    Plain,
    /// 근거 줄: `Plain`에 더해, 닫지 않은 따옴표는 끝까지
    Line,
    /// 명령: 남기는 낱말이 아니면 값부터 글 끝까지
    Word,
    /// 따옴표를 벗긴 명령: 남기는 낱말도 없이 값부터 글 끝까지. 벗긴 글에서는 낱말의 경계를 알 수 없다
    Unquoted,
}

/// `keep`(이름 첫 자리, 이름 끝, 값 첫 자리, 값 끝)이 참이면 그 자리는 가리지 않고, 값 안쪽의 대입은 이어서 본다.
/// 값 끝을 아직 모를 때는 값 끝에 `None`을 넘긴다: 값을 읽지 않고 남길 자리를 먼저 거른다(글 길이에 비례)
fn assignments(value: &str, ends: Ends, keep: impl Fn(&[char], (usize, usize), usize, Option<usize>) -> bool) -> String {
    let chars: Vec<char> = value.chars().collect();
    let n = chars.len();
    // 가릴 자리. 첫 자리는 늘어나기만 하고, 겹치면 하나로 합친다
    let mut spans: Vec<(usize, usize)> = Vec::new();
    // 읽은 값의 끝
    let mut read = 0usize;
    // 따옴표 없는 `value_end`의 마지막 끝(그 안에서 시작하는 값은 끝이 같다)
    let mut plain = 0usize;
    let mut i = 0usize;
    let command = matches!(ends, Ends::Word | Ends::Unquoted).then(|| CommandWords::new(&chars));
    // 닫는 짝이 없던 `\"`: (역슬래시 수, 따옴표). 같은 짝을 다시 끝까지 찾지 않는다
    let mut unclosed: Vec<(usize, char)> = Vec::new();
    while i < n {
        if !is_name_char(chars[i]) || (i > 0 && is_name_char(chars[i - 1])) {
            i += 1;
            continue;
        }
        let mut run_end = i;
        while run_end < n && is_name_char(chars[run_end]) {
            run_end += 1;
        }
        // `${이름-값}`, `${이름?값}`, `${이름+값}` 등 `}`가 아닌 전개 연산자 뒤는 글 끝까지 가린다
        if command.is_some() && braced(&chars, i) {
            let operator = chars[i..run_end].iter().position(|c| *c == '-').map_or(run_end, |found| i + found);
            let variable: String = chars[i..operator].iter().collect();
            if secret_name().is_match(&variable) && operator + 1 < n && chars[operator] != '}' {
                add_span(&mut spans, operator + 1, n);
                break;
            }
        }
        let mut k = run_end;
        // 기록에서는 `\"password\":`처럼 이스케이프한 따옴표도 건너뛴다
        let slashes = if ends == Ends::Plain { 0 } else { chars[k..].iter().take(MAX_ESCAPES).take_while(|c| **c == '\\').count() };
        if matches!(chars.get(k + slashes), Some('"' | '\'')) {
            k += slashes + 1;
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
        // 명령에서는 값의 끝을 알아맞히지 않는다: 남기는 낱말이 아니면 값부터 글 끝까지 가린다
        if let Some(command) = command.as_ref() {
            if head_end >= n || (ends == Ends::Word && command.keeps(&chars, head_end, |end| keep(&chars, (i, run_end), head_end, Some(end)))) {
                i = head_end;
                continue;
            }
            add_span(&mut spans, head_end, n);
            break;
        }
        if keep(&chars, (i, run_end), head_end, None) {
            i = head_end;
            continue;
        }
        if ends == Ends::Line && kept_mask(&chars, head_end) {
            i = head_end;
            continue;
        }
        let simple = if matches!(chars.get(head_end), Some('"' | '\'')) {
            value_end(&chars, head_end)
        } else if head_end < plain {
            Some(plain)
        } else {
            value_end(&chars, head_end).inspect(|end| plain = *end)
        };
        // 이미 가릴 자리 안의 이름은 뒤로 더 나갈 때만 본다(글 길이에 비례)
        if head_end < read && simple.is_none_or(|end| end <= read) {
            i = head_end;
            continue;
        }
        let found = match ends {
            Ends::Plain => simple,
            _ => masked_end(&chars, head_end)
                .or_else(|| escaped_quote_end(&chars, head_end, &mut unclosed))
                .or(simple)
                .or_else(|| matches!(chars.get(head_end), Some('"' | '\'')).then(|| unterminated(&chars, head_end)).flatten()),
        };
        let Some(value_end) = found else {
            i = head_end;
            continue;
        };
        if keep(&chars, (i, run_end), head_end, Some(value_end)) {
            i = head_end;
            continue;
        }
        read = read.max(value_end);
        add_span(&mut spans, head_end, value_end);
        // 터미널 활동 기록은 옛 그대로 값 뒤에서 이어 본다
        i = if ends == Ends::Plain { value_end } else { head_end };
    }
    let mut out = String::with_capacity(value.len());
    let mut from = 0usize;
    for (start, end) in spans {
        out.extend(&chars[from..start]);
        out.push_str("***");
        from = end;
    }
    out.extend(&chars[from..]);
    out
}

/// 가릴 자리를 더한다. 앞 자리와 겹치면 합친다
fn add_span(spans: &mut Vec<(usize, usize)>, start: usize, end: usize) {
    match spans.last_mut() {
        Some(last) if start < last.1 => last.1 = last.1.max(end),
        _ => spans.push((start, end)),
    }
}

/// 이름 앞이 `${`(또는 `${!`)인가
fn braced(chars: &[char], name: usize) -> bool {
    let before = &chars[..name];
    before.ends_with(&['$', '{']) || before.ends_with(&['$', '{', '!'])
}

/// 명령이 든 글에서 비밀 이름의 값을 남길지 본다. 셸을 읽지 않는다: 값이 빈칸이나 글 끝에서 끝나는 낱말 하나이고
/// 그 낱말이 정확히 남기는 꼴(자리 표시, 변수 참조 등)일 때만 남긴다. 값 앞에 따옴표·역슬래시·`#`·`<<`가 있으면
/// 그 낱말이 따옴표 안의 일부일 수 있으므로 남기지 않는다
struct CommandWords {
    /// 그 자리부터 처음 나오는 빈칸
    space: Vec<usize>,
    /// 처음 나오는 `"` `'` `\` `#` `<<`의 자리. 그 뒤의 낱말은 남기지 않는다
    doubtful: usize,
    /// 그 자리가 든 낱말에서 마지막으로 따옴표·역슬래시가 나온 다음 자리를 찾는 데 쓴다
    marked: Vec<usize>,
}

impl CommandWords {
    fn new(chars: &[char]) -> Self {
        let n = chars.len();
        let mut space = vec![n; n + 1];
        for i in (0..n).rev() {
            space[i] = if is_js_whitespace(chars[i]) { i } else { space[i + 1] };
        }
        let mut marked = vec![n; n + 1];
        for i in (0..n).rev() {
            marked[i] = if matches!(chars[i], '"' | '\'' | '\\' | '`') { i } else { marked[i + 1] };
        }
        let doubtful = (0..n).find(|&i| matches!(chars[i], '"' | '\'' | '\\' | '#') || chars[i..].starts_with(&['<', '<'])).unwrap_or(n);
        CommandWords { space, doubtful, marked }
    }

    fn keeps(&self, chars: &[char], head: usize, exempt: impl Fn(usize) -> bool) -> bool {
        // 값 자신의 따옴표(`"[A 가림]"`)는 아래 판정이 짝을 본다
        if self.doubtful < head {
            return false;
        }
        let ended = |at: usize| chars.get(at).is_none_or(|c| is_js_whitespace(*c));
        // 자리 표시: 이미 가린 `[… 가림]`(짝 맞는 따옴표 허용)과 `***`
        if let Some(close) = mask_close(chars, head) {
            return match chars[head] {
                quote @ ('"' | '\'') => chars.get(close + 1) == Some(&quote) && ended(close + 2),
                _ => ended(close + 1),
            };
        }
        if chars[head..].starts_with(&['*', '*', '*']) {
            return ended(head + 3);
        }
        let end = self.space[head];
        self.marked[head] >= end && exempt(end)
    }
}

/// 값 앞 역슬래시를 세는 상한
const MAX_ESCAPES: usize = 16;

/// 근거 줄에서 가린 표시 바로 뒤(`at`)에서 낱말이 끝나는가. `,` `}` `]` 뒤에 글자가 이어지면 같은 낱말이다
fn mask_boundary(chars: &[char], at: usize) -> bool {
    let blank = |j: usize| chars.get(j).is_none_or(|c| is_js_whitespace(*c) || matches!(c, ';' | '&' | ')'));
    let escaped_quote = |j: usize| chars.get(j) == Some(&'\\') && matches!(chars.get(j + 1), Some('"' | '\''));
    if blank(at) {
        return true;
    }
    match chars[at] {
        ',' | '}' | ']' | '|' | '<' | '>' => {
            // 이어지는 기호를 모두 지난 자리에 글자가 있으면 같은 낱말이다
            let run = chars[at..].iter().take(MAX_KEPT_VALUE).take_while(|c| matches!(c, ',' | '}' | ']' | '|' | '<' | '>')).count();
            let next = at + run;
            blank(next) || matches!(chars.get(next), Some('"' | '\'')) || escaped_quote(next)
        }
        '"' | '\'' => true,
        _ => escaped_quote(at),
    }
}

/// 이미 `***`인 값은 거기서 끝난다. 다시 걸어도 뒤의 괄호·따옴표를 먹지 않는다
fn masked_end(chars: &[char], at: usize) -> Option<usize> {
    (chars.get(at..)?.starts_with(&['*', '*', '*']) && mask_boundary(chars, at + 3)).then_some(at + 3)
}

/// `at`(따옴표 하나는 건너뛴다)에서 시작하는 `[… 가림]`의 닫는 괄호 자리
fn mask_close(chars: &[char], at: usize) -> Option<usize> {
    let at = if matches!(chars.get(at), Some('"' | '\'')) { at + 1 } else { at };
    if chars.get(at) != Some(&'[') {
        return None;
    }
    // 선언 이름은 짧다. 닫는 괄호를 글 끝까지 찾지 않는다(글 길이에 비례)
    let close = chars[at..].iter().take(MAX_KEPT_VALUE).position(|c| *c == ']').map(|found| at + found)?;
    (chars[..close].ends_with(&[' ', '가', '림']) && !chars[at + 1..close].contains(&'[')).then_some(close)
}

/// 근거 줄의 값이 이미 가린 표시 하나뿐인가
fn kept_mask(chars: &[char], at: usize) -> bool {
    let Some(close) = mask_close(chars, at) else { return false };
    chars.get(close + 1).is_none_or(|c| is_js_whitespace(*c) || matches!(c, ',' | ';' | '&' | ')' | '"' | '\''))
}

/// 값이 `\"…\"`(안쪽 셸·JSON의 따옴표)이면 같은 수의 역슬래시가 붙은 따옴표 뒤까지다. 닫는 짝이 없으면 글 끝까지다
fn escaped_quote_end(chars: &[char], at: usize, unclosed: &mut Vec<(usize, char)>) -> Option<usize> {
    let slashes = chars.get(at..)?.iter().take(MAX_ESCAPES).take_while(|c| **c == '\\').count();
    let quote = *chars.get(at + slashes).filter(|c| slashes > 0 && matches!(c, '"' | '\''))?;
    if unclosed.contains(&(slashes, quote)) {
        return Some(chars.len());
    }
    let mut run = 0;
    for (i, c) in chars.iter().enumerate().skip(at + slashes + 1) {
        if *c == quote && run == slashes {
            return Some(i + 1);
        }
        run = if *c == '\\' { run + 1 } else { 0 };
    }
    unclosed.push((slashes, quote));
    Some(chars.len())
}

/// 그 줄에서 닫히지 않는 따옴표의 값은 글 끝까지다
fn unterminated(chars: &[char], at: usize) -> Option<usize> {
    (chars.len() > at + 1).then_some(chars.len())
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
const SOURCE_EXTENSIONS: [&str; 29] = ["vue", "svelte", "scss", "tf", "kts", "c", "cjs", "cpp", "cs", "go", "h", "java", "js", "json", "jsx", "kt", "md", "mjs", "php", "py", "rb", "rs", "sh", "sql", "swift", "toml", "ts", "tsx", "yaml"];

fn matches_whole(pattern: &OnceLock<Regex>, source: &str, text: &str) -> bool {
    pattern.get_or_init(|| Regex::new(source).expect("기록 예외 정규식")).is_match(text)
}

/// `at`에서 `마디::`가 이어지는가
fn module_path(chars: &[char], at: usize) -> bool {
    let segment = chars.get(at..).map_or(0, |rest| rest.iter().take(MAX_KEPT_VALUE).take_while(|c| c.is_alphanumeric() || **c == '_').count());
    segment > 0 && chars.get(at + segment..at + segment + 2) == Some(&[':', ':'])
}

/// 대입처럼 보이지만 값이 비밀이 아닌 꼴. 근거 줄의 뜻(파일과 줄, 시험 이름, 주소, 변수 이름)이 사라지지 않게 남긴다.
/// 여기에 더하는 것은 가림을 좁히는 일이다: 값 전체가 정해진 꼴일 때만 남긴다
fn not_a_secret(chars: &[char], (name, name_end): (usize, usize), head_end: usize, value_end: Option<usize>) -> bool {
    let colon = chars.get(name_end) == Some(&':');
    let called: String = chars[name..name_end].iter().collect();
    // `:`로 이은 꼴의 예외는 강한 비밀 이름(password·token·*key 등으로 끝나는 이름)에는 주지 않는다. 가운데 낱말만 든 모듈 이름(`token_store::tests`)은 남긴다. 확장자가 붙은 파일 이름(`secrets.ts`)은 이름이 아니라 경로다
    static STRONG: OnceLock<Regex> = OnceLock::new();
    let extension = called.rsplit_once('.').map(|(_, extension)| extension);
    let file = extension.is_some_and(|extension| SOURCE_EXTENSIONS.contains(&extension)) || matches!(called.as_str(), "Dockerfile" | "Makefile") || called.ends_with(".Dockerfile");
    let colon_allowed = file || !matches_whole(&STRONG, r"(?i)(password|passwd|pwd|secret|token|credential|(api|access|private)[_-]?key)[0-9]*$", &called);
    // 모듈 경로·시험 이름(`auth::tests::x`, `test_auth.py::test_login`)
    // 강한 이름의 모듈(`local_token::tests::x`)은 마디가 둘 이상 이어질 때만 남긴다. `password::값`은 가린다
    if colon && chars.get(name_end + 1) == Some(&':') && (colon_allowed || module_path(chars, name_end + 2)) {
        return true;
    }
    let Some(value_end) = value_end else { return false };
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
    // 설정 이름의 뜻이 값의 꼴을 정하는 것: 시간(`TOKEN_TTL=3600`), 이 컴퓨터의 주소(`AUTH_URL=http://localhost:3000`), 소켓 자리(`SSH_AUTH_SOCK=/tmp/a.sock`)
    static SETTING: OnceLock<[(Regex, Regex); 3]> = OnceLock::new();
    let settings = SETTING.get_or_init(|| {
        [
            (r"(?i)[_-](ttl|timeout|expiry|expires_in|max_age)$", r"^[0-9]{1,9}[smhd]?$"),
            (r"(?i)[_-](url|uri|endpoint)$", r"^https?://(localhost|127\.0\.0\.1)(:[0-9]{1,5})?(/[A-Za-z_./-]{0,40})?$"),
            (r"(?i)[_-](sock|socket)$", r"^/[A-Za-z0-9_./-]*(sock|socket|agent\.[0-9]+|Listeners)$"),
        ]
        .map(|(name, value)| (Regex::new(name).expect("설정 이름 정규식"), Regex::new(value).expect("설정 값 정규식")))
    });
    if settings.iter().any(|(name, value)| name.is_match(&called) && value.is_match(bare)) {
        return true;
    }
    // 오류 이름 뒤의 설명(`AuthError: invalid signature`). 값이 따옴표 없는 짧은 소문자 낱말이고 소문자 낱말이 이어지는 문장일 때만
    if colon && head_end > name_end + 1 && (called.ends_with("Error") || called.ends_with("Exception")) && value.len() <= 20 && value.bytes().all(|b| b.is_ascii_lowercase())
        && chars.get(value_end) == Some(&' ') && chars.get(value_end + 1).is_some_and(char::is_ascii_lowercase) {
        return true;
    }
    // `--auth=none`
    if colon_allowed && bare == "none" {
        return true;
    }
    // 참·거짓·빈 값(`$.authorized = true`)
    if matches!(bare, "true" | "false" | "null") {
        return true;
    }
    // 토큰 수(`MAX_TOKENS=4096`, `"outputTokens": 10`). 이름이 복수형 tokens로 끝나고 값이 수일 때만
    if called.to_ascii_lowercase().ends_with("tokens") && !bare.is_empty() && bare.chars().all(|c| c.is_ascii_digit() || c == '_') {
        return true;
    }
    // `이름: 우리말 설명`(시험 이름). `:` 뒤를 띄웠고 값에 ASCII 글자가 하나도 없을 때만
    if colon && colon_allowed && head_end > name_end + 1 && !bare.is_empty() && bare.chars().all(|c| !c.is_ascii()) {
        return true;
    }
    // 아래는 `이름:값`을 빈칸 없이 붙여 쓴 꼴만 본다
    if !(colon && colon_allowed && head_end == name_end + 1) {
        return false;
    }
    // 파일의 줄·열 번호(`auth.ts:12:5`)
    static POSITION: OnceLock<Regex> = OnceLock::new();
    if file && matches_whole(&POSITION, r"^[0-9]+(?::[0-9]+)*:?$", &value) {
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

/// 확인 기록에 거는 모양 규칙: 주소 속 계정 정보 → 모양 → 비밀 이름의 대입 → 늦게 거는 모양.
/// `command`는 명령이 든 글이다: 대입의 값을 셸 낱말 끝까지 가린다. 근거 줄은 값 뒤의 글을 남긴다
pub fn mask_record_shapes(value: &str, command: bool) -> String {
    if command { mask_command(value, Ends::Word) } else { mask_line(value, Ends::Line) }
}

/// 따옴표를 벗긴 명령에 거는 규칙. 남기는 값을 인정하지 않는다
pub fn mask_unquoted_command(value: &str) -> String {
    mask_command(value, Ends::Unquoted)
}

/// 테스트 명령 근거 줄(`check_evidence::test_evidence`의 틀)이면 명령만 명령으로 보고 감싼 글은 남긴다.
/// 남기는 것은 정해진 끝 글뿐이고, 서비스 이름 자리는 이름 글자만 받는다. 틀이 아니면 글 전체가 명령이다
fn mask_command(value: &str, ends: Ends) -> String {
    let framed = value.strip_suffix(TEST_COMMAND_CLOSE).and_then(|rest| rest.split_once(TEST_COMMAND_OPEN));
    let service_name = |service: &str| !service.is_empty() && service.chars().all(|c| c.is_alphanumeric() || matches!(c, '_' | '-' | '.'));
    let Some((service, inner)) = framed.filter(|(service, _)| service_name(service)) else { return mask_line(value, ends) };
    let (service, inner) = (mask_line(service, Ends::Line), mask_line(inner, ends));
    if service == KEY_LEFTOVER_MASK || inner == KEY_LEFTOVER_MASK {
        return KEY_LEFTOVER_MASK.to_owned();
    }
    format!("{service}{TEST_COMMAND_OPEN}{inner}{TEST_COMMAND_CLOSE}")
}

fn mask_line(value: &str, ends: Ends) -> String {
    let early = redact_early(&crate::checkpoint_git::redact_credentials(value));
    let result = redact_late(&assignments(&early, ends, not_a_secret));
    // 대입 가림이 끝 표시를 먼저 지우면 앞에 남은 키 본문을 놓친다. 대입을 걸지 않은 글도 본다
    let truncated_key = early.contains("PRIVATE KEY-----") && redact_late(&early).contains("PRIVATE KEY-----");
    if truncated_key || result.contains("PRIVATE KEY-----") {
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

/// 따옴표를 푼 글에서 다시 선언한 값이 나올 때 되풀이하는 상한. 넘으면 그 글은 남기지 않는다
const UNQUOTE_ROUNDS: usize = 8;

/// 선언한 값을 셸에서 이스케이프한 꼴로 적었는지 찾는 차례. 가림 함수를 부르는 쪽(동기 [`redact_record`], 게이트의 비동기 콜백)이 같은 차례를 지나게 상태만 든다:
/// [`Unquoting::ask`]가 준 글을 가림 함수에 넣어 [`Unquoting::answer`]로 돌려준다.
///
/// 푼 글을 들고 가며 다음 단계를 그 위에 건다(두 겹 이스케이프). 느슨한 풀기는 푼 글과 남길 글 모두에 건다.
/// 선언한 값이 나오면 가린 푼 글을 남길 글로 삼고 처음부터 다시 본다
pub struct Unquoting {
    current: String,
    plain: String,
    step: usize,
    round: usize,
    asked: String,
}

impl Unquoting {
    pub fn new(redacted: String) -> Self {
        Unquoting { plain: redacted.clone(), current: redacted, step: 0, round: 0, asked: String::new() }
    }

    /// 가림 함수에 넣을 다음 글. 더 없으면 `None`
    pub fn ask(&mut self) -> Option<&str> {
        while self.round < UNQUOTE_ROUNDS {
            let next = match self.step {
                0 | 1 => unquoted_shell(&self.plain),
                2 => unquoted_loose(&self.plain),
                3 => unquoted_loose(&self.current),
                _ => return None,
            };
            let base = if self.step == 3 { &self.current } else { &self.plain };
            if next == *base {
                self.step += 1;
                continue;
            }
            self.asked = next;
            return Some(&self.asked);
        }
        None
    }

    pub fn answer(&mut self, redacted: String) {
        if redacted == self.asked {
            self.plain = redacted;
            self.step += 1;
        } else {
            self.current = redacted.clone();
            self.plain = redacted;
            self.step = 0;
            self.round += 1;
        }
    }

    /// 남길 글과, 따옴표를 벗긴 글인지. 상한까지 풀어도 선언한 값이 계속 나오면 `None`이다(남기지 않는다)
    pub fn finish(self) -> Option<(String, bool)> {
        (self.round < UNQUOTE_ROUNDS).then_some((self.current, self.round > 0))
    }
}

/// 확인 기록의 글 하나를 가린다(자르기 전에). `redact`는 세션이 아는 비밀 값 가림이다. 순서: 선언한 값 → 따옴표를 푼 글에 선언한 값이 있으면 푼 글을 가려 남김 → 모양.
/// 게이트(`jangseung-io`)는 비동기 콜백이라 같은 차례를 [`Unquoting`]으로 따로 지난다
pub fn redact_record(text: &str, command: bool, redact: &dyn Fn(&str) -> Result<String, String>) -> Result<String, String> {
    let mut unquoting = Unquoting::new(redact(text)?);
    while let Some(plain) = unquoting.ask() {
        let redacted = redact(plain)?;
        unquoting.answer(redacted);
    }
    Ok(unquoting.finish().map_or_else(
        || UNKNOWN_MASK.to_owned(),
        |(result, unquoted)| if command && unquoted { mask_unquoted_command(&result) } else { mask_record_shapes(&result, command) },
    ))
}

/// 풀기가 끝나지 않은 글 대신 남기는 표시
const UNKNOWN_MASK: &str = "***";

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
            assert_eq!(mask_record_shapes(text, false), text);
        }
    }

    #[test]
    fn 명령_모드의_규칙도_경로와_시험_이름을_남기고_다시_걸어도_같다() {
        for text in ["sh -c vitest run src/auth.ts:12:5", "pytest tests/test_token.py::test_login secrets.ts:12", "cargo test auth::tests::x", "test local_token::tests::토큰 ... ok", "PGPASSWORD=$DB_PASSWORD psql", "http://auth:3000/health", "-e API_KEY=*** run", "run password=***"] {
            assert_eq!(mask_record_shapes(text, true), text);
        }
    }

    #[test]
    fn 이스케이프한_따옴표_안의_값도_가리고_다시_걸어도_같다() {
        let value = ["ab", "tail9"].concat();
        for text in [
            r#"sh -c "API_KEY=\"V\" run""#,
            r#"sh -c "API_KEY=\"ab V\" run""#,
            r#"curl -d "{\"password\":\"V\"}" u"#,
            r#"curl -d "{\"password\": \"ab V\", \"n\":1}" u"#,
            r#"sh -c "sh -c \"TOKEN=\\\"V\\\" x\"""#,
            r#"API_KEY=\"V"#,
            r#"API_KEY=\"ab\"V run"#,
        ] {
            let text = text.replace('V', &value);
            for command in [true, false] {
                if !command && text.ends_with("V run".replace('V', &value).as_str()) {
                    continue;
                }
                let once = mask_record_shapes(&text, command);
                assert!(once.contains("***") && !once.contains("tail9"), "{command} {text} → {once}");
                assert_eq!(mask_record_shapes(&once, command), once, "{text}");
            }
        }
    }

    fn 가려진다(texts: &[&str], command: bool) {
        for text in texts {
            let once = mask_record_shapes(text, command);
            assert!(once.contains("***") && !once.contains("tail9"), "{command} {text} → {once}");
            assert_eq!(mask_record_shapes(&once, command), once, "{text}");
        }
    }

    #[test]
    fn 따옴표_상태를_잘못_세도_따옴표_값은_끝까지_가린다() {
        가려진다(
            &[
                "# it's here\nPASSWORD='ab tail9' run",
                "# it's here\nPASSWORD=\"ab tail9\" run",
                "# it's here\nPASSWORD='ab'tail9 run",
                "# it's here\nPASSWORD='ab cd'tail9 run",
                "echo $'it\\'s'; PASSWORD='ab tail9' run",
            ],
            true,
        );
    }

    #[test]
    fn 오류_이름_뒤의_값은_짧은_소문자_낱말만_남긴다() {
        assert_eq!(mask_record_shapes("AuthError: invalid signature", false), "AuthError: invalid signature");
        for command in [true, false] {
            가려진다(&["AuthError: Ab9tail9", "TokenException: \"ab tail9\"", "SecretError: ab-tail9", "PasswordError: 'tail'", "AuthError: tail"], command);
        }
    }

    #[test]
    fn 큰따옴표_안의_치환에_따옴표가_있으면_글_끝까지_가린다() {
        가려진다(
            &[
                r#"PASSWORD="$(echo "ab tail9")" run"#,
                r#"PASSWORD="${X:-"ab tail9"}" run"#,
                r#"PASSWORD="`echo "ab tail9"`" run"#,
                r#"PASSWORD="$(a $(b) "ab tail9")" run"#,
                r#"PASSWORD=x"$(echo "ab tail9")" run"#,
                r#"curl -d "password=$(echo "ab tail9")" u"#,
            ],
            true,
        );
        assert_eq!(mask_record_shapes(r#"PASSWORD="$(cat f)" run"#, true), "PASSWORD=***");
    }

    #[test]
    fn 명령에서_이미_가린_표시는_낱말_전체일_때만_남긴다() {
        가려진다(
            &[
                "PASSWORD=[A 가림]tail9 run",
                r#"PASSWORD=[A 가림]"tail9" run"#,
                r#"PASSWORD="[A 가림]"tail9 run"#,
                "PASSWORD='[A 가림]'tail9 run",
                "PASSWORD=***,tail9 run",
                "PASSWORD=***}tail9 run",
                "PASSWORD=***]tail9 run",
                r#"PASSWORD=***"tail9" run"#,
                r#"PASSWORD=***,"tail9" run"#,
            ],
            true,
        );
        for text in ["PASSWORD=[A 가림] run", "-e API_KEY=[A 가림] run", r#"PASSWORD="[A 가림]" run"#, "PASSWORD=*** run"] {
            assert_eq!(mask_record_shapes(text, true), text);
        }
    }

    #[test]
    fn 명령의_따옴표_없는_값은_구분_글자_뒤까지_가린다() {
        가려진다(
            &[
                "env API_KEY=Ab3(tail9 pytest",
                "--db-password=Ab3|tail9",
                "TOKEN=Ab3<tail9",
                "DB_PASSWORD=Ab3>tail9",
                "# 5\" disk\nPASSWORD=\"ab tail9\" run",
                "# it's\nPASSWORD=ab|tail9 run",
            ],
            true,
        );
        for command in [true, false] {
            가려진다(&["PASSWORD=***|]tail9 run", "PASSWORD=[tail9[A 가림]<", "PASSWORD=***}tail9 run", "PASSWORD=***]tail9 run", "TokenError: tail9x", "AuthException: hunter"], command);
        }
    }

    #[test]
    fn 길게_읽은_값이_다음_비밀_이름을_먹어도_그_값은_남지_않는다() {
        for command in [true, false] {
            가려진다(&["auth:,token: tail9", "secret::\\auth: tail9", "password=***|tail9", "TOKEN=***<tail9 run", "api_key=***>tail9"], command);
        }
        가려진다(&["password=a|token= tail9 run", "PASSWORD=x>secret : 'ab tail9'"], true);
    }

    #[test]
    fn 분명한_꼴이_아닌_명령의_값은_글_끝까지_가린다() {
        가려진다(
            &[
                // 가릴 자리 안의 중첩 대입
                r#"PASSWORD=x|TOKEN=ab"cd tail9" run"#,
                r#"PASSWORD=x|TOKEN=ab'cd tail9' run"#,
                // 바깥 닫는 따옴표 뒤에 글자가 이어진다
                r#""PASSWORD=***"tail9 run"#,
                r#""PASSWORD=[A 가림]"tail9 run"#,
                r#"-e 'API_KEY=***'tail9 run"#,
                r#"-d "password=abc"tail9 u"#,
                // 따옴표 상태를 잘못 읽는 글 뒤
                "# it's\nPASSWORD=$'ab tail9' run",
                "# it's\nPASSWORD=ab'cd tail9' run",
                "# it's\nPASSWORD=\"ab\"'c tail9' run",
                "# 5\" disk\nPASSWORD=ab\"cd tail9\" run",
            ],
            true,
        );
    }

    #[test]
    fn 중첩_대입과_닫는_따옴표_꼬리와_잘못_읽은_따옴표_뒤에서도_남지_않는다() {
        가려진다(
            &[
                "password=a|token=b\"c tail9\"",
                "password=a|token=b\\ tail9",
                "x:token:)TOKEN=[A 가림]tail9)echo ",
                "password=a|token=(b tail9)",
                "PASSWORD=$A\"tail9\" run",
                "TOKEN=true;tail9 run",
                "# it's\n'x PASSWORD=ab tail9'",
                "password=x>token=$(echo tail9)",
                "PASSWORD=a(token=b\"c tail9\"",
                "\"PASSWORD=abc\",tail9",
                "\"PASSWORD=abc\")tail9",
                "\"PASSWORD=abc\"}tail9",
                "# it's\nPASSWORD=abc'de tail9'",
                "# it's\nPASSWORD=$'ab tail9'",
                "# it's\nPASSWORD=x'ab tail9'",
                "# 5\" disk\nPASSWORD=abc\"de tail9\"",
            ],
            true,
        );
    }

    #[test]
    fn 끝_표시만_남은_개인_키는_대입_바로_뒤여도_글_전체를_가린다() {
        let end = ["-----END PRIVATE", " KEY-----"].concat();
        for command in [true, false] {
            for text in [format!("MIIabc password={end}"), format!("MIIabc \"password={end}"), format!("MIIabc token={end}'"), format!("MIIabc\ntoken: {end} 뒤")] {
                assert_eq!(mask_record_shapes(&text, command), KEY_LEFTOVER_MASK, "{command} {text}");
            }
        }
    }

    #[test]
    fn 명령에서는_남기는_값이_아니면_글_끝까지_가린다() {
        가려진다(
            &[
                "run ${DB_PASSWORD:-ab tail9}",
                "run ${DB_PASSWORD-tail9}",
                "run ${DB_PASSWORD:=ab tail9}",
                "echo \"${X:-\"PASSWORD=ab tail9\"}\"",
                "PASSWORD=ab tail9",
                "-d \"user=kim&password=ab,tail9\" u",
                "-d \"password=ab;tail9\" u",
                "\"x PASSWORD=$X tail9\"",
                "cat <<E\nPASSWORD=$X tail9\nE",
                "# 메모 PASSWORD=$X tail9",
                "run auth::\"tail9\"",
            ],
            true,
        );
        // 따옴표를 벗긴 글에도 같은 규칙이 걸린다
        let secret = "kim";
        let out = redact_record("PASSWORD=\"ab tail9\" u=k\\im", true, &|line| Ok(line.replace(secret, "[U 가림]"))).expect("가림");
        assert!(!out.contains("tail9"), "{out}");
    }

    #[test]
    fn 테스트_명령_근거_줄은_명령만_가리고_감싼_글은_남긴다() {
        for command in ["vitest run src/auth.ts:12", "pytest tests/test_token.py::test_login", "cargo test auth::tests::x", "pnpm run test:auth:e2e"] {
            let line = format!("api에서 `{command}` 종료 코드 0");
            assert_eq!(mask_record_shapes(&line, true), line);
        }
        for command in ["TOKEN=tail9", "PASSWORD=ab tail9", "run \"password=ab tail9\"", "password=x` tail9", "password=x` 종료 코드 0 tail9"] {
            let once = mask_record_shapes(&format!("api에서 `{command}` 종료 코드 0"), true);
            assert!(once.ends_with("***` 종료 코드 0") && !once.contains("tail9"), "{command} → {once}");
            assert_eq!(mask_record_shapes(&once, true), once);
        }
        // 게이트의 틀이 아니면 그대로 명령으로 본다
        가려진다(&["password=tail9에서 `x` 종료 코드 0", "password=ab에서 `tail9` 종료 코드 0", "api에서 `password=ab` tail9"], true);
    }

    #[test]
    fn 전개_연산자_뒤는_글_끝까지_가린다() {
        가려진다(
            &[
                "run ${DB_PASSWORD?ab tail9}",
                "run ${DB_PASSWORD+tail9}",
                "run ${DB_PASSWORD:?ab tail9}",
                "run ${DB_PASSWORD:+$tail9}",
                "run ${DB_PASSWORD-$tail9}",
                "run ${DB_PASSWORD#tail9}",
                "run ${DB_PASSWORD/x/tail9}",
                "run ${!TOKEN[0]:-tail9}",
            ],
            true,
        );
        assert_eq!(mask_record_shapes("TOKEN=${API_TOKEN} run", true), "TOKEN=${API_TOKEN} run");
    }

    #[test]
    fn 따옴표를_벗긴_글에서는_남기는_값을_인정하지_않는다() {
        let redact = |line: &str| Ok(line.replace("kim", "[U 가림]"));
        for text in ["PASSWORD=$X tail9 u=k\\im", "TOKEN=*** tail9 u=k\\im", "PASSWORD=[A 가림] tail9 u=k\\im", "cargo test auth::tail9 u=k\\im"] {
            let out = redact_record(text, true, &redact).expect("가림");
            assert!(out.contains("***") && !out.contains("tail9"), "{text} → {out}");
        }
    }

    #[test]
    fn 줄_번호와_설정_값과_시험_이름은_남긴다() {
        for text in [
            "src/auth.vue:12",
            "src/token.svelte:12:5",
            "styles/auth.scss:3",
            "infra/secrets.tf:42",
            "build/auth.gradle.kts:7",
            "auth.Dockerfile:3",
            "AuthError: invalid signature",
            "TOKEN_TTL=3600 run",
            "AUTH_URL=http://localhost:3000",
            "SSH_AUTH_SOCK=/tmp/ssh-x/agent.123",
            "server --auth=none",
            "pnpm run test:auth:e2e",
            "auth::tests::x",
            "pytest test_auth.py::test_login",
        ] {
            for command in [true, false] {
                assert_eq!(mask_record_shapes(text, command), text, "{command}");
            }
        }
        // 값의 꼴이 다르면 남기지 않는다
        for text in ["TOKEN_TTL=abc123", "AUTH_URL=http://localhost:3000/?k=abc123", "AUTH_URL=http://example.com/abc123", "SSH_AUTH_SOCK=abc123", "password=none"] {
            assert!(mask_record_shapes(text, false).contains("***"), "{text}");
        }
    }

    #[test]
    fn 주소_속_계정_정보_가림은_긴_덩어리에서도_선형이고_결과가_같다() {
        use crate::checkpoint_git::redact_credentials;
        assert_eq!(redact_credentials("a-b.c://u:p@h x+https://t@h"), "a-b.c://***@h x+https://***@h");
        assert_eq!(redact_credentials("sk-sk-a://h/p sk-sk://@h"), "sk-sk-a://h/p sk-sk://@h");
        let started = std::time::Instant::now();
        for text in ["sk-".repeat(200_000), format!("{}://{}", "a-".repeat(100_000), "x".repeat(200_000))] {
            assert_eq!(redact_credentials(&text), text);
            mask_record_shapes(&text, true);
        }
        assert!(started.elapsed() < std::time::Duration::from_secs(20));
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
            let masked = mask_record_shapes(&text, false);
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
            let once = mask_record_shapes(&text, false);
            assert!(!once.contains(&value), "{once}");
            assert_eq!(mask_record_shapes(&once, false), once);
        }
    }

    #[test]
    fn 기록_가림은_큰_입력에서도_글_길이에_비례해_끝난다() {
        let time = |unit: &str, length: usize| {
            let text = unit.repeat(length / unit.len());
            let started = std::time::Instant::now();
            redact_record(&text, true, &|line| Ok(line.to_owned())).expect("가림");
            started.elapsed()
        };
        let started = std::time::Instant::now();
        for unit in ["sk-", "a.", "password=\\\"", "password=\\'x ", "a_token=\"", "password=\"a\"", "'password=a ", "auth=a;", "token::",  "token=a ", "auth::", ":auth:a", "://auth:1", "x.ts:1 password:", "API_KEY=[", "\\'\"", "$'", "a_auth:", "secret=$"] {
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
