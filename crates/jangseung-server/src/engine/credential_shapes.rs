//! 값의 모양이 뚜렷한 자격 증명을 가린다. Node의 `packages/sandbox/src/credential-shapes.ts`를 같은 순서·같은 범위로 옮겼다.
//! 터미널 활동 기록과 화면 저장(`terminal_activity`)이 쓴다. 글 길이에 비례하는 시간에 끝난다

use std::sync::OnceLock;

use regex::Regex;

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
pub(super) fn redact_early(value: &str) -> String {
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
pub(super) fn redact_late(value: &str) -> String {
    late_shapes().iter().fold(value.to_owned(), |result, shape| cover_shape(&result, shape))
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
    fn 큰_입력에서도_글_길이에_비례해_끝난다() {
        let started = std::time::Instant::now();
        for unit in ["AKIA", "ghp_", "github_pat_", "xoxb-", "ask-", "sk-", "sk_test_", "AIza", "eyJ", "eyJ-", "npm_", "glpat-", "xBearer ", "xauthorization: Basic "] {
            redact(&unit.repeat(200_000 / unit.len()));
        }
        redact(&format!("{}.{}.x", "eyJ".repeat(30_000), "eyJ".repeat(30_000)));
        assert!(started.elapsed() < std::time::Duration::from_secs(20), "{:?}", started.elapsed());
    }
}
