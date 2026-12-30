/**
 * 값의 모양이 뚜렷한 자격 증명과 비밀 이름의 대입을 가린다. 세션이 아는 비밀 값 가림(`Redactor`)으로는 모르는 값을 위한 것이다.
 * 스튜디오의 활동 기록·터미널 화면 저장(studio terminal-activity)과 desk 메모(cli desk/notes)가 같은 규칙을 쓴다.
 * 자르기 전에, 글 전체에 건다
 */

/** 접두 뒤에 이어지는 같은 글자 무리의 끝과, 좁은 조건에 쓰는 요약. 한 무리는 한 번만 읽는다 */
interface Run {
  end: number;
  /** 무리 안에서 마지막으로 나온 숫자·대문자·소문자의 자리(없으면 -1) */
  digit: number;
  upper: number;
  lower: number;
  /** 무작위 값으로 보이는(32자 이상, 대소문자와 숫자 둘 이상) 마지막 영숫자 조각의 시작(없으면 -1) */
  random: number;
}

interface Shape {
  /** 접두 */
  head: string;
  /** 접두 뒤에 이어지는 글자 무리 */
  tail: string;
  min: number;
  /** 길이가 정해진 값 */
  length?: number;
  /** 접두 앞 글자가 여기에 맞으면 narrow까지 맞아야 가린다(평범한 낱말 안의 접두) */
  inside?: RegExp;
  narrow?: (run: Run, from: number, text: string) => boolean;
  /** 무리 바로 뒤에 이 글자가 있으면 값이 아니다 */
  not?: string;
}

const LETTER = /[A-Za-z]/;
const WORD = /\w/;
const WIDE = 'A-Za-z0-9_-';
const ALNUM = 'A-Za-z0-9';

/** 뒤 토큰 종류를 이름에 담은 sk-ant 접두(api03·oat01 꼴) */
const ANT_KIND = /[a-z]{2,8}\d\d-/y;
const matchesAt = (pattern: RegExp, text: string, at: number): boolean => {
  pattern.lastIndex = at;
  return pattern.test(text);
};

const skNarrow: NonNullable<Shape['narrow']> = (run, from, text) => (text.startsWith('ant-', from) && matchesAt(ANT_KIND, text, from + 4)) || run.random >= from;
const mixed: NonNullable<Shape['narrow']> = (run, from) => run.digit >= from && run.upper >= from;
const sk = (min: number): Shape => ({ head: 'sk-', tail: WIDE, min, inside: LETTER, narrow: skNarrow });

const SHAPES: readonly Shape[] = [
  { head: 'AKIA', tail: '0-9A-Z', min: 16, length: 16 },
  { head: 'gh[pousr]_', tail: ALNUM, min: 20 },
  { head: 'github_pat_', tail: 'A-Za-z0-9_', min: 20 },
  { head: 'xox[baprs]-', tail: 'A-Za-z0-9-', min: 10 },
  sk(16),
  { head: 'sk_(?:live|test)_', tail: ALNUM, min: 12, inside: LETTER, narrow: (run, from) => run.end - from >= 24 && mixed(run, from, '') && run.lower >= from },
  { head: 'AIza', tail: WIDE, min: 30 },
];

/** 대입 가림 뒤에 건다. 먼저 걸면 토큰에 붙은 이름까지 먹어 대입 규칙이 값을 놓칠 수 있다 */
const LATE_SHAPES: readonly Shape[] = [
  { head: 'npm_', tail: ALNUM, min: 30, inside: LETTER, narrow: (run, from) => run.digit >= from },
  { head: 'glpat-', tail: WIDE, min: 20 },
];

/** 앞부분만 남은 토큰(서버나 CLI가 줄을 잘랐다). 접두가 뚜렷한 것만, 짧아도 가린다. 평범한 낱말 안에서는 더 길고 섞인 값만 */
const cut = (head: string, min = 4, tail = WIDE): Shape => ({ head, tail, min, inside: WORD, narrow: (run, from) => run.end - from >= 8 && mixed(run, from, '') });
const CUT_SHAPES: readonly Shape[] = [
  cut('gh[pousr]_'),
  cut('github_pat_'),
  { ...cut('sk-ant-'), narrow: (_run, from, text) => matchesAt(ANT_KIND, text, from) },
  cut('sk_(?:live|test)_'),
  cut('xox[baprs]-'),
  cut('AKIA'),
  cut('glpat-'),
  { ...cut('npm_', 8, ALNUM), not: '_' },
];

