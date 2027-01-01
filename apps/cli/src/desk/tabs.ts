/**
 * desk의 탭(ADR-375). 탭은 스페이스에 딸리고 칸 배치(나누기 나무·세션·고른 칸·크게 보기)를 갖는다. 상태를 갖지 않는 순수 함수만 둔다.
 *
 * 고른 탭의 칸은 DeskState의 `grid`·`slots`·`focus`·`zoom`·`layout`에만 있고 `parked`에는 없다. 탭을 바꾸는 길은 `showTab` 하나뿐이다.
 * 모든 탭의 칸을 볼 때는 `allPanes`로만 본다
 */
import { randomBytes } from 'node:crypto';
import type { DeskState } from './keys';
import { cleanText, gridFor, leafCount, type PaneGrid } from './screen';
import { deskSessions, headStatus, urgencyRank, type StatusBadge } from './sidebar';
import type { DeskItem } from './types';

/** 칸 자리의 가장 작은 길이. 칸이 이보다 많은 탭은 잎 수만큼이다 */
export const SLOT_COUNT = 4;
/** 셸 칸의 id(shell:1, shell:2 …). 세션이 아니라 desk가 직접 든 가상 터미널이다(#873) */
export const SHELL_ID = 'shell:';

export function isShellId(id: string | undefined): id is string {
  return id?.startsWith(SHELL_ID) === true;
}

/** 이 칸을 다른 것으로 바꿔도 되지 않는가. desk가 열어 두기만 하고 아무 글쇠도 가지 않은 셸은 비워도 잃을 것이 없다 */
function heldByShell(state: DeskState, id: string | undefined): boolean {
  return isShellId(id) && !state.freshShells?.includes(id);
}

export const MAX_TABS_PER_SPACE = 12;
export const MAX_TAB_NAME = 64;

export interface TabMeta {
  id: string;
  /** 탭이 딸린 스페이스(프로젝트 이름). 아직 정해지지 않았으면 빈 글 */
  space: string;
  name?: string;
}

export interface TabPanes {
  grid: PaneGrid;
  slots: Array<string | undefined>;
  focus: number;
  zoom: boolean;
}

/** 저장하는 탭 하나. slots의 길이는 잎 수이고 셸·활동 기록 칸은 빈 칸이다 */
export interface SavedTab extends TabMeta, TabPanes {}

export interface LastTab {
  space: string;
  tab: string;
}

/** desk가 저장할 것 전부 */
export interface TabsSnapshot {
  tabs: SavedTab[];
  tab: string;
  lastTab: LastTab[];
  sidebarHidden: boolean;
  flagged: string[];
  unseenDone: string[];
}

export function newTabId(): string {
  return randomBytes(4).toString('hex');
}

export function emptyPanes(): TabPanes {
  return { grid: 'pane', slots: Array.from({ length: SLOT_COUNT }, () => undefined), focus: 0, zoom: false };
}

function padded(slots: ReadonlyArray<string | undefined>, leaves: number): Array<string | undefined> {
  return Array.from({ length: Math.max(SLOT_COUNT, leaves, slots.length) }, (_, at) => slots[at]);
}

export function currentTab(state: DeskState): TabMeta {
  return state.tabs.find((tab) => tab.id === state.tab) ?? { id: state.tab, space: '' };
}

export function currentPanes(state: DeskState): TabPanes {
  return { grid: gridFor(state.layout, state.grid), slots: [...state.slots], focus: state.focus, zoom: state.zoom === true };
}

/** 모든 탭과 그 칸(탭 줄의 차례). 고른 탭의 칸은 상태의 것이다 */
export function allPanes(state: DeskState): Array<{ tab: TabMeta; panes: TabPanes }> {
  return state.tabs.map((tab) => ({ tab, panes: tab.id === state.tab ? currentPanes(state) : (state.parked.find((entry) => entry.id === tab.id)?.panes ?? emptyPanes()) }));
}

/** 모든 탭의 칸에 있는 것(가려 둔 셸 포함) */
export function allSlots(state: DeskState): string[] {
  return allPanes(state).flatMap((entry) => entry.panes.slots.filter((id): id is string => id !== undefined));
}

