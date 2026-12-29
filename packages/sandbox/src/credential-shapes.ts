/**
 * 값의 모양이 뚜렷한 자격 증명과 비밀 이름의 대입을 가린다. 세션이 아는 비밀 값 가림(`Redactor`)으로는 모르는 값을 위한 것이다.
 * 스튜디오의 활동 기록·터미널 화면 저장(studio terminal-activity)과 desk 메모(cli desk/notes)가 같은 규칙을 쓴다.
 * 자르기 전에, 글 전체에 건다
 */

/** 모양으로 아는 자격 증명. 저장소의 기본 가림(주소 속 계정 정보)과 세션이 아는 비밀 값 가림에 더해, 값의 모양이 뚜렷한 것을 가린다 */
const CREDENTIAL_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[개인 키 가림]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '***'],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, '***'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, '***'],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}/g, '***'],
  [/\bsk-[A-Za-z0-9_-]{16,}/g, '***'],
  [/\bsk_(?:live|test)_[A-Za-z0-9]{12,}/g, '***'],
  [/\bAIza[0-9A-Za-z_-]{30,}/g, '***'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g, '***'],
  [/\b(Bearer)(\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1$2***'],
  [/\b(authorization|x-api-key|api-key|proxy-authorization)(\s*[:=]\s*)[^\r\n]+/gi, '$1$2***'],
];

/** 대입 가림 뒤에 건다. 먼저 걸면 토큰에 붙은 이름까지 먹어 대입 규칙이 값을 놓칠 수 있다 */
const LATE_PATTERNS: readonly RegExp[] = [/\bnpm_[A-Za-z0-9]{30,}/g, /\bglpat-[A-Za-z0-9_-]{20,}/g];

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
  return value.replace(CREDENTIAL_PATTERNS[0]![0], (block) => `${CREDENTIAL_PATTERNS[0]![1]}${block.replace(/[^\n]/g, '')}`);
}

/** 모양으로 아는 자격 증명을 가린 뒤 비밀 이름의 대입 값을 가린다 */
export function redactCredentialShapes(value: string): string {
  let result = value;
  for (const [pattern, replacement] of CREDENTIAL_PATTERNS) result = result.replace(pattern, replacement);
  return LATE_PATTERNS.reduce((text, pattern) => text.replace(pattern, '***'), redactAssignments(result));
}

/** 조각을 이어 붙인 글에서는 뒤쪽 낱말 경계를 믿을 수 없다. 개인 키는 부르는 쪽이 따로 본다 */
const JOINED_SHAPES: readonly RegExp[] = [
  ...CREDENTIAL_PATTERNS.slice(1, -2).map(([pattern]) => pattern),
  ...LATE_PATTERNS,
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
  for (const source of JOINED_SHAPES) {
    const leading = source.source.startsWith('\\b');
    const trailing = source.source.endsWith('\\b');
    const pattern = new RegExp(source.source.slice(leading ? 2 : 0, trailing ? -2 : undefined), source.flags);
    for (let found = pattern.exec(text); found; found = pattern.exec(text)) {
      const at = found.index;
      const to = at + found[0].length;
      if (leading && at > 0 && /\w/.test(text[at - 1]!) && !partStarts.has(at)) {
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