function readRun(text: string, from: number, tail: RegExp): Run {
  tail.lastIndex = from;
  tail.test(text);
  const run: Run = { end: tail.lastIndex, digit: -1, upper: -1, lower: -1, random: -1 };
  let start = from;
  let digits = 0;
  let upper = false;
  let lower = false;
  for (let at = from; at <= run.end; at++) {
    const code = at < run.end ? text.charCodeAt(at) : 0;
    if (code >= 48 && code <= 57) {
      run.digit = at;
      digits += 1;
    } else if (code >= 65 && code <= 90) {
      run.upper = at;
      upper = true;
    } else if (code >= 97 && code <= 122) {
      run.lower = at;
      lower = true;
    } else {
      if (at - start >= 32 && upper && lower && digits >= 2) run.random = start;
      start = at + 1;
      digits = 0;
      upper = lower = false;
    }
  }
  return run;
}

type Spans = Array<[number, number]>;

/** 한 모양의 범위를 찾는다. starts는 조각을 이은 글에서 조각이 시작하는 위치로, 낱말 경계처럼 본다. 글 길이에 비례한다 */
function shapeSpans(text: string, shape: Shape, starts?: ReadonlySet<number>): Spans {
  const head = new RegExp(shape.head, 'g');
  const tail = new RegExp(`[${shape.tail}]*`, 'y');
  const spans: Spans = [];
  let run: Run = { end: -1, digit: -1, upper: -1, lower: -1, random: -1 };
  for (let found = head.exec(text); found; found = head.exec(text)) {
    const at = found.index;
    const from = head.lastIndex;
    if (from > run.end) run = readRun(text, from, tail);
    const inside = shape.inside !== undefined && at > 0 && !starts?.has(at) && shape.inside.test(text[at - 1]!);
    if (run.end - from < shape.min || (shape.not !== undefined && text[run.end] === shape.not) || (inside && !shape.narrow!(run, from, text))) {
      head.lastIndex = at + 1;
      continue;
    }
    const to = shape.length === undefined ? run.end : from + shape.length;
    spans.push([at, to]);
    head.lastIndex = to;
  }
  return spans;
}

/** 점으로 나뉜 세 조각의 토큰(JWT). 낱말 안에서 시작하면 둘째 조각도 JSON 꼴이어야 한다 */
function jwtSpans(text: string, starts?: ReadonlySet<number>): Spans {
  const head = /eyJ/g;
  const part = /[A-Za-z0-9_-]*/y;
  const endOf = (from: number) => {
    part.lastIndex = from;
    part.test(text);
    return part.lastIndex;
  };
  const spans: Spans = [];
  let first = -1;
  /** 첫 조각 뒤 두 조각의 끝(모자라면 -1) */
  let rest = -1;
  for (let found = head.exec(text); found; found = head.exec(text)) {
    const at = found.index;
    const from = head.lastIndex;
    if (from > first) {
      first = endOf(from);
      rest = -1;
      if (text[first] === '.') {
        const second = endOf(first + 1);
        if (second - first - 1 >= 8 && text[second] === '.') {
          const third = endOf(second + 1);
          if (third - second - 1 >= 4) rest = third;
        }
      }
    }
    const inside = at > 0 && !starts?.has(at) && WORD.test(text[at - 1]!);
    if (rest < 0 || first - from < 8 || (inside && !text.startsWith('eyJ', first + 1))) {
      head.lastIndex = at + 1;
      continue;
    }
    spans.push([at, rest]);
    head.lastIndex = rest;
  }
  return spans;
}

/** 범위들을 바꿔 쓴다(범위는 앞에서부터이고 겹치지 않는다) */
function cover(text: string, spans: Spans, replacement: string): string {
  let out = '';
  let done = 0;
  for (const [from, to] of spans) {
    out += text.slice(done, from) + replacement;
    done = to;
  }
  return out + text.slice(done);
}

const coverShapes = (text: string, shapes: readonly Shape[]): string => shapes.reduce((result, shape) => cover(result, shapeSpans(result, shape), '***'), text);

/** 잘려서 앞부분만 남은 토큰을 가린다. redactCredentialShapes 뒤에 건다 */
export function redactCutShapes(value: string): string {
  return coverShapes(value, CUT_SHAPES);
}

