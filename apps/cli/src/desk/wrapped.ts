/**
 * CLI가 여백·들여쓰기·테두리 안에서 스스로 나눈 값을 가린다. 줄 단위 가림은 나뉜 뒷조각을 모른다.
 * 줄바꿈·앞뒤 들여쓰기·상자 그리기 글자를 뺀 판본을 만들어 찾고, 글자마다 들고 온 원래 자리에 `*`를 쓴다
 */
import { credentialShapeRanges } from '@jangseung/sandbox/credential-shapes';

/** 조각을 가르는 자리: 상자·블록 그리기 글자, 세로줄, CLI가 결과 앞에 붙이는 꺾쇠, 두 칸 넘는 빈칸(여백) */
const SEPARATOR = /[\u2500-\u259f|\u23bf\u23d0]|\s{2,}/g;

/** 정규화한 판본 하나. at[i]는 text[i]가 온 자리, starts는 조각이 시작하는 위치 */
interface Stream {
  text: string;
  at: Array<{ line: number; col: number; part: number }>;
  starts: Set<number>;
}

interface Part {
  line: number;
  col: number;
  text: string;
}

function partsOf(line: string, index: number): Part[] {
  const parts: Part[] = [];
  let from = 0;
  const push = (end: number) => {
    const raw = line.slice(from, end);
    const text = raw.trim();
    parts.push({ line: index, col: from + raw.length - raw.trimStart().length, text });
  };
  for (const found of line.matchAll(SEPARATOR)) {
    push(found.index);
    from = found.index + found[0].length;
  }
  push(line.length);
  return parts;
}

function streamOf(parts: readonly Part[]): Stream {
  const stream: Stream = { text: '', at: [], starts: new Set() };
  parts.forEach((part, id) => {
    if (!part.text) return;
    stream.starts.add(stream.text.length);
    for (let offset = 0; offset < part.text.length; offset++) stream.at.push({ line: part.line, col: part.col + offset, part: id });
    stream.text += part.text;
  });
  return stream;
}

/**
 * 빈 줄로 끊은 덩어리마다 판본을 만든다: 조각을 차례로 이은 것 하나와, 같은 순번의 조각끼리 이은 것(표·여러 단).
 */
function streamsOf(lines: readonly string[]): Stream[] {
  const streams: Stream[] = [];
  let block: Part[][] = [];
  const flush = () => {
    if (!block.length) return;
    streams.push(streamOf(block.flat()));
    // 테두리 바깥의 빈 조각도 순번을 차지하므로 같은 단이 같은 순번이 된다
    const columns = Math.max(...block.map((parts) => parts.length));
    if (columns > 1) for (let at = 0; at < columns; at++) streams.push(streamOf(block.flatMap((parts) => parts[at] ?? [])));
    block = [];
  };
  lines.forEach((line, index) => {
    if (line.trim()) block.push(partsOf(line, index));
    else flush();
  });
  flush();
  return streams;
}

/** 빈칸을 모두 뺀 글과, 그 글자가 판본의 몇 번째였는지 */
function compact(text: string): { text: string; from: number[] } {
  const from: number[] = [];
  let out = '';
  for (let at = 0; at < text.length; at++) {
    if (/\s/.test(text[at]!)) continue;
    from.push(at);
    out += text[at];
  }
  return { text: out, from };
}

/** 판본에서 빈칸을 뺀 글들. 가린 뒤에도 아는 값이 남았는지 볼 때 쓴다 */
export function normalizedTexts(lines: readonly string[]): string[] {
  return streamsOf(lines).map((stream) => compact(stream.text).text);
}

/** 나뉜 채로 보이는 값의 글자를 원래 자리에서 `*`로 바꾼다. needles는 빈칸을 뺀 아는 값 */
export function maskWrapped(lines: readonly string[], needles: readonly string[]): string[] {
  const chars = lines.map((line) => line.split(''));
  for (const stream of streamsOf(lines)) {
    const mask = (from: number, to: number) => {
      for (let at = from; at < to; at++) {
        const cell = stream.at[at]!;
        if (!/\s/.test(chars[cell.line]![cell.col]!)) chars[cell.line]![cell.col] = '*';
      }
    };
    const dense = compact(stream.text);
    for (const needle of needles) {
      for (let found = dense.text.indexOf(needle); found >= 0; found = dense.text.indexOf(needle, found + 1)) {
        const from = dense.from[found]!;
        const to = dense.from[found + needle.length - 1]! + 1;
        const first = stream.at[from]!;
        const last = stream.at[to - 1]!;
        // 원래 줄에 그대로 있으면 줄 단위 가림의 몫이다
        if (first.line === last.line && lines[first.line]!.slice(first.col, last.col + 1) === stream.text.slice(from, to) && first.part === last.part) continue;
        mask(from, to);
      }
    }
    for (const { start, from, to } of credentialShapeRanges(stream.text, stream.starts)) {
      if (stream.at[start]!.part !== stream.at[to - 1]!.part) mask(from, to);
    }
  }
  return chars.map((line) => line.join(''));
}
