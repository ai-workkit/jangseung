import { describe, expect, it } from 'vitest';
import { insideLoaded, openInside } from './inside';
import { handleInput, initialState, prunePins, type DeskState } from './keys';
import { renderTabBar, tabBarLayout } from './tab-bar';
import { adoptOrphanTabs, allPanes, bringSession, closeTab, createTab, currentTab, cycleTab, dropTab, moveTab, openSession, placeQuietly, renameTab, showTab, spaceTabs, tabStatus, MAX_TABS_PER_SPACE } from './tabs';
import type { DeskItem } from './types';

const item = (id: string, projectName = 'shop', patch: Partial<DeskItem> = {}): DeskItem => ({ kind: 'session', id, title: `요청 ${id}`, projectName, state: 'idle', backend: 'claude-code', lastActivityAt: new Date().toISOString(), ...patch });

const base = (items: DeskItem[] = [item('a'), item('b'), item('x', 'blog')]): DeskState => ({ ...initialState(), items });

/** 지금 탭의 세션을 넣은 뒤 그 스페이스에 새 탭을 만들어 연다 */
function newTab(state: DeskState, space = currentTab(state).space): DeskState {
  const made = createTab(state, space);
  if ('error' in made) throw new Error(made.error);
  return showTab(made.state, made.id);
}

const open = (state: DeskState, id: string, how: 'focus' | 'empty' | 'non-shell' = 'focus') => openSession(state, id, { how }).state;

