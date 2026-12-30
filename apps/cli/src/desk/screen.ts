/** desk 화면의 글자 폭과 칸 배치. 상태를 갖지 않는 순수 함수만 둔다 */

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type PaneLayout = 1 | 2 | 4;

/** 사이드바 폭의 상한(칸). 화면 폭의 30%를 넘지 않는다 */
const SIDEBAR_MAX = 32;

/** 터미널에서 한 글자가 차지하는 칸 수(0·1·2). 결합 문자는 0, 한글·한자·전각·그림 문자는 2. 칸 해석기(유니코드 11 폭)와 어긋나지 않게 맞춘다 */
export function charWidth(code: number): number {
  if (code === 0) return 0;
  if (code < 32 || (code >= 0x7f && code < 0xa0)) return 0;
  // 결합 문자, 풀어쓴(NFD) 한글의 가운뎃소리·끝소리(앞 첫소리와 한 칸에 모인다)
  if (
    (code >= 0x300 && code <= 0x36f) ||
    (code >= 0x1160 && code <= 0x11ff) ||
    (code >= 0xd7b0 && code <= 0xd7ff) ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x20d0 && code <= 0x20ff) ||
    (code >= 0xfe00 && code <= 0xfe0f)
  ) {
    return 0;
  }
  if (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0x303e) ||
    (code >= 0x3041 && code <= 0x33ff) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0xa000 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe4f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x1f300 && code <= 0x1f64f) ||
    (code >= 0x1f680 && code <= 0x1f6ff) ||
    (code >= 0x1f900 && code <= 0x1f9ff) ||
    (code >= 0x1fa70 && code <= 0x1faff) ||
    (code >= 0x20000 && code <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

/** 색 제어 문자가 없는 글의 칸 수 */
export function stringWidth(text: string): number {
  let width = 0;
  for (const char of text) width += charWidth(char.codePointAt(0)!);
  return width;
}

/**
 * 글의 끝에서부터 폭 budget칸 안에 들어가는 가장 긴 뒷부분을 돌려준다(입력 줄이 길 때 커서가 있는 끝을 보이려고).
 * 글자 폭은 글자마다 따로 더해지므로 끝에서 한 번만 훑으면 된다. 앞을 한 글자씩 자르며 폭을 다시 재면 글 길이의 제곱으로 느려진다(#1387).
 */
export function tailFit(text: string, budget: number): string {
  let used = 0;
  let start = text.length;
  while (start > 0) {
    let at = start - 1;
    const low = text.charCodeAt(at);
    if (low >= 0xdc00 && low <= 0xdfff && at > 0) {
      const high = text.charCodeAt(at - 1);
      if (high >= 0xd800 && high <= 0xdbff) at--;
    }
    used += charWidth(text.codePointAt(at)!);
    if (used > budget) break;
    start = at;
  }
  return text.slice(start);
}

/** 글을 정확히 width칸으로 맞춘다. 넘치면 끝을 말줄임표로 자르고, 모자라면 빈칸으로 채운다 */
export function fit(text: string, width: number): string {
  if (width <= 0) return '';
  const clean = text.replace(/[\r\n\t]/g, ' ');
  if (stringWidth(clean) <= width) return clean + ' '.repeat(width - stringWidth(clean));
  let out = '';
  let used = 0;
  for (const char of clean) {
    const w = charWidth(char.codePointAt(0)!);
    if (used + w > width - 1) break;
    out += char;
    used += w;
  }
  out += '…';
  used += 1;
  return out + ' '.repeat(Math.max(0, width - used));
}

/** 칸 나누기 나무(ADR-375). row는 좌우, col은 위아래, ratio는 a의 몫이다. a를 먼저 훑은 차례가 칸 순번이다 */
export type PaneGrid = 'pane' | { dir: 'row' | 'col'; ratio: number; a: PaneGrid; b: PaneGrid };

const split = (dir: 'row' | 'col', a: PaneGrid, b: PaneGrid): PaneGrid => ({ dir, ratio: 0.5, a, b });

/** 바로 고르는 배치 1·2·4칸 */
export const PRESET_GRIDS: Readonly<Record<PaneLayout, PaneGrid>> = {
  1: 'pane',
  2: split('row', 'pane', 'pane'),
  4: split('col', split('row', 'pane', 'pane'), split('row', 'pane', 'pane')),
};

export function leafCount(grid: PaneGrid): number {
  return grid === 'pane' ? 1 : leafCount(grid.a) + leafCount(grid.b);
}

/** 칸 수에 맞는 바로 고르는 배치(3칸 이상은 4칸) */
export function presetFor(count: number): PaneLayout {
  return count <= 1 ? 1 : count === 2 ? 2 : 4;
}

function sameGrid(a: PaneGrid, b: PaneGrid): boolean {
  if (a === 'pane' || b === 'pane') return a === b;
  return a.dir === b.dir && a.ratio === b.ratio && sameGrid(a.a, b.a) && sameGrid(a.b, b.b);
}

/** 이 나무가 바로 고르는 배치면 그 칸 수 */
export function presetOf(grid: PaneGrid): PaneLayout | undefined {
  return ([1, 2, 4] as const).find((layout) => sameGrid(PRESET_GRIDS[layout], grid));
}

/** 칸 수(layout)와 나무(grid)로 실제 쓸 나무를 고른다. 나무가 없거나 칸 수가 다르면 그 칸 수의 바로 고르는 배치다 */
export function gridFor(layout: number, grid?: PaneGrid): PaneGrid {
  return grid !== undefined && leafCount(grid) === layout ? grid : PRESET_GRIDS[presetFor(layout)];
}

/** 한 탭의 칸 수 상한. 숫자 키 하나로 모두 고를 수 있는 수다 */
export const MAX_PANES = 9;
/** 칸의 최소 크기(머리 한 줄 포함). 스튜디오는 세션 터미널을 20열·5줄 아래로 줄이지 않는다 */
export const MIN_PANE_COLS = 20;
export const MIN_PANE_ROWS = 6;

/** 나무에서 마디까지 가는 길. 뿌리는 빈 배열 */
export type GridPath = ReadonlyArray<'a' | 'b'>;

/** 나누는 마디 하나가 화면에서 차지한 자리. start는 첫 자식이 시작하는 열(row)·줄(col), total은 선을 포함한 길이, first는 첫 자식의 길이다 */
export interface SplitSpot {
  path: GridPath;
  dir: 'row' | 'col';
  start: number;
  total: number;
  first: number;
  line: Divider;
}

function updateAt(grid: PaneGrid, path: GridPath, change: (node: PaneGrid) => PaneGrid): PaneGrid {
  if (path.length === 0) return change(grid);
  if (grid === 'pane') return grid;
  const [head, ...rest] = path;
  return head === 'a' ? { ...grid, a: updateAt(grid.a, rest, change) } : { ...grid, b: updateAt(grid.b, rest, change) };
}

/** index번째 잎까지의 길 */
export function leafPath(grid: PaneGrid, index: number): GridPath | undefined {
  if (grid === 'pane') return index === 0 ? [] : undefined;
  const left = leafCount(grid.a);
  const side = index < left ? 'a' : 'b';
  const rest = leafPath(grid[side], side === 'a' ? index : index - left);
  return rest ? [side, ...rest] : undefined;
}

/** index번째 칸을 반으로 나눈다. 앞이 원래 칸, 뒤(순번 index+1)가 새 칸이다 */
export function splitLeaf(grid: PaneGrid, index: number, dir: 'row' | 'col'): PaneGrid {
  const path = leafPath(grid, index);
  return path ? updateAt(grid, path, () => split(dir, 'pane', 'pane')) : grid;
}

/** index번째 칸을 없앤다. 짝이던 쪽이 그 자리를 채운다. next는 자리를 채운 칸 가운데 없앤 칸에 가까운 것의 새 순번이다 */
export function removeLeaf(grid: PaneGrid, index: number): { grid: PaneGrid; next: number } | undefined {
  const path = leafPath(grid, index);
  if (!path || path.length === 0) return undefined;
  const side = path[path.length - 1]!;
  return { grid: updateAt(grid, path.slice(0, -1), (node) => (node === 'pane' ? node : node[side === 'a' ? 'b' : 'a'])), next: side === 'a' ? index : index - 1 };
}

/** path의 나누는 마디 비율을 바꾼다. first는 첫 자식이 차지할 길이, total은 선을 포함한 길이다 */
export function setFirst(grid: PaneGrid, path: GridPath, first: number, total: number): PaneGrid {
  // 반 칸을 더해 두면 place의 내림이 정확히 first가 된다. 범위는 저장 파일이 받는 0.05~0.95다
  const ratio = Math.min(0.95, Math.max(0.05, (first + 0.5) / Math.max(1, total - 1)));
  return updateAt(grid, path, (node) => (node === 'pane' ? node : { ...node, ratio }));
}

/** 같은 방향으로 늘어선 칸들이 같은 몫을 갖게 한다 */
export function equalize(grid: PaneGrid): PaneGrid {
  if (grid === 'pane') return grid;
  const weight = (node: PaneGrid): number => (node !== 'pane' && node.dir === grid.dir ? weight(node.a) + weight(node.b) : 1);
  return { dir: grid.dir, ratio: weight(grid.a) / (weight(grid.a) + weight(grid.b)), a: equalize(grid.a), b: equalize(grid.b) };
}

/** from번째 칸에서 그 방향으로 선 하나 너머에 있는 칸. 터미널 크기와 상관없게 큰 가상 화면에서 견준다 */
export function neighborLeaf(grid: PaneGrid, from: number, toward: 'left' | 'right' | 'up' | 'down'): number | undefined {
  const panes: Rect[] = [];
  place({ x: 0, y: 0, w: 10_000, h: 10_000 }, grid, panes, []);
  const here = panes[from];
  if (!here) return undefined;
  const overlap = (a: number, al: number, b: number, bl: number) => Math.min(a + al, b + bl) - Math.max(a, b);
  let found: number | undefined;
  let best = 0;
  panes.forEach((rect, index) => {
    const touches = toward === 'left' ? rect.x + rect.w + 1 === here.x : toward === 'right' ? here.x + here.w + 1 === rect.x : toward === 'up' ? rect.y + rect.h + 1 === here.y : here.y + here.h + 1 === rect.y;
    if (!touches) return;
    const shared = toward === 'left' || toward === 'right' ? overlap(here.y, here.h, rect.y, rect.h) : overlap(here.x, here.w, rect.x, rect.w);
    if (shared > best) {
      best = shared;
      found = index;
    }
  });
  return found;
}

/** 칸 사이의 선 한 줄. v는 세로(len은 높이), h는 가로(len은 폭) */
export interface Divider {
  dir: 'v' | 'h';
  x: number;
  y: number;
  len: number;
}

function place(rect: Rect, grid: PaneGrid, panes: Rect[], lines: Divider[], splits?: SplitSpot[], path: GridPath = []): void {
  if (grid === 'pane') {
    panes.push(rect);
    return;
  }
  const total = grid.dir === 'row' ? rect.w : rect.h;
  const first = Math.max(1, Math.floor((total - 1) * grid.ratio));
  const second = Math.max(1, total - first - 1);
  const line: Divider = grid.dir === 'row' ? { dir: 'v', x: rect.x + first, y: rect.y, len: rect.h } : { dir: 'h', x: rect.x, y: rect.y + first, len: rect.w };
  splits?.push({ path, dir: grid.dir, start: grid.dir === 'row' ? rect.x : rect.y, total, first, line });
  place(grid.dir === 'row' ? { ...rect, w: first } : { ...rect, h: first }, grid.a, panes, lines, splits, [...path, 'a']);
  lines.push(line);
  place(grid.dir === 'row' ? { ...rect, x: rect.x + first + 1, w: second } : { ...rect, y: rect.y + first + 1, h: second }, grid.b, panes, lines, splits, [...path, 'b']);
}

/**
 * 화면(cols×rows)을 나눈다: 맨 위 한 줄은 머리, 맨 아래 한 줄은 안내, 그 사이 왼쪽은 사이드바, 구분선 한 칸, 오른쪽은 칸.
 * 칸은 나누기 나무대로 놓는다(수를 주면 바로 고르는 1·2·4칸). 칸 사이에는 선 한 줄을 둔다. 칸마다 첫 줄은 칸 머리이고 나머지가 터미널이다.
 * tabBar면 칸 자리의 맨 윗줄을 탭 줄에 내준다(사이드바는 그대로)
 */
export function computeLayout(cols: number, rows: number, grid: PaneLayout | PaneGrid, options: { sidebar?: boolean; tabBar?: boolean; splits?: SplitSpot[] } = {}): { sidebar: Rect; panes: Rect[]; lines: Divider[] } {
  const top = 1;
  const height = Math.max(1, rows - 2);
  // 사이드바를 숨기면 구분선도 없이 칸이 왼쪽 끝부터 쓴다(#863)
  const showSidebar = options.sidebar !== false;
  // 좁은 화면(100열 아래)에서는 사이드바를 1/4로 줄여 본문(카드)에 자리를 준다(#944)
  const sidebarWidth = showSidebar ? Math.max(1, Math.min(SIDEBAR_MAX, Math.floor(cols * (cols < 100 ? 0.25 : 0.3)))) : 0;
  const x0 = showSidebar ? sidebarWidth + 1 : 0;
  const main = Math.max(1, cols - x0);
  const sidebar = { x: 0, y: top, w: sidebarWidth, h: height };
  const bar = options.tabBar ? 1 : 0;
  const panes: Rect[] = [];
  const lines: Divider[] = [];
  place({ x: x0, y: top + bar, w: main, h: Math.max(1, height - bar) }, typeof grid === 'number' ? PRESET_GRIDS[grid] : grid, panes, lines, options.splits);
  return { sidebar, panes, lines };
}

/** 칸을 놓는 데 필요한 값. DeskState가 이 꼴을 만족한다 */
export interface PaneViewSpec {
  layout: number;
  grid?: PaneGrid;
  focus: number;
  zoom?: boolean;
  sidebarHidden?: boolean;
  tab?: string;
  tabs?: ReadonlyArray<{ id: string; space: string }>;
}

/** 고른 탭의 스페이스에 탭이 둘 이상이면 탭 줄을 쓴다. 하나일 때 숨겨 탭을 쓰지 않는 사람의 칸 크기가 전과 같다 */
export function tabBarShown(view: Pick<PaneViewSpec, 'tab' | 'tabs'>): boolean {
  const space = view.tabs?.find((entry) => entry.id === view.tab)?.space;
  return space !== undefined && view.tabs!.filter((entry) => entry.space === space).length > 1;
}

/** 이 나무의 모든 칸이 이 화면에서 최소 크기 이상인가 */
export function fitsScreen(cols: number, rows: number, view: PaneViewSpec, grid: PaneGrid): boolean {
  return computeLayout(cols, rows, grid, { sidebar: !view.sidebarHidden, tabBar: tabBarShown(view) }).panes.every((rect) => rect.w >= MIN_PANE_COLS && rect.h >= MIN_PANE_ROWS);
}

/** 직접 나눈 배치인데 한 칸이라도 최소 크기보다 작다. 고른 칸만 보이고 나무는 그대로 둔다. 바로 고르는 1·2·4칸은 줄어든다 */
export function tooNarrow(cols: number, rows: number, view: PaneViewSpec): boolean {
  const grid = gridFor(view.layout, view.grid);
  return presetOf(grid) === undefined && !fitsScreen(cols, rows, view, grid);
}

/**
 * 화면에 놓는 칸과 그 자리. 크게 보기(zoom)이거나 좁으면(narrow) 고른 칸 하나만 1칸 배치의 자리에 놓는다. 가려진 칸의 세션은 계속 돈다.
 * splits는 끌 수 있는 선이다(하나만 보이면 없다)
 */
export function placePanes(cols: number, rows: number, view: PaneViewSpec): { sidebar: Rect; panes: Array<{ slot: number; rect: Rect }>; lines: Divider[]; splits: SplitSpot[]; narrow: boolean } {
  const narrow = view.zoom !== true && tooNarrow(cols, rows, view);
  const single = view.zoom === true || narrow;
  const splits: SplitSpot[] = [];
  const layout = computeLayout(cols, rows, single ? 'pane' : gridFor(view.layout, view.grid), { sidebar: !view.sidebarHidden, tabBar: tabBarShown(view), splits });
  if (single) return { sidebar: layout.sidebar, panes: [{ slot: view.focus, rect: layout.panes[0]! }], lines: [], splits: [], narrow };
  return { sidebar: layout.sidebar, panes: layout.panes.map((rect, slot) => ({ slot, rect })), lines: layout.lines, splits, narrow };
}

/**
 * 선을 화면 줄마다의 조각으로 바꾼다. 선이 만나는 자리는 이어지는 모양(┼ ├ ┤ ┬ ┴)으로 그린다.
 * 돌려주는 조각은 그 줄에서 이어진 선 글자들이다
 */
export function dividerRuns(lines: readonly Divider[]): Map<number, Array<{ x: number; text: string }>> {
  const cells = new Map<string, 'v' | 'h'>();
  const points: Array<{ x: number; y: number; dir: 'v' | 'h' }> = [];
  for (const line of lines) {
    for (let at = 0; at < line.len; at++) {
      const point = { x: line.dir === 'h' ? line.x + at : line.x, y: line.dir === 'v' ? line.y + at : line.y, dir: line.dir };
      cells.set(`${point.x},${point.y}`, point.dir);
      points.push(point);
    }
  }
  const is = (x: number, y: number, dir: 'v' | 'h') => cells.get(`${x},${y}`) === dir;
  const glyph = (x: number, y: number, dir: 'v' | 'h'): string => {
    if (dir === 'h') {
      const up = is(x, y - 1, 'v');
      const down = is(x, y + 1, 'v');
      return up && down ? '┼' : up ? '┴' : down ? '┬' : '─';
    }
    const left = is(x - 1, y, 'h');
    const right = is(x + 1, y, 'h');
    return left && right ? '┼' : left ? '┤' : right ? '├' : '│';
  };
  const out = new Map<number, Array<{ x: number; text: string }>>();
  for (const point of points.sort((a, b) => a.y - b.y || a.x - b.x)) {
    const runs = out.get(point.y) ?? [];
    const last = runs.at(-1);
    const text = glyph(point.x, point.y, point.dir);
    if (last && last.x + last.text.length === point.x) last.text += text;
    else runs.push({ x: point.x, text });
    out.set(point.y, runs);
  }
  return out;
}

/** 칸 안의 터미널 크기(머리 한 줄을 뺀다) */
export function terminalSize(rect: Rect): { cols: number; rows: number } {
  return { cols: Math.max(1, rect.w), rows: Math.max(1, rect.h - 1) };
}

const RESET = '\x1b[0m';
/** 폭이 없는 제어 열: 색(SGR)과 누를 수 있는 링크 같은 OSC 열(BEL이나 ST로 끝난다, #890) */
const SGR = /\x1b\[[0-9;:?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/y;

/** 누를 수 있는 링크(OSC 8). 주소의 제어 글자는 지워 열을 일찍 끝내지 못하게 한다. 링크 열은 폭에 넣지 않는다(fitAnsi) */
export function osc8(url: string, text: string): string {
  const safe = url.replace(/[\u0000-\u001f\u007f]/g, '');
  return `\x1b]8;;${safe}\x07${text}\x1b]8;;\x07`;
}

export function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;:?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');
}

/** 색이 섞인 줄을 정확히 width칸으로 맞춘다(넘치면 자르고 모자라면 빈칸). 끝에서 색을 되돌린다. fill을 주면 남은 빈칸을 그 색(바탕색)으로 칠한다 */
export function fitAnsi(line: string, width: number, fill = ''): string {
  let out = '';
  let used = 0;
  let at = 0;
  // 잘린 자리에서 링크가 열린 채면 닫는다(색 되돌림은 링크를 닫지 않는다)
  let linkOpen = false;
  while (at < line.length) {
    SGR.lastIndex = at;
    const match = SGR.exec(line);
    if (match) {
      out += match[0];
      at += match[0].length;
      if (match[0].startsWith('\x1b]8;')) linkOpen = !/^\x1b\]8;[^;]*;(?:\x07|\x1b\\)$/.test(match[0]);
      continue;
    }
    const char = String.fromCodePoint(line.codePointAt(at)!);
    const w = charWidth(char.codePointAt(0)!);
    if (used + w > width) break;
    out += char;
    used += w;
    at += char.length;
  }
  if (linkOpen) out += '\x1b]8;;\x07';
  const pad = Math.max(0, width - used);
  return fill && pad ? `${out}${RESET}${fill}${' '.repeat(pad)}${RESET}` : `${out}${RESET}${' '.repeat(pad)}`;
}

/** 서버가 준 글에서 지울 것: OSC·CSI·그 밖의 ESC 열, 제어 글자(줄바꿈 제외), 보이지 않게 글을 꾸미는 문자 */
const UNSAFE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b\[[0-?]*[ -/]*[@-~]?|\x1b[@-Z\\-_]?|\x9b[0-?]*[ -/]*[@-~]?|[\x00-\x08\x0b-\x1f\x7f\u0080-\u009f\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff\ufff9-\ufffb]/g;

/** 서버가 준 글을 화면에 낼 꼴로: 탭은 빈칸 넷, 제어 글자·ANSI는 지운다(줄바꿈은 남는다) */
export function cleanText(text: unknown): string {
  if (typeof text !== 'string') return '';
  return text.replace(/\t/g, '    ').replace(UNSAFE, '');
}
