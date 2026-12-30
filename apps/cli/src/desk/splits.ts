/**
 * 칸 자유 분할(ADR-375): 나누기, 없애기, 크기 바꾸기, 바로 고르는 배치로 줄일 때의 셸. 상태를 갖지 않는 순수 함수만 둔다.
 * 화면 크기(state.size)를 모르면 나누기와 크기 바꾸기를 하지 않는다: 최소 크기를 확인하지 못한 것은 통과가 아니다
 */
import type { DeskState } from './keys';
import { computeLayout, equalize, fitsScreen, gridFor, leafCount, leafPath, MAX_PANES, MIN_PANE_COLS, MIN_PANE_ROWS, removeLeaf, setFirst, splitLeaf, tabBarShown, tooNarrow, type GridPath, type PaneGrid, type SplitSpot } from './screen';
import { isShellId, SLOT_COUNT } from './tabs';

export const TOO_SMALL = `칸이 ${MIN_PANE_COLS}×${MIN_PANE_ROWS}보다 작아져 바꾸지 않았습니다`;
export const NARROW = '좁아서 고른 칸만';
/** 크기를 바꾸다 최소 크기에 닿았을 때. 갈 수 있는 데까지는 옮긴 뒤에도 나오므로 「바꾸지 않았다」고 하지 않는다 */
export const AT_LIMIT = `칸은 ${MIN_PANE_COLS}×${MIN_PANE_ROWS}보다 작게 줄이지 않습니다`;

type Result = { state: DeskState } | { error: string };

function fits(state: DeskState, grid: PaneGrid): boolean {
  return state.size !== undefined && fitsScreen(state.size.cols, state.size.rows, { ...state, layout: leafCount(grid), grid }, grid);
}

/** 지금 화면이 좁아 고른 칸만 보이는가 */
export function narrowNow(state: DeskState): boolean {
  return state.size !== undefined && !state.zoom && tooNarrow(state.size.cols, state.size.rows, state);
}

function padded(slots: Array<string | undefined>, leaves: number): Array<string | undefined> {
  return Array.from({ length: Math.max(SLOT_COUNT, leaves, slots.length) }, (_, at) => slots[at]);
}

/**
 * 고른 칸을 나누고 새 칸을 고른다. 가려 둔 셸이 있으면 새 칸에 보인다:
 * 빈 칸을 끼우면 가려 둔 셸이 넷째 자리 뒤로 밀려 l로 닿지 못한다
 */
export function splitPane(state: DeskState, dir: 'row' | 'col'): Result {
  if (state.layout >= MAX_PANES) return { error: `칸은 ${MAX_PANES}개까지입니다` };
  const grid = splitLeaf(gridFor(state.layout, state.grid), state.focus, dir);
  if (!fits(state, grid)) return { error: TOO_SMALL };
  const hidden = state.slots.slice(state.layout);
  const found = hidden.findIndex(isShellId);
  const shown = state.slots.slice(0, state.layout);
  shown.splice(state.focus + 1, 0, found < 0 ? undefined : hidden[found]);
  const slots = [...shown, ...(found < 0 ? [] : hidden.slice(found + 1))];
  return { state: { ...state, grid, layout: state.layout + 1, slots: padded(slots, state.layout + 1), focus: state.focus + 1, zoom: false, ...(found < 0 ? {} : { message: '가려 둔 셸을 새 칸에 보입니다' }) } };
}

/** 빈 고른 칸을 없앤다. 옆 칸이 자리를 채우고 그 칸을 고른다. 칸이 하나면 없앨 수 없다 */
export function removePane(state: DeskState): DeskState | undefined {
  if (state.slots[state.focus] !== undefined) return undefined;
  const removed = removeLeaf(gridFor(state.layout, state.grid), state.focus);
  if (!removed) return undefined;
  const slots = [...state.slots];
  slots.splice(state.focus, 1);
  return { ...state, grid: removed.grid, layout: state.layout - 1, slots: padded(slots, state.layout - 1), focus: removed.next, zoom: false };
}

/**
 * 1·2·4칸으로 줄이기 전에 넷째 자리 뒤의 셸을 앞 네 자리로 옮긴다. 그래야 l로 다시 늘려 닿는다(빈 자리, 없으면 뒤의 세션 자리.
 * 그 세션은 칸에서 빠지고 계속 돈다). 셸이 4개보다 많으면 다 둘 수 없어 undefined
 */
export function gatherShells(slots: ReadonlyArray<string | undefined>): Array<string | undefined> | undefined {
  if (slots.filter(isShellId).length > SLOT_COUNT) return undefined;
  const front = Array.from({ length: SLOT_COUNT }, (_, at) => slots[at]);
  for (const id of slots.slice(SLOT_COUNT).filter(isShellId)) {
    const empty = front.indexOf(undefined);
    front[empty >= 0 ? empty : front.findLastIndex((value) => !isShellId(value))] = id;
  }
  return front;
}

export const TOO_MANY_SHELLS = `셸이 ${SLOT_COUNT + 1}개 이상이라 칸을 줄이지 않았습니다. 셸을 Ctrl-b x로 끝낸 뒤 다시 합니다`;

/** 지금 화면에서 끌 수 있는 선 */
export function splitSpots(state: DeskState): SplitSpot[] {
  if (!state.size || state.zoom || narrowNow(state)) return [];
  const splits: SplitSpot[] = [];
  computeLayout(state.size.cols, state.size.rows, gridFor(state.layout, state.grid), { sidebar: !state.sidebarHidden, tabBar: tabBarShown(state), splits });
  return splits;
}

const samePath = (a: GridPath, b: GridPath) => a.join() === b.join();

/**
 * path의 선을 첫 자식이 want가 되는 자리로 옮긴다. 최소 크기에 걸리면 갈 수 있는 데까지만 간다.
 * blocked: 원하는 자리까지 가지 못했다
 */
export function moveDivider(state: DeskState, path: GridPath, want: number): { state: DeskState; blocked: boolean } {
  const spot = splitSpots(state).find((entry) => samePath(entry.path, path));
  if (!spot) return { state, blocked: false };
  const step = want > spot.first ? -1 : 1;
  for (let first = want; first !== spot.first; first += step) {
    const grid = setFirst(gridFor(state.layout, state.grid), path, first, spot.total);
    if (fits(state, grid)) return { state: { ...state, grid }, blocked: first !== want };
  }
  return { state, blocked: want !== spot.first };
}

/** 크기 모드의 방향키: 고른 칸에서 가장 가까운 그 방향 마디의 선을 화살표 쪽으로 옮긴다(좌우 두 열, 위아래 한 줄) */
export function nudge(state: DeskState, toward: 'left' | 'right' | 'up' | 'down'): { state: DeskState; blocked: boolean } | undefined {
  const dir = toward === 'left' || toward === 'right' ? 'row' : 'col';
  const path = leafPath(gridFor(state.layout, state.grid), state.focus) ?? [];
  const spots = splitSpots(state);
  for (let length = path.length - 1; length >= 0; length--) {
    const spot = spots.find((entry) => entry.dir === dir && samePath(entry.path, path.slice(0, length)));
    if (!spot) continue;
    const by = (dir === 'row' ? 2 : 1) * (toward === 'left' || toward === 'up' ? -1 : 1);
    return moveDivider(state, spot.path, spot.first + by);
  }
  return undefined;
}

export function equalizePanes(state: DeskState): Result {
  const grid = equalize(gridFor(state.layout, state.grid));
  return fits(state, grid) ? { state: { ...state, grid } } : { error: TOO_SMALL };
}