describe('탭(#2008)', () => {
  it('처음 상태는 탭 하나이고 연 세션의 스페이스를 갖는다', () => {
    const state = open(base(), 'a');
    expect(state.tabs).toHaveLength(1);
    expect(currentTab(state).space).toBe('shop');
    expect(state.slots[0]).toBe('a');
  });

  it('탭을 바꾸면 칸 배치·고른 칸·크게 보기가 탭마다 남는다', () => {
    let state: DeskState = { ...open(base(), 'a'), layout: 2, grid: 'pane', focus: 1, zoom: true };
    state = open({ ...state, zoom: true }, 'b');
    const first = state.tab;
    state = newTab(state);
    expect([state.layout, state.slots[0], state.focus, state.zoom]).toEqual([1, undefined, 0, false]);
    state = showTab(state, first);
    expect([state.layout, state.slots.slice(0, 2), state.focus, state.zoom]).toEqual([2, ['a', 'b'], 1, true]);
    expect(state.parked.map((entry) => entry.id)).not.toContain(first);
    expect(allPanes(state)).toHaveLength(2);
  });

  it('세션은 칸 하나에만 있다: 다른 탭에 열린 세션을 열면 그 탭으로 간다', () => {
    let state = open(base(), 'a');
    const first = state.tab;
    state = open(newTab(state), 'b');
    const result = openSession(state, 'a', { how: 'focus' });
    expect(result.result).toBe('already');
    expect(result.state.tab).toBe(first);
    expect(allPanes(result.state).flatMap((entry) => entry.panes.slots).filter((id) => id === 'a')).toHaveLength(1);
  });

  it('다른 스페이스의 세션은 그 스페이스의 마지막 탭에 연다. 없으면 새 탭이다', () => {
    let state = open(base(), 'a');
    const shop = state.tab;
    state = open(state, 'x');
    expect(currentTab(state).space).toBe('blog');
    expect(state.slots[0]).toBe('x');
    expect(showTab(state, shop).slots[0]).toBe('a');
    state = open(showTab(state, shop), 'x');
    expect(spaceTabs(state, 'blog')).toHaveLength(1);
  });

  it('다른 스페이스의 탭이 셸뿐이면 새 탭을 만든다', () => {
    let state = open(base([item('a'), item('x', 'blog'), item('y', 'blog')]), 'x');
    state = { ...state, slots: ['shell:1', undefined, undefined, undefined] };
    state = open(newTabFor(state, 'shop'), 'a');
    state = open(state, 'y');
    expect(spaceTabs(state, 'blog')).toHaveLength(2);
    expect(state.slots[0]).toBe('y');
  });

  it('탭 줄: 실패 표시 ×와 닫기 [x]는 색 없이도 갈린다', () => {
    const state = open(base([item('a', 'shop', { state: 'error' })]), 'a');
    const line = renderTabBar(newTab(showTab(state, state.tab)), 60).replace(/\x1b\[[0-9;]*m/g, '');
    // 고르지 않은 첫 탭은 실패, 고른 둘째 탭만 닫기를 갖는다
    expect(line.trimEnd()).toBe(' × 1  2 [x]');
  });

  it('셸이 도는 고른 칸은 덮지 않는다(지금 규칙)', () => {
    const state: DeskState = { ...open(base(), 'a'), slots: ['shell:1', undefined, undefined, undefined] };
    expect(openSession(state, 'b', { how: 'focus' }).result).toBe('shell-taken');
    expect(openSession(state, 'b', { how: 'non-shell' }).result).toBe('full');
  });

  it('탭 만들기는 스페이스마다 12개까지다', () => {
    let state = open(base(), 'a');
    for (let count = 1; count < MAX_TABS_PER_SPACE; count++) state = newTab(state);
    expect(createTab(state, 'shop')).toHaveProperty('error');
  });

  it('닫기: 옆 탭으로 가고, 마지막 탭을 닫으면 빈 탭 하나가 남는다', () => {
    let state = open(base(), 'a');
    const first = state.tab;
    state = open(newTab(state), 'b');
    state = closeTab(state, state.tab);
    expect([state.tab, state.slots[0]]).toEqual([first, 'a']);
    state = closeTab(state, first);
    expect(spaceTabs(state, 'shop')).toHaveLength(1);
    expect(state.tab).not.toBe(first);
    expect(state.slots.filter(Boolean)).toEqual([]);
  });

  it('돌기·옮기기·끌어 놓기·이름은 같은 스페이스 안에서만 한다', () => {
    let state = open(base(), 'a');
    const one = state.tab;
    state = newTab(state);
    const two = state.tab;
    state = newTab(state);
    const three = state.tab;
    state = open(state, 'x');
    state = showTab(state, three);
    expect(cycleTab(state, 1).tab).toBe(one);
    expect(cycleTab(state, -1).tab).toBe(two);
    expect(spaceTabs(moveTab(state, -1), 'shop').map((tab) => tab.id)).toEqual([one, three, two]);
    expect(spaceTabs(moveTab(state, 1), 'shop').map((tab) => tab.id)).toEqual([one, two, three]);
    expect(spaceTabs(dropTab(state, one, three), 'shop').map((tab) => tab.id)).toEqual([two, three, one]);
    expect(currentTab(renameTab(state, three, '  구현\x1b[31m ')).name).toBe('구현');
    expect(currentTab(renameTab(state, three, 'a'.repeat(100))).name).toHaveLength(64);
    expect(currentTab(renameTab(renameTab(state, three, 'x'), three, '')).name).toBeUndefined();
  });

  it('O는 고른 세션을 다른 탭에서 빼 지금 탭으로 가져온다', () => {
    let state = open(base(), 'a');
    const first = state.tab;
    state = open(newTab(state), 'b');
    state = bringSession(state, 'a').state;
    expect(state.tab).not.toBe(first);
    expect(state.slots[state.focus]).toBe('a');
    expect(showTab(state, first).slots.filter(Boolean)).toEqual([]);
  });

  it('새 요청의 답은 그사이 탭을 바꿨으면 화면을 옮기지 않고 앞 탭에 놓는다', () => {
    let state = open(base([item('a'), item('new')]), 'a');
    const sent = state.tab;
    state = newTab(state);
    const placed = placeQuietly(state, 'new', 'shop', sent);
    expect(placed.tab).toBe(state.tab);
    expect(showTab(placed, sent).slots[0]).toBe('new');
  });

  it('사라진 스페이스의 셸 탭은 지금 스페이스의 끝으로 옮긴다', () => {
    let state = open(base(), 'x');
    state = { ...state, slots: ['shell:1', undefined, undefined, undefined] };
    const shellTab = state.tab;
    state = open(newTabFor(state, 'shop'), 'a');
    const gone = adoptOrphanTabs({ ...state, items: [item('a')] });
    expect(spaceTabs(gone, 'shop').map((tab) => tab.id)).toContain(shellTab);
    expect(spaceTabs(gone, 'shop').at(-1)!.id).toBe(shellTab);
  });

  it('탭의 상태는 가장 급한 세션의 것이고 알린 뒤 안 본 세션이 있으면 표시한다', () => {
    const items = [item('a', 'shop', { state: 'working' }), item('b', 'shop', { state: 'error' }), item('c')];
    const status = tabStatus(items, new Set(), new Set(['c']), { grid: 'pane', slots: ['a'], focus: 0, zoom: false });
    expect(status.rank).toBe(1);
    const both = tabStatus(items, new Set(), new Set(['c']), { grid: { dir: 'row', ratio: 0.5, a: 'pane', b: { dir: 'row', ratio: 0.5, a: 'pane', b: 'pane' } }, slots: ['a', 'b', 'c'], focus: 0, zoom: false });
    expect([both.rank, both.flagged]).toEqual([3, true]);
    expect(tabStatus(items, new Set(), new Set(), { grid: 'pane', slots: ['shell:1'], focus: 0, zoom: false }).badge).toBeUndefined();
  });

  it('조용히 놓기: 그 스페이스 탭의 빈 칸을 먼저 쓰고, 고른 칸의 세션을 덮지 않는다', () => {
    let state: DeskState = { ...open(base(), 'a'), layout: 2, grid: { dir: 'row', ratio: 0.5, a: 'pane', b: 'pane' } };
    const sent = state.tab;
    state = newTab(state);
    const placed = placeQuietly(state, 'b', 'shop', sent);
    expect(showTab(placed, sent).slots.slice(0, 2)).toEqual(['a', 'b']);
    expect(placed.tab).toBe(state.tab);
  });

  it('조용히 놓기: 셸은 덮지 않는다', () => {
    let state: DeskState = { ...open(base(), 'a'), slots: ['shell:1', undefined, undefined, undefined] };
    const sent = state.tab;
    state = newTab(state);
    const placed = placeQuietly(state, 'b', 'shop', sent);
    expect(showTab(placed, sent).slots[0]).toBe('shell:1');
    expect(allPanes(placed).flatMap((entry) => entry.panes.slots)).toContain('b');
  });

  it('조용히 놓기: 이미 어느 칸에 있으면 아무것도 하지 않는다', () => {
    let state = open(base(), 'a');
    const sent = state.tab;
    state = newTab(state);
    expect(placeQuietly(state, 'a', 'shop', sent)).toBe(state);
  });

  it('다른 탭으로 가면 복사 모드 상태가 없다', () => {
    let state = open(base(), 'a');
    const first = state.tab;
    state = newTab(state);
    expect(showTab({ ...state, copy: {} as never }, first).copy).toBeUndefined();
  });

  it('탭 줄이 넘치면 고른 탭이 보이고 가려진 쪽에 화살표를 둔다', () => {
    let state = open(base(), 'a');
    for (let count = 1; count < 12; count++) state = newTab(state);
    state = showTab(state, state.tabs[6]!.id);
    const layout = tabBarLayout(state, 0, 24);
    expect(layout.spots.map((spot) => spot.id)).toContain(state.tab);
    expect(layout.before && layout.after).toBeTruthy();
    expect(layout.after!.x).toBeLessThan(24);
  });

  it('다른 탭에 고정한 활동 기록은 다시 고정하지 않고 알린다', () => {
    const data = { agents: [{ id: 'main', main: true, entries: [] }] };
    const press = (state: DeskState) => handleInput({ ...state, inside: insideLoaded(openInside('a', '요청 a'), data) }, 'p').state;
    let state = press(open(base(), 'a'));
    const pin = state.slots.find((id) => id?.startsWith('pin:'))!;
    expect(pin).toBeDefined();
    state = press(newTab(state));
    expect(state.slots).not.toContain(pin);
    expect(state.inside!.note).toContain('다른 탭');
  });

  it('활동 기록 상태는 가려진 탭의 칸에 있으면 남는다', () => {
    let state: DeskState = { ...open(base(), 'a'), slots: ['pin:a:main', undefined, undefined, undefined], pins: { 'pin:a:main': { session: 'a', agent: 'main', offset: 0 } as never } };
    state = newTab(state);
    expect(prunePins(state).pins).toHaveProperty('pin:a:main');
    expect(handleInput(state, '\x02l').state.pins).toHaveProperty('pin:a:main');
  });
});

function newTabFor(state: DeskState, space: string): DeskState {
  return newTab(state, space);
}
