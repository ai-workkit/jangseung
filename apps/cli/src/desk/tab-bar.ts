/**
 * 탭 줄과 「+ 탭」의 자리·그리기(ADR-375). 그리기와 마우스가 같은 셈을 쓰도록 자리를 여기서만 정한다.
 * 화면에 내는 글은 모두 DeskState에서만 온다(메모의 가림이 상태를 훑는다, ADR-373)
 */
import { clipWords } from './cards';
import type { DeskState } from './keys';
import { stringWidth } from './screen';
import { allPanes, currentTab, tabStatus, type TabStatus } from './tabs';
import { bg, BOLD, DEFAULT_THEME, fg, RESET } from './theme';
import { statusMark } from './widgets';

export const PLUS_TAB = '+ 탭';
/** 고른 탭의 닫기. 상태 기호 「×」(실패, 사이드바와 같다)와 색 없이도 갈라지게 대괄호를 두른다 */
export const CLOSE_TAB = '[x]';
/** 탭 줄과 닫기 확인에서 이름을 자르는 폭 */
export const TAB_NAME_WIDTH = 20;

/** 칸 화면인가(본문을 덮은 화면이 없다). 「+ 탭」과 탭 마우스는 여기서만 있다 */
export function paneScreen(state: DeskState): boolean {
  return !(state.view || state.records || state.detail || state.help || state.settings || state.changes || state.folder || state.runtime || state.fleets || state.requirements || state.switcher || state.inside || state.tree || state.plans);
}

interface Entry {
  id: string;
  /** 점·표시를 뺀 글: `1 구현` */
  label: string;
  status: TabStatus;
  current: boolean;
  width: number;
}

function entries(state: DeskState): Entry[] {
  const space = currentTab(state).space;
  const unseen = new Set(state.unseenDone ?? []);
  const flagged = new Set(state.flagged ?? []);
  return allPanes(state)
    .filter(({ tab }) => tab.space === space)
    .map(({ tab, panes }, at) => {
      const status = tabStatus(state.items, unseen, flagged, panes);
      const current = tab.id === state.tab;
      const label = tab.name ? `${at + 1} ${clipWords(tab.name, TAB_NAME_WIDTH)}` : `${at + 1}`;
      // 빈칸 + (점 빈칸) + 이름 + (!) + (고른 탭의 ' [x]') + 빈칸
      const width = 1 + (status.badge ? 2 : 0) + stringWidth(label) + (status.flagged ? 1 : 0) + (current ? CLOSE_TAB.length + 1 : 0) + 1;
      return { id: tab.id, label, status, current, width };
    });
}

export interface TabSpot {
  id: string;
  x: number;
  width: number;
  /** 고른 탭의 닫기가 시작하는 화면 열. 폭은 CLOSE_TAB만큼이다 */
  close?: number;
}

export interface TabBar {
  spots: TabSpot[];
  /** 앞·뒤에 가려진 탭이 있을 때의 ‹ › 자리와 가려진 것 가운데 급한 것이 있는지 */
  before?: { x: number; urgent: boolean; id: string };
  after?: { x: number; urgent: boolean; id: string };
}

/** 탭 줄의 자리. x0부터 width칸이다. 넘치면 고른 탭이 보이게 ‹ ›를 두고 잘라 낸다 */
export function tabBarLayout(state: DeskState, x0: number, width: number): TabBar & { entries: Entry[] } {
  const all = entries(state);
  const total = all.reduce((sum, entry) => sum + entry.width, 0);
  const at = Math.max(0, all.findIndex((entry) => entry.current));
  let from = 0;
  let to = all.length;
  if (total > width) {
    from = at;
    to = at + 1;
    let used = all[at]!.width + 2;
    for (;;) {
      if (to < all.length && used + all[to]!.width <= width) used += all[to++]!.width;
      else if (from > 0 && used + all[from - 1]!.width <= width) used += all[--from]!.width;
      else break;
    }
  }
  const urgent = (list: Entry[]) => list.some((entry) => entry.status.rank >= 3);
  let x = x0;
  const bar: TabBar = { spots: [] };
  if (from > 0) bar.before = { x: x++, urgent: urgent(all.slice(0, from)), id: all[from - 1]!.id };
  for (const entry of all.slice(from, to)) {
    bar.spots.push({ id: entry.id, x, width: entry.width, ...(entry.current ? { close: x + entry.width - 1 - CLOSE_TAB.length } : {}) });
    x += entry.width;
  }
  if (to < all.length) bar.after = { x, urgent: urgent(all.slice(to)), id: all[to]!.id };
  return { ...bar, entries: all.slice(from, to) };
}

/** 탭 줄 한 줄. 보이는 폭은 width칸이다 */
export function renderTabBar(state: DeskState, width: number): string {
  const theme = state.theme ?? DEFAULT_THEME;
  const layout = tabBarLayout(state, 0, width);
  const chrome = bg(theme, 'chrome');
  const arrow = (mark: string, urgent: boolean) => `${chrome}${fg(theme, urgent ? 'yellow' : 'muted')}${mark}${RESET}`;
  let line = layout.before ? arrow('‹', layout.before.urgent) : '';
  let used = layout.before ? 1 : 0;
  for (const entry of layout.entries) {
    // 아주 좁으면 고른 탭 하나도 다 들어가지 않는다
    if (used + entry.width > width) break;
    const back = entry.current ? bg(theme, 'active') : chrome;
    const mark = entry.status.badge ? `${statusMark(entry.status.badge, theme)}${back} ` : '';
    const name = `${fg(theme, entry.current ? 'text' : 'muted')}${entry.current ? BOLD : ''}${entry.label}${RESET}${back}`;
    const flag = entry.status.flagged ? `${fg(theme, 'yellow')}!${RESET}${back}` : '';
    const close = entry.current ? `${fg(theme, 'muted')} ${CLOSE_TAB}${RESET}${back}` : '';
    line += `${back} ${mark}${name}${flag}${close} ${RESET}`;
    used += entry.width;
  }
  if (layout.after && used < width) {
    line += arrow('›', layout.after.urgent);
    used += 1;
  }
  return `${line}${chrome}${' '.repeat(Math.max(0, width - used))}${RESET}`;
}
