/**
 * CLI가 여백·들여쓰기·테두리 안에서 스스로 나눈 값이 있는지 본다. 줄 단위 가림은 나뉜 뒷조각을 모른다.
 * 여기서는 아무것도 고치지 않는다: 원문의 조각을 빈칸 없이 이은 판본을 검사해, 의심되면 부르는 쪽이 글을 통째로 버린다
 */
import type { Redactor } from '@jangseung/sandbox';
import { joinedCredentialRanges, SECRET_NAME } from '@jangseung/sandbox/credential-shapes';

/** 조각을 가르는 자리: 상자·블록 그리기 글자, 세로줄, CLI가 결과 앞에 붙이는 꺾쇠, 두 칸 넘는 빈칸(여백) */
const SEPARATOR = /[\u2500-\u259f|\u23bf\u23d0]|\s{2,}/g;

/** box는 줄 단위 규칙의 `\s*`가 건너지 못하는 구분 글자 바로 뒤의 조각이라는 뜻이다 */
interface Part {
  text: string;
  box: boolean;
}

function partsOf(line: string): Part[] {
  const parts: Part[] = [];
  let from = 0;
  let box = false;
  for (const found of line.matchAll(SEPARATOR)) {
    parts.push({ text: line.slice(from, found.index).trim(), box });
    box = found[0].trim() !== '';
    from = found.index + found[0].length;
  }
  parts.push({ text: line.slice(from).trim(), box });
  return parts;
}

/** 이은 판본 하나. part[i]는 text[i]가 든 조각 번호 */
interface Stream {
  text: string;
  part: number[];
  starts: Set<number>;
  boxed: boolean[];
}

function streamOf(parts: readonly Part[]): Stream {
  const stream: Stream = { text: '', part: [], starts: new Set(), boxed: [] };
  let box = false;
  for (const part of parts) {
    box ||= part.box;
    if (!part.text) continue;
    const id = stream.boxed.push(box) - 1;
    box = false;
    stream.starts.add(stream.text.length);
    for (let at = 0; at < part.text.length; at++) stream.part.push(id);
    stream.text += part.text;
  }
  return stream;
}

/** 빈 줄로 끊은 덩어리마다: 조각을 차례로 이은 것 하나와, 같은 순번의 조각끼리 이은 것(표·여러 단) */
function streamsOf(lines: readonly string[]): Stream[] {
  const streams: Stream[] = [];
  let block: Part[][] = [];
  const flush = () => {
    if (!block.length) return;
    streams.push(streamOf(block.flat()));
    const columns = Math.max(...block.map((parts) => parts.length));
    if (columns > 1) for (let at = 0; at < columns; at++) streams.push(streamOf(block.flatMap((parts) => parts[at] ?? [])));
    block = [];
  };
  for (const line of lines) {
    if (line.trim()) block.push(partsOf(line));
    else flush();
  }
  flush();
  return streams;
}

const compact = (value: string) => value.replace(/\s+/g, '');

/** 조각이 여기서 끝날 때까지 가림 표시(와 닫는 기호)뿐인 값 */
const MASKED = /^["']?(?:(?:Bearer|Basic|token)\s*)?(?:\*{3,}|\[[^\]]*가림\])["')\]}>;,.]*/;
/** 토큰 사용량을 세는 이름. API_TOKEN·access_token처럼 비밀을 담는 이름은 넣지 않는다 */
const USAGE_NAME = /^(?:(?:max|total|input|output|cached?|read|write|creation|completion|prompt|reasoning|thinking)[_-]?)*tokens?$/i;
const COUNT = /^["']?\d[\d.,]*[kKmM%]?[)\]]?[,;]?["']?$/;
/** 수 뒤의 조각이 값의 나머지처럼 보이는가 */
const CONTINUATION = /\d|[a-z][A-Z]|^[A-Za-z0-9+/=_.~-]{16,}$/;

function suspiciousShape(stream: Stream): boolean {
  const { text, part, starts, boxed } = stream;
  const crossesBox = (from: number, to: number) => boxed.slice(part[from]! + 1, part[to]! + 1).some(Boolean);
  const pieceEnd = (at: number) => {
    let end = at;
    while (end < text.length && part[end] === part[at]) end += 1;
    return end;
  };
  return joinedCredentialRanges(text, starts).some(({ kind, start, nameEnd, from, to }) => {
    const first = part[from]!;
    const last = part[to - 1]!;
    if (kind !== 'shape') {
      const masked = MASKED.exec(text.slice(from));
      const after = from + (masked?.[0].length ?? 0);
      if (masked && (after === text.length || starts.has(after))) return false;
    }
    // 이름·키워드가 잘리면 줄 단위 규칙은 값을 모른다. 앞 줄의 낱말이 이름에 붙은 것이면 마지막 조각에 비밀 낱말이 온전하다
    if (nameEnd > start && part[start] !== part[nameEnd - 1]) {
      let tail = nameEnd - 1;
      while (tail > start && part[tail - 1] === part[nameEnd - 1]) tail -= 1;
      if (kind !== 'assign' || !SECRET_NAME.test(text.slice(tail, nameEnd))) return true;
    }
    if (kind === 'shape') return first !== last || (part[start] !== first && crossesBox(start, from));
    // Authorization류는 방식을 모르니, 값이 든 조각 뒤에 조각이 있으면 이어졌을 수 있다
    if (kind === 'header') return first < boxed.length - 1;
    const end = Math.min(to, pieceEnd(from));
    // 잘린 이름은 사용량 이름인지 알 수 없다
    if (part[start] === part[nameEnd - 1] && USAGE_NAME.test(text.slice(start, nameEnd)) && COUNT.test(text.slice(from, end))) {
      for (let at = end; at < to; at = pieceEnd(at)) if (CONTINUATION.test(text.slice(at, Math.min(to, pieceEnd(at))))) return true;
      return false;
    }
    // 뒤 조각에서 가져온 것이 닫는 기호뿐이면 비밀이 이어진 것이 아니다
    if (first !== last && /^[)\]}>;,.]+$/.test(text.slice(end, to))) return false;
    return first !== last || (part[start] !== first && crossesBox(start, from));
  });
}

const PEM_BLOCK = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g;

/** 나뉜 비밀이 있을 수 있는가. unmasked는 온전히 보이는 아는 값을 이미 지운 원문, known은 빈칸을 뺀 아는 값 */
export function hasSplitSecret(original: string, unmasked: string, known: Redactor): boolean {
  // 줄 단위 규칙이 통째로 가릴 수 있는 것은 시작과 끝이 온전한 블록뿐이다
  const whole = streamOf(original.split('\n').flatMap(partsOf)).text;
  const begins = compact(whole).match(/-----BEGIN[A-Z]*PRIVATEKEY-----/g)?.length ?? 0;
  if (begins > (original.match(PEM_BLOCK)?.length ?? 0)) return true;

  const lines = unmasked.split('\n');
  // 아는 값은 정확히 같아야 걸리므로 빈 줄에서 끊지 않는다
  const dense = [compact(streamOf(lines.flatMap(partsOf)).text), ...streamsOf(lines).map((stream) => compact(stream.text))];
  if (dense.some((text) => known.redact(text) !== text)) return true;
  return streamsOf(original.split('\n')).some(suspiciousShape);
}