/** sk- 꼴의 모델 키를 가린다(응답·오류·로그) */
export function redactModelKeys(value: string, replacement: string): string {
  return cover(value, shapeSpans(value, sk(12)), replacement);
}

const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g;
const PRIVATE_KEY_MASK = '[개인 키 가림]';

/** 방식 낱말 뒤의 값. 낱말 안에 든 Bearer는 값에 숫자가 있을 때만 */
const BEARER = /\b(Bearer)(\s+)[A-Za-z0-9._~+/=-]{8,}/gi;
const BEARER_INSIDE = /(?<=\w)(Bearer)(\s+)(?=[A-Za-z._~+/=-]*\d)[A-Za-z0-9._~+/=-]{8,}/gi;
const HEADER = /\b(authorization|x-api-key|api-key|proxy-authorization)(\s*[:=]\s*)[^\r\n]+/gi;
/** 낱말 안에 든 헤더 이름은 방식 낱말과 토큰 꼴 값이 뒤에 있을 때만 */
const HEADER_INSIDE = /(?<=\w)([Aa]uthorization)(\s*[:=]\s*)(?=(?:[Bb]asic|[Tt]oken|[Aa]pi[Kk]ey|[Dd]igest)[ \t]+[A-Za-z0-9._~+/=-]*(?:[0-9+/=]|[a-z][A-Z]))[^\r\n]+/g;

/** 비밀을 뜻하는 낱말이 든 이름(넓게 맞춘다) */
export const SECRET_NAME = /password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential|auth/i;
/** 이름 하나와 구분자. 이름의 첫 글자에서만 시작한다(뒤돌아보기) — 이름 한가운데에서 다시 시작하면 긴 이름에서 제곱 시간이 된다 */
const ASSIGN_HEAD = /(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]+)["']?\s*[:=]\s*/g;
const ASSIGN_VALUE = /"[^"\n]*"|'[^'\n]*'|[^\s,;&)"']+/y;
/** 이스케이프한 따옴표를 건너 닫는 따옴표까지. 위 값에 더해서만 가린다(`"C:\" token="…"`처럼 역슬래시로 끝나는 값이 다음 값을 삼키지 않게) */
const ESCAPED_VALUE = /"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/y;

/**
 * password: "값"·API_KEY=값 같은 대입의 값을 가린다. 이름과 빈칸의 길이에 상한이 없다(상한은 그 길이를 넘겨 쓰는 것으로 비켜 갈 수 있다).
 * 정규식 하나로 하지 않고 "이름+구분자"를 차례로 찾아 이름에 비밀 낱말이 있을 때만 값을 읽는다: 글자마다 한 번씩만 읽어 글 길이에 비례한다.
 * 비밀 이름이 아닌 대입은 값을 건너뛰지 않으므로 `x=token=값`의 안쪽 대입도 본다
 */
function redactAssignments(value: string): string {
  const spans: Array<[number, number]> = [];
  ASSIGN_HEAD.lastIndex = 0;
  for (let head = ASSIGN_HEAD.exec(value); head; head = ASSIGN_HEAD.exec(value)) {
    if (!SECRET_NAME.test(head[1]!)) continue;
    const from = ASSIGN_HEAD.lastIndex;
    ASSIGN_VALUE.lastIndex = from;
    const plain = ASSIGN_VALUE.exec(value) ? ASSIGN_VALUE.lastIndex : from;
    ESCAPED_VALUE.lastIndex = from;
    const to = Math.max(plain, ESCAPED_VALUE.exec(value) ? ESCAPED_VALUE.lastIndex : from);
    // 다음 이름은 이스케이프를 보지 않은 값 뒤부터 찾는다
    ASSIGN_HEAD.lastIndex = plain;
    if (to === from) continue;
    const last = spans.at(-1);
    if (last && from < last[1]) last[1] = Math.max(last[1], to);
    else spans.push([from, to]);
  }
  let out = '';
  let done = 0;
  for (const [from, to] of spans) {
    out += `${value.slice(done, from)}***`;
    done = to;
  }
  return out + value.slice(done);
}

/** 개인 키 블록만 가리고 줄 수는 지킨다(끝 표시가 없으면 글 끝까지). 줄 자리를 맞춰야 하는 쪽이 먼저 쓴다 */
export function redactPrivateKeys(value: string): string {
  return value.replace(PRIVATE_KEY, (block) => `${PRIVATE_KEY_MASK}${block.replace(/[^\n]/g, '')}`);
}