export function spaceTabs(state: DeskState, space: string): TabMeta[] {
  return state.tabs.filter((tab) => tab.space === space);
}

function remember(lastTab: readonly LastTab[], space: string, tab: string): LastTab[] {
  return [...lastTab.filter((entry) => entry.space !== space), { space, tab }];
}

/** 그 스페이스에서 마지막으로 본 탭(없으면 첫 탭) */
function lastTabOf(state: DeskState, space: string): TabMeta | undefined {
  const tabs = spaceTabs(state, space);
  const last = state.lastTab.find((entry) => entry.space === space)?.tab;
  return tabs.find((tab) => tab.id === last) ?? tabs[0];
}

/** 고른 탭을 바꾼다. 지금 칸은 parked로 가고 그 탭의 칸이 상태로 온다. 복사 모드는 끝난다 */
export function showTab(state: DeskState, id: string): DeskState {
  if (id === state.tab) return state;
  const tab = state.tabs.find((entry) => entry.id === id);
  const target = state.parked.find((entry) => entry.id === id);
  if (!tab || !target) return state;
  const leaves = leafCount(target.panes.grid);
  return {
    ...state,
    tab: id,
    parked: [...state.parked.filter((entry) => entry.id !== id), { id: state.tab, panes: currentPanes(state) }],
    lastTab: remember(state.lastTab, tab.space, id),
    grid: target.panes.grid,
    layout: leaves,
    slots: padded(target.panes.slots, leaves),
    focus: Math.min(target.panes.focus, leaves - 1),
    zoom: target.panes.zoom,
    copy: undefined,
  };
}

/** 그 스페이스의 끝에 빈 탭을 만든다. 화면은 옮기지 않는다 */
export function createTab(state: DeskState, space: string, id = newTabId()): { state: DeskState; id: string } | { error: string } {
  if (spaceTabs(state, space).length >= MAX_TABS_PER_SPACE) return { error: `스페이스마다 탭은 ${MAX_TABS_PER_SPACE}개까지입니다` };
  const after = state.tabs.findLastIndex((tab) => tab.space === space);
  const at = after < 0 ? state.tabs.length : after + 1;
  return { id, state: { ...state, tabs: [...state.tabs.slice(0, at), { id, space }, ...state.tabs.slice(at)], parked: [...state.parked, { id, panes: emptyPanes() }] } };
}

/** 그 스페이스의 마지막 탭으로 간다. 없으면 새 탭을 만든다. 지금 탭의 스페이스가 비어 있으면 그 스페이스를 준다 */
export function showSpace(state: DeskState, space: string): DeskState {
  const here = currentTab(state);
  if (here.space === space) return state;
  if (here.space === '') return adoptSpace(state, space);
  const tab = lastTabOf(state, space);
  if (tab) return showTab(state, tab.id);
  const made = createTab(state, space);
  return 'error' in made ? state : showTab(made.state, made.id);
}

function adoptSpace(state: DeskState, space: string): DeskState {
  return { ...state, tabs: state.tabs.map((tab) => (tab.id === state.tab ? { ...tab, space } : tab)), lastTab: remember(state.lastTab, space, state.tab) };
}

/** 탭을 닫는다. 고른 탭이면 옆 탭(다음, 없으면 앞)으로 간다. 스페이스의 마지막 탭이면 빈 탭 하나가 남는다 */
export function closeTab(state: DeskState, id: string): DeskState {
  const tab = state.tabs.find((entry) => entry.id === id);
  if (!tab) return state;
  let next = state;
  if (id === state.tab) {
    const siblings = spaceTabs(state, tab.space);
    const at = siblings.findIndex((entry) => entry.id === id);
    const neighbor = siblings[at + 1] ?? siblings[at - 1];
    if (neighbor) next = showTab(state, neighbor.id);
    else {
      // 옆 탭이 없으면 그 스페이스의 탭은 이것 하나라 상한에 걸리지 않는다
      const made = createTab(state, tab.space);
      if ('error' in made) return state;
      next = showTab(made.state, made.id);
    }
  }
  return {
    ...next,
    tabs: next.tabs.filter((entry) => entry.id !== id),
    parked: next.parked.filter((entry) => entry.id !== id),
    lastTab: next.lastTab.filter((entry) => entry.tab !== id),
  };
}

