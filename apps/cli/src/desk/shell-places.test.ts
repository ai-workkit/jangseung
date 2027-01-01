import { describe, expect, it } from 'vitest';
import { initialState, type DeskState } from './keys';
import { PRESET_GRIDS } from './screen';
import { placeShells } from './shell-places';
import { allPanes, createTab, emptyPanes, MAX_TABS_PER_SPACE } from './tabs';

/** 탭 a(고른 탭, 2칸)와 b(1칸) */
function state(a: Array<string | undefined> = [], b: Array<string | undefined> = []): DeskState {
  const pad = (slots: Array<string | undefined>) => Array.from({ length: 4 }, (_, at) => slots[at]);
  return {
    ...initialState(),
    tab: 'a',
    tabs: [
      { id: 'a', space: 'shop' },
      { id: 'b', space: 'shop' },
    ],
    parked: [{ id: 'b', panes: { ...emptyPanes(), slots: pad(b) } }],
    grid: PRESET_GRIDS[2],
    layout: 2,
    slots: pad(a),
  };
}
const slotsOf = (next: DeskState, tab: string) => allPanes(next).find((entry) => entry.tab.id === tab)!.panes.slots;

describe('돌고 있던 셸의 자리', () => {
  it('있던 탭과 칸이 비어 있으면 그 자리에 그 id로 놓는다', () => {
    const { state: next, placed } = placeShells(state(['s1']), [
      { key: 'k1', dir: '/w', pane: 'shell:2', tab: 'b', slot: 0 },
      { key: 'k2', dir: '/w', pane: 'shell:5', tab: 'a', slot: 1 },
    ]);
    expect(placed).toEqual([
      { key: 'k1', id: 'shell:2' },
      { key: 'k2', id: 'shell:5' },
    ]);
    expect(slotsOf(next, 'a')).toEqual(['s1', 'shell:5', undefined, undefined]);
    expect(slotsOf(next, 'b')[0]).toBe('shell:2');
  });

  it('그 자리에 세션이 있으면 덮지 않고 지금 탭, 다른 탭의 빈 칸 차례로 놓는다', () => {
    const at = { dir: '/w', tab: 'a', slot: 0 };
    const { state: next } = placeShells(state(['s1']), [
      { key: 'k1', pane: 'shell:1', ...at },
      { key: 'k2', pane: 'shell:2', ...at },
    ]);
    expect(slotsOf(next, 'a').slice(0, 2)).toEqual(['s1', 'shell:1']);
    expect(slotsOf(next, 'b')[0]).toBe('shell:2');
  });

  it('빈 칸이 없으면 새 탭을 만들고, 탭도 더 만들 수 없으면 놓지 않는다', () => {
    const shell = { key: 'k1', dir: '/w' };
    const full = state(['s1', 's2'], ['s3']);
    const { state: next, placed } = placeShells(full, [shell]);
    expect(placed).toEqual([{ key: 'k1', id: 'shell:1' }]);
    expect(next.tabs).toHaveLength(3);
    expect(next.tab).toBe('a');
    let crowded = full;
    for (let at = full.tabs.length; at < MAX_TABS_PER_SPACE; at++) {
      const made = createTab(crowded, 'shop');
      if ('error' in made) throw new Error(made.error);
      crowded = { ...made.state, parked: made.state.parked.map((entry) => (entry.id === made.id ? { ...entry, panes: { ...entry.panes, slots: ['s', undefined, undefined, undefined] } } : entry)) };
    }
    expect(placeShells(crowded, [shell])).toEqual({ state: crowded, placed: [] });
  });

  it('두 desk가 같은 칸 id를 줬으면 뒤의 셸은 새 id를 받는다', () => {
    const { placed } = placeShells(state(), [
      { key: 'k1', dir: '/w', pane: 'shell:3', tab: 'a', slot: 0 },
      { key: 'k2', dir: '/w', pane: 'shell:3', tab: 'a', slot: 1 },
      { key: 'k3', dir: '/w', pane: 'shell:x' },
    ]);
    expect(placed.map(({ id }) => id)).toEqual(['shell:3', 'shell:4', 'shell:5']);
  });
});