/** 모양으로 아는 자격 증명을 가린 뒤 비밀 이름의 대입 값을 가린다 */
export function redactCredentialShapes(value: string): string {
  let result = coverShapes(value.replace(PRIVATE_KEY, PRIVATE_KEY_MASK), SHAPES);
  result = cover(result, jwtSpans(result), '***');
  for (const pattern of [BEARER, BEARER_INSIDE, HEADER, HEADER_INSIDE]) result = result.replace(pattern, '$1$2***');
  return coverShapes(redactAssignments(result), LATE_SHAPES);
}

/** 조각을 이어 붙인 글에서는 뒤쪽 낱말 경계를 믿을 수 없다. 개인 키는 부르는 쪽이 따로 본다 */
const JOINED_PATTERNS: readonly RegExp[] = [
  /\bBearer\s*[A-Za-z0-9._~+/=-]{8,}/gi,
  // 주소 속 계정 정보(redactCredentials보다 좁지 않게). 스킴의 끝 글자부터 봐서 `://` 앞에서 끊긴 것은 잡고, 앞 줄 낱말이 스킴에 붙은 것은 세지 않는다
  /[a-z0-9+.-]?:\/\/[^\s/@]+@/gi,
];
const JOINED_HEADER = /(?:authorization|x-api-key|api-key)["']?\s*[:=]\s*/gi;
/** 따옴표로 시작하면 닫는 따옴표(없으면 글 끝)까지가 값이다. 빈칸과 ASCII 밖 글자를 포함한다 */
const JOINED_VALUE = /\[[^\]]*가림\]\S*|(?:"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?|[^\s"'])+/y;

export interface JoinedRange {
  kind: 'shape' | 'assign' | 'header';
  /** 찾은 자리(이름 포함) */
  start: number;
  /** 이름·키워드가 끝나는 위치(끝 제외). 값 모양만으로 찾은 것은 start와 같다 */
  nameEnd: number;
  /** 값의 범위(끝 제외) */
  from: number;
  to: number;
}

/**
 * 여러 조각을 빈칸 없이 이은 글에서 자격 증명 모양·비밀 이름 대입·인증 헤더가 있는 범위를 넓게 찾는다.
 * partStarts는 조각이 시작하는 위치로, 낱말 경계처럼 본다
 */
export function joinedCredentialRanges(text: string, partStarts: ReadonlySet<number>): JoinedRange[] {
  const ranges: JoinedRange[] = [];
  for (const [start, to] of [...[...SHAPES, ...LATE_SHAPES].flatMap((shape) => shapeSpans(text, shape, partStarts)), ...jwtSpans(text, partStarts)]) {
    ranges.push({ kind: 'shape', start, nameEnd: start, from: start, to });
  }
  for (const source of JOINED_PATTERNS) {
    const leading = source.source.startsWith('\\b');
    const pattern = new RegExp(source.source.slice(leading ? 2 : 0), source.flags);
    for (let found = pattern.exec(text); found; found = pattern.exec(text)) {
      const at = found.index;
      const to = at + found[0].length;
      // 낱말 안에 든 Bearer는 값에 숫자가 있을 때만 센다
      if (leading && at > 0 && /\w/.test(text[at - 1]!) && !partStarts.has(at) && !/\d/.test(found[0])) {
        pattern.lastIndex = at + 1;
        continue;
      }
      // Bearer는 낱말이 아니라 뒤의 토큰이 값이다
      const prefix = /^(Bearer)\s*/i.exec(found[0]);
      ranges.push({ kind: 'shape', start: at, nameEnd: at + (prefix?.[1]!.length ?? 0), from: at + (prefix?.[0].length ?? 0), to });
    }
  }
  for (const [kind, source] of [['assign', ASSIGN_HEAD], ['header', JOINED_HEADER]] as const) {
    const head = new RegExp(source.source, source.flags);
    for (let found = head.exec(text); found; found = head.exec(text)) {
      if (kind === 'assign' && !SECRET_NAME.test(found[1]!)) continue;
      JOINED_VALUE.lastIndex = head.lastIndex;
      const nameEnd = found.index + (found[1] ?? /^[A-Za-z-]+/.exec(found[0])![0]).length;
      if (JOINED_VALUE.exec(text)) ranges.push({ kind, start: found.index, nameEnd, from: head.lastIndex, to: JOINED_VALUE.lastIndex });
    }
  }
  return ranges;
}