/** 같은 스페이스의 다음(1)·앞(-1) 탭. 끝에서 돈다 */
export function cycleTab(state: DeskState, by: 1 | -1): DeskState {
  const tabs = spaceTabs(state, currentTab(state).space);
  if (tabs.length < 2) return state;
  const at = tabs.findIndex((tab) => tab.id === state.tab);
  return showTab(state, tabs[(at + by + tabs.length) % tabs.length]!.id);
}

/** 고른 탭을 같은 스페이스 안에서 앞(-1)뒤(1)로 옮긴다 */
export function moveTab(state: DeskState, by: 1 | -1): DeskState {
  const tabs = spaceTabs(state, currentTab(state).space);
  const at = tabs.findIndex((tab) => tab.id === state.tab);
  const other = tabs[at + by];
  if (!other) return state;
  const current = tabs[at]!;
  return { ...state, tabs: state.tabs.map((tab) => (tab.id === current.id ? other : tab.id === other.id ? current : tab)) };
}

/** 탭을 끌어 같은 스페이스의 다른 탭 위에 놓는다 */
export function dropTab(state: DeskState, from: string, to: string): DeskState {
  const source = state.tabs.find((tab) => tab.id === from);
  const target = state.tabs.findIndex((tab) => tab.id === to);
  if (!source || target < 0 || from === to || state.tabs[target]!.space !== source.space) return state;
  const rest = state.tabs.filter((tab) => tab.id !== from);
  return { ...state, tabs: [...rest.slice(0, target), source, ...rest.slice(target)] };
}

/** 탭 이름을 바꾼다. 제어 글자는 지우고 64자까지다. 비우면 이름을 지운다 */
export function renameTab(state: DeskState, id: string, name: string): DeskState {
  const clean = [...cleanText(name).replace(/\n/g, ' ').trim()].slice(0, MAX_TAB_NAME).join('').trim();
  return { ...state, tabs: state.tabs.map((tab) => (tab.id === id ? { id: tab.id, space: tab.space, ...(clean ? { name: clean } : {}) } : tab)) };
}

/** 고르지 않은 탭에서 이 세션들을 뺀다 */
export function removeSessions(state: DeskState, ids: ReadonlySet<string>): DeskState {
  return { ...state, parked: state.parked.map((entry) => ({ id: entry.id, panes: { ...entry.panes, slots: entry.panes.slots.map((id) => (id !== undefined && ids.has(id) ? undefined : id)) } })) };
}

/** 목록에서 사라진 스페이스에 셸이 든 탭이 있으면(고른 탭이 아닐 때) 지금 스페이스의 끝으로 옮긴다. 살아 있는 셸에는 늘 갈 수 있다 */
export function adoptOrphanTabs(state: DeskState): DeskState {
  const spaces = new Set(deskSessions(state.items).map((item) => item.projectName));
  // 고른 탭은 스페이스 조건에서 빠진다
  const orphans = state.tabs.filter((tab) => !spaces.has(tab.space) && tab.space !== currentTab(state).space && state.parked.find((entry) => entry.id === tab.id)?.panes.slots.some(isShellId));
  if (orphans.length === 0) return state;
  const here = currentTab(state).space;
  const moved = orphans.map((tab) => ({ ...tab, space: here }));
  const rest = state.tabs.filter((tab) => !orphans.some((orphan) => orphan.id === tab.id));
  const after = rest.findLastIndex((tab) => tab.space === here);
  return { ...state, tabs: [...rest.slice(0, after + 1), ...moved, ...rest.slice(after + 1)] };
}

/** 같은 탭 안에서 세션을 놓을 자리를 고르는 법: 고른 칸 / 빈 칸 먼저 / 셸이 없는 칸 */
export type OpenHow = 'focus' | 'empty' | 'non-shell';

