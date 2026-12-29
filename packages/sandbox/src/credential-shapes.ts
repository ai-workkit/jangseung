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
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer ***'],
  [/\b(authorization|x-api-key|api-key|proxy-authorization)(\s*[:=]\s*)[^\r\n]+/gi, '$1$2***'],
];

/** 비밀을 뜻하는 낱말이 든 이름(넓게 맞춘다) */
const SECRET_NAME = /password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential|auth/i;
/** 이름 하나와 구분자. 이름의 첫 글자에서만 시작한다(뒤돌아보기) — 이름 한가운데에서 다시 시작하면 긴 이름에서 제곱 시간이 된다 */
const ASSIGN_HEAD = /(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]+)["']?\s*[:=]\s*/g;
const ASSIGN_VALUE = /"[^"\n]*"|'[^'\n]*'|[^\s,;&)"']+/y;

/**
 * password: "값"·API_KEY=값 같은 대입의 값을 가린다. 이름과 빈칸의 길이에 상한이 없다(상한은 그 길이를 넘겨 쓰는 것으로 비켜 갈 수 있다).
 * 정규식 하나로 하지 않고 "이름+구분자"를 차례로 찾아 이름에 비밀 낱말이 있을 때만 값을 읽는다: 글자마다 한 번씩만 읽어 글 길이에 비례한다.
 * 비밀 이름이 아닌 대입은 값을 건너뛰지 않으므로 `x=token=값`의 안쪽 대입도 본다
 */
function redactAssignments(value: string): string {
  let out = '';
  let from = 0;
  ASSIGN_HEAD.lastIndex = 0;
  for (let head = ASSIGN_HEAD.exec(value); head; head = ASSIGN_HEAD.exec(value)) {
    if (!SECRET_NAME.test(head[1]!)) continue;
    ASSIGN_VALUE.lastIndex = ASSIGN_HEAD.lastIndex;
    const found = ASSIGN_VALUE.exec(value);
    if (!found) continue;
    out += `${value.slice(from, ASSIGN_HEAD.lastIndex)}***`;
    from = ASSIGN_VALUE.lastIndex;
    ASSIGN_HEAD.lastIndex = from;
  }
  return out + value.slice(from);
}

/** 모양으로 아는 자격 증명을 가린 뒤 비밀 이름의 대입 값을 가린다 */
export function redactCredentialShapes(value: string): string {
  let result = value;
  for (const [pattern, replacement] of CREDENTIAL_PATTERNS) result = result.replace(pattern, replacement);
  return redactAssignments(result);
}

/** 조각을 이어 붙인 글에서는 줄 끝까지 먹는 authorization 규칙과 빈칸이 꼭 있어야 하는 Bearer 규칙을 그대로 쓸 수 없다 */
const JOINED_PATTERNS: readonly RegExp[] = [
  ...CREDENTIAL_PATTERNS.slice(0, -2).map(([pattern]) => pattern),
  /\bBearer\s*[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(?:authorization|x-api-key|api-key|proxy-authorization)\s*[:=]\s*(?:(?:Bearer|Basic|token)\s*)?\S+/gi,
];

/**
 * 여러 조각을 빈칸 없이 이은 글에서 자격 증명 모양이 있는 범위를 돌려준다. partStarts는 조각이 시작하는 위치로, 낱말 경계처럼 본다.
 * start는 찾은 자리(이름 포함), from~to(끝 제외)는 가릴 값이다
 */
export function credentialShapeRanges(text: string, partStarts: ReadonlySet<number>): Array<{ start: number; from: number; to: number }> {
  const ranges: Array<{ start: number; from: number; to: number }> = [];
  for (const source of JOINED_PATTERNS) {
    const boundary = source.source.startsWith('\\b');
    const pattern = new RegExp(boundary ? source.source.slice(2) : source.source, source.flags);
    for (let found = pattern.exec(text); found; found = pattern.exec(text)) {
      const at = found.index;
      if (boundary && at > 0 && /\w/.test(text[at - 1]!) && !partStarts.has(at)) {
        pattern.lastIndex = at + 1;
        continue;
      }
      ranges.push({ start: at, from: at, to: at + found[0].length });
    }
  }
  const head = new RegExp(ASSIGN_HEAD.source, ASSIGN_HEAD.flags);
  const value = new RegExp(ASSIGN_VALUE.source, ASSIGN_VALUE.flags);
  for (let found = head.exec(text); found; found = head.exec(text)) {
    if (!SECRET_NAME.test(found[1]!)) continue;
    value.lastIndex = head.lastIndex;
    if (value.exec(text)) ranges.push({ start: found.index, from: head.lastIndex, to: value.lastIndex });
  }
  return ranges;
}
