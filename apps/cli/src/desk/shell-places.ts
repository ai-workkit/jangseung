/** desk를 다시 켰을 때 돌고 있던 셸을 놓을 자리를 정한다 */
import { leafCount } from './screen';
import type { DeskState } from './keys';
import type { ShellRecord } from './shell-keep';
import { allPanes, allSlots, createTab, currentTab, isShellId, SHELL_ID, type TabPanes } from './tabs';

/** 셸이 들어갈 칸. 있던 자리가 비었으면 그 자리, 아니면 지금 탭과 다른 탭의 보이는 빈 칸 차례다 */
function slotFor(state: DeskState, record: ShellRecord): { tab: string; slot: number } | undefined {
  const all = allPanes(state);
  const was = all.find(({ tab }) => tab.id === record.tab);
  const slot = record.slot ?? -1;
  if (was && slot >= 0 && slot < was.panes.slots.length && was.panes.slots[slot] === undefined) return { tab: was.tab.id, slot };
  const empty = (panes: TabPanes) => panes.slots.findIndex((id, at) => id === undefined && at < leafCount(panes.grid));
  for (const { tab, panes } of [...all.filter((entry) => entry.tab.id === state.tab), ...all.filter((entry) => entry.tab.id !== state.tab)]) {
    const at = empty(panes);
    if (at >= 0) return { tab: tab.id, slot: at };
  }
  return undefined;
}

function put(state: DeskState, tab: string, slot: number, id: string): DeskState {
  const fill = (slots: ReadonlyArray<string | undefined>) => slots.map((had, at) => (at === slot ? id : had));
  if (tab === state.tab) return { ...state, slots: fill(state.slots) };
  return { ...state, parked: state.parked.map((entry) => (entry.id === tab ? { ...entry, panes: { ...entry.panes, slots: fill(entry.panes.slots) } } : entry)) };
}

/** 셸마다 칸 id와 자리를 준다. 놓을 곳이 없는 셸은 placed에 없다(셸은 계속 돈다) */
export function placeShells(state: DeskState, records: readonly ShellRecord[]): { state: DeskState; placed: Array<{ key: string; id: string }> } {
  const taken = new Set(allSlots(state));
  // 전에 쓰던 칸 id를 지킨다. 두 desk가 같은 id를 줬으면 뒤의 것만 새로 받는다
  const numbers = records.map((record) => (isShellId(record.pane) ? Number(record.pane.slice(SHELL_ID.length)) : 0));
  let last = Math.max(0, ...numbers.filter(Number.isSafeInteger));
  const placed: Array<{ key: string; id: string }> = [];
  for (const [at, record] of records.entries()) {
    let spot = slotFor(state, record);
    if (!spot) {
      const made = createTab(state, currentTab(state).space);
      if ('error' in made) continue;
      state = made.state;
      spot = { tab: made.id, slot: 0 };
    }
    const number = numbers[at]!;
    const old = `${SHELL_ID}${number}`;
    const id = Number.isSafeInteger(number) && number > 0 && !taken.has(old) ? old : `${SHELL_ID}${++last}`;
    taken.add(id);
    placed.push({ key: record.key, id });
    state = put(state, spot.tab, spot.slot, id);
  }
  return { state, placed };
}