export interface Opened {
  state: DeskState;
  /** already: 이미 열린 칸으로 갔다. shell-taken: 고른 칸에 셸이 있다. full: 놓을 칸이 없다 */
  result: 'already' | 'opened' | 'shell-taken' | 'full';
}

function leafSlot(panes: TabPanes, id: string): number {
  return panes.slots.slice(0, leafCount(panes.grid)).indexOf(id);
}

function free(state: DeskState): number {
  const notShell = (at: number) => at < state.layout && !heldByShell(state, state.slots[at]);
  const empty = state.slots.findIndex((id, at) => at < state.layout && id === undefined);
  if (empty >= 0) return empty;
  if (notShell(state.focus)) return state.focus;
  return state.slots.findIndex((_, at) => notShell(at));
}

function put(state: DeskState, slot: number, id: string): DeskState {
  const slots = [...state.slots];
  slots[slot] = id;
  return { ...state, slots, focus: slot };
}

/**
 * 다른 스페이스의 세션을 열 때(Enter, j, 빠른 전환, 새 요청 …) 그 스페이스의 탭으로 옮겨 가는가. 이 결정은 여기서만 한다.
 * false를 내면 지금 탭에 연다. 다른 탭에 이미 열린 세션은 이 값과 상관없이 그 탭으로 간다(openSession의 첫 단계)
 */
export function followsToSpace(space: string | undefined, here: string): boolean {
  return space !== undefined && here !== '' && space !== here;
}

/**
 * 세션을 여는 길 하나(ADR-375).
 * 1. 어느 탭이든 이미 열려 있으면 그 탭으로 가서 그 칸을 고른다.
 * 2. 지금 스페이스의 세션이면 지금 탭에서 how대로 연다.
 * 3. 다른 스페이스의 세션이면 그 스페이스의 마지막 탭에서 빈 칸, 고른 칸, 셸이 없는 칸 차례로 연다. 셸뿐이면 새 탭이다
 */
export function openSession(state: DeskState, id: string, options: { how: OpenHow; space?: string }): Opened {
  for (const { tab, panes } of allPanes(state)) {
    const at = leafSlot(panes, id);
    if (at >= 0) return { state: { ...showTab(state, tab.id), focus: at }, result: 'already' };
  }
  const space = options.space ?? deskSessions(state.items).find((item) => item.id === id)?.projectName;
  const here = currentTab(state).space;
  if (space === undefined || !followsToSpace(space, here)) {
    const base = space !== undefined && here === '' ? adoptSpace(state, space) : state;
    let slot = base.focus;
    if (options.how === 'empty') {
      const empty = base.zoom || base.slots[base.focus] === undefined ? -1 : base.slots.findIndex((value, at) => value === undefined && at < base.layout);
      if (empty >= 0) slot = empty;
    }
    if (heldByShell(base, base.slots[slot])) {
      if (options.how !== 'non-shell') return { state, result: 'shell-taken' };
      slot = base.slots.findIndex((value, at) => at < base.layout && !heldByShell(base, value));
      if (slot < 0) return { state, result: 'full' };
    }
    return { state: put(base, slot, id), result: 'opened' };
  }
  const tab = lastTabOf(state, space);
  if (tab) {
    const there = showTab(state, tab.id);
    const slot = free(there);
    if (slot >= 0) return { state: put(there, slot, id), result: 'opened' };
  }
  const made = createTab(state, space);
  if ('error' in made) return { state, result: 'full' };
  return { state: put(showTab(made.state, made.id), 0, id), result: 'opened' };
}

/** 칸에 든 것을 그 자리에서 바꾼다(셸 칸이 세션이 될 때). 어느 탭에 있든 화면은 옮기지 않는다. space는 그 탭의 스페이스가 비어 있을 때만 쓴다 */
export function replacePane(state: DeskState, from: string, to: string, space: string): DeskState {
  const found = allPanes(state).find(({ panes }) => leafSlot(panes, from) >= 0);
  if (!found) return state;
  const swap = (slots: ReadonlyArray<string | undefined>) => slots.map((id) => (id === from ? to : id));
  const named = found.tab.space === '' ? { tabs: state.tabs.map((tab) => (tab.id === found.tab.id ? { ...tab, space } : tab)), lastTab: remember(state.lastTab, space, found.tab.id) } : {};
  return { ...state, ...named, slots: swap(state.slots), parked: state.parked.map((entry) => ({ id: entry.id, panes: { ...entry.panes, slots: swap(entry.panes.slots) } })) };
}

/** 앞글쇠 O: 고른 세션을 다른 탭에서 빼 지금 탭에 가져온다 */
export function bringSession(state: DeskState, id: string): Opened {
  const at = leafSlot(currentPanes(state), id);
  if (at >= 0) return { state: { ...state, focus: at }, result: 'already' };
  const slot = free(state);
  if (slot < 0) return { state, result: 'full' };
  return { state: put(removeSessions(state, new Set([id])), slot, id), result: 'opened' };
}

/**
 * 새 요청의 답이 오기 전에 사람이 탭을 바꿨다: 세션을 그 스페이스의 탭에 놓기만 하고 화면은 옮기지 않는다.
 * preferred는 요청을 보낸 때의 탭이다
 */
export function placeQuietly(state: DeskState, id: string, space: string, preferred: string): DeskState {
  if (allPanes(state).some(({ panes }) => leafSlot(panes, id) >= 0)) return state;
  const others = spaceTabs(state, space).filter((tab) => tab.id !== state.tab);
  const target = others.find((tab) => tab.id === preferred) ?? others.find((tab) => tab.id === lastTabOf(state, space)?.id) ?? others[0];
  if (target) {
    const panes = state.parked.find((entry) => entry.id === target.id)!.panes;
    const leaves = leafCount(panes.grid);
    const slots = [...panes.slots];
    // 보이지 않는 탭이라 빈 칸을 먼저 쓴다. 없으면 고른 칸, 셸이 없는 칸 차례다
    let slot = slots.findIndex((value, at) => at < leaves && value === undefined);
    if (slot < 0) slot = isShellId(slots[panes.focus]) ? slots.findIndex((value, at) => at < leaves && !isShellId(value)) : panes.focus;
    if (slot >= 0) {
      slots[slot] = id;
      return { ...state, parked: state.parked.map((entry) => (entry.id === target.id ? { id: target.id, panes: { ...panes, slots, focus: slot } } : entry)) };
    }
  } else if (currentTab(state).space === space) {
    const empty = state.slots.findIndex((value, at) => value === undefined && at < state.layout);
    if (empty >= 0) {
      const slots = [...state.slots];
      slots[empty] = id;
      return { ...state, slots };
    }
  }
  const made = createTab(state, space);
  if ('error' in made) return state;
  return {
    ...made.state,
    parked: made.state.parked.map((entry) => (entry.id === made.id ? { id: made.id, panes: { ...entry.panes, slots: padded([id], 1) } } : entry)),
  };
}

export interface TabStatus {
  /** 그 탭에 열린 세션 가운데 가장 급한 것의 상태. 세션이 없으면 없다 */
  badge?: StatusBadge;
  rank: number;
  /** 알린 뒤 아직 보지 않은 세션이 있다 */
  flagged: boolean;
}

/** 탭의 상태. 셸·활동 기록·목록에 없는 세션은 세지 않는다. 같은 급이면 앞 칸 것이다 */
export function tabStatus(items: readonly DeskItem[], unseen: ReadonlySet<string>, flagged: ReadonlySet<string>, panes: TabPanes): TabStatus {
  let top: DeskItem | undefined;
  let rank = -1;
  let marked = false;
  for (const id of panes.slots.slice(0, leafCount(panes.grid))) {
    const item = id === undefined ? undefined : items.find((entry) => entry.id === id);
    if (!item) continue;
    if (flagged.has(item.id)) marked = true;
    const mine = urgencyRank(item, unseen.has(item.id));
    if (mine > rank) {
      rank = mine;
      top = item;
    }
  }
  return { ...(top ? { badge: headStatus(top, unseen.has(top.id)) } : {}), rank: Math.max(0, rank), flagged: marked };
}
