import { describe, expect, it } from 'vitest';
import { needsYou, spaceScreen } from './cards';
import { handleInput, initialState, type DeskState } from './keys';
import { sidebarView } from './render';
import { stripAnsi } from './screen';
import { deskSessions, sidebarRows } from './sidebar';
import type { DeskItem } from './types';

// #1980: 켰을 때 오래전에 끝난 세션이 아니라 지금 볼 것이 먼저 보이게 한다
const DAY = 86_400_000;
const at = (ms: number) => new Date(Date.now() - ms).toISOString();
const item = (id: string, patch: Partial<DeskItem> = {}): DeskItem => ({ kind: 'session', id, title: `요청 ${id}`, projectName: 'shop', state: 'idle', backend: 'claude-code', lastActivityAt: at(60_000), ...patch });
const old = (id: string, patch: Partial<DeskItem> = {}) => item(id, { lastActivityAt: at(90 * DAY), ...patch });
const passed = { state: 'passed' as const, checkpoints: 1 };
const side = (items: DeskItem[], selected = 0, slots = new Map<string, number>(), flagged = new Set<string>(), unseen = new Set<string>()) =>
  sidebarRows(items, selected, slots, 40, flagged, undefined, unseen);
const titles = (rows: ReturnType<typeof sidebarRows>) => rows.map((row) => stripAnsi(row.text)).join('\n');
const press = (state: DeskState, ...keys: string[]) => keys.reduce((next, key) => handleInput(next, key).state, state);
const PREFIX = '\x02';
const UP = '\x1b[A';
const DOWN = '\x1b[B';
const RIGHT = '\x1b[C';
const LEFT = '\x1b[D';
/** 화면에서 바탕색으로 칠할 사이드바 줄 */
const highlighted = (state: DeskState) => sidebarView(state, { cols: 120, rows: 40 }).rows.filter((row) => row.selected).map((row) => stripAnsi(row.text).trim());

describe('확인 필요에 안 본 통과를 함께 보인다', () => {
  const items = [item('seen', { gate: passed }), item('pass', { gate: passed }), item('fail', { state: 'error' }), item('wait', { terminal: { cli: 'up', waiting: 'question' } }), item('noGate')];

  it('차례는 답 대기 → 실패 → 안 본 통과이고, 본 통과와 판정 없이 끝난 것은 올리지 않는다', () => {
    const list = needsYou({ items, unseenDone: ['pass', 'noGate'] }, Date.now());
    expect(list.map((entry) => entry.item.id)).toEqual(['wait', 'fail', 'pass']);
    expect(list.at(-1)!.status.label).toBe('검증 통과');
  });

  it('오래돼도 안 본 통과는 보이고, 제목 줄의 수와 숫자 고르기가 맞는다', () => {
    const state: DeskState = { ...initialState(), view: 'space', items: [item('busy', { state: 'working' }), old('pass', { gate: passed }), item('fail', { state: 'error' })], unseenDone: ['pass'] };
    const screen = spaceScreen(state, { x: 0, y: 0, w: 100, h: 40 }).lines.map(stripAnsi).join('\n');
    expect(screen).toContain('확인 필요 2');
    expect(screen).toMatch(/2 {2}요청 pass · shop {2}검증 통과/);
    const picked = press(state, '2');
    expect(deskSessions(picked.items)[picked.selected]!.id).toBe('pass');
  });

  it('Ctrl-b j는 답 대기 → 실패 → 안 본 통과로 돌고, 멈춘 뒤에도 안 본 통과에는 간다', () => {
    let state: DeskState = { ...initialState(), items, unseenDone: ['pass'] };
    const visited: string[] = [];
    for (let i = 0; i < 3; i++) {
      state = press(state, PREFIX, 'j');
      visited.push(state.slots[state.focus]!);
    }
    expect(visited).toEqual(['wait', 'fail', 'pass']);
    const stopped = press({ ...initialState(), items: [item('pass', { state: 'stopped', gate: passed })], unseenDone: ['pass'] }, PREFIX, 'j');
    expect(stopped.slots[0]).toBe('pass');
  });
});

describe('사이드바에서 끝난 지 7일이 지난 세션을 접는다', () => {
  const items = [item('now'), old('old1'), old('old2', { state: 'stopped' }), old('old3', { state: 'error' })];

  it('스페이스마다 「지난 세션 N개」 한 줄로 접는다', () => {
    const text = titles(side(items));
    expect(text).toContain('요청 now');
    expect(text).not.toContain('요청 old');
    expect(text).toContain('지난 세션 3개');
  });

  it('도는 것, 사람을 기다리는 것, 시각을 모르는 것, 표시한 것, 안 본 것은 접지 않는다', () => {
    const kept = [
      item('now'),
      old('run', { state: 'working' }),
      old('boot', { state: 'booting' }),
      old('wait', { terminal: { cli: 'up', waiting: 'permission' } }),
      old('verify', { gate: { state: 'verifying', checkpoints: 1 } }),
      item('unknown', { lastActivityAt: '' }),
      old('flag'),
      old('unseen'),
      item('week', { lastActivityAt: at(6 * DAY) }),
    ];
    const text = titles(side(kept, 0, new Map(), new Set(['flag']), new Set(['unseen'])));
    for (const entry of kept) expect(text).toContain(entry.title);
    expect(text).not.toContain('지난 세션');
  });

  it('고른 세션과 칸에 열린 세션은 접힌 묶음에 있어도 보인다', () => {
    const rows = side(items, 1, new Map([['old2', 1]]));
    const text = titles(rows);
    expect(text).toContain('요청 old1');
    expect(text).toContain('요청 old2');
    expect(text).not.toContain('요청 old3');
    expect(text).toContain('지난 세션 1개');
    expect(rows.find((row) => row.selected)!.item).toBe(1);
  });

  it('↑↓는 접힌 세션을 건너뛰고 접은 줄에 선다. 보이는 고른 줄은 늘 하나다', () => {
    const two = [item('a'), old('old1'), item('b', { projectName: 'blog' })];
    let state: DeskState = { ...initialState(), items: two };
    state = press(state, PREFIX, DOWN);
    expect(highlighted(state)).toEqual(['▸ 지난 세션 1개']);
    state = press(state, DOWN);
    expect(state.selected).toBe(2);
    expect(highlighted(state)[0]).toContain('요청 b');
    state = press(state, UP);
    expect(state.selected).toBe(0);
    expect(highlighted(state)[0]).toContain('요청 a');
  });

  it('접은 줄에서 →나 Enter로 펴고 ←나 Enter로 접는다. 편 세션에는 ↑로 올라간다', () => {
    let state: DeskState = press({ ...initialState(), items }, PREFIX, DOWN);
    state = press(state, RIGHT);
    expect(titles(sidebarView(state, { cols: 120, rows: 40 }).rows)).toContain('요청 old1');
    expect(highlighted(state)).toEqual(['▾ 지난 세션 3개']);
    state = press(state, UP);
    expect(deskSessions(state.items)[state.selected]!.id).toBe('old3');
    // 지난 세션 줄에서 ←는 묶음을 접는다
    state = press(state, LEFT);
    expect(highlighted(state)).toEqual(['▸ 지난 세션 3개']);
    expect(state.selected).toBe(0);
    state = press(state, '\r');
    expect(highlighted(state)).toEqual(['▾ 지난 세션 3개']);
    expect(state.slots[0]).toBeUndefined();
    state = press(state, '\r');
    expect(highlighted(state)).toEqual(['▸ 지난 세션 3개']);
  });

  it('접은 줄에 서서 누른 p r ,는 안 보이는 세션을 건드리지 않는다', () => {
    const state = press({ ...initialState(), items }, PREFIX, DOWN);
    for (const key of ['p', 'r', ',']) {
      const next = press(state, key);
      expect(next.confirm).toBeUndefined();
      expect(next.rename).toBeUndefined();
    }
  });

  it('접은 줄에서 벗어난 뒤의 Ctrl-b Enter는 고른 세션을 연다', () => {
    const line = press({ ...initialState(), items }, PREFIX, DOWN);
    // p(안내만), 마우스, 붙여넣기로 사이드바 고르기를 끝낸 뒤
    for (const leave of ['p', '\x1b[<0;80;10M', '\x1b[200~a\x1b[201~']) {
      const next = press(line, leave, PREFIX, '\r');
      expect(next.slots[0]).toBe('now');
    }
  });

  it('지난 세션만 있는 스페이스도 ↑↓로 갈 수 있다', () => {
    const state = press({ ...initialState(), items: [item('a'), old('z', { projectName: 'demo' })] }, PREFIX, DOWN);
    expect(state.selected).toBe(1);
    expect(highlighted(state)[0]).toContain('요청 z');
  });

  it('빠른 전환에는 모든 세션이 그대로 있다', () => {
    const state = press({ ...initialState(), items }, PREFIX, ' ');
    expect(state.switcher!.order).toHaveLength(4);
  });
});

describe('멈춘 세션의 카드에는 구독 한도 경고를 붙이지 않는다', () => {
  const window = { usedPercent: 94, resetsAt: new Date(Date.now() + 3 * DAY).toISOString() };
  const draw = (items: DeskItem[], extra: { concurrent?: number; concurrentWindow?: 'weekly' } = {}) => {
    const limits = Object.fromEntries(items.map((entry) => [entry.id, { weekly: window, ...extra }]));
    return spaceScreen({ ...initialState(), items, limits }, { x: 0, y: 0, w: 200, h: 40 }).lines.map(stripAnsi).join('\n');
  };

  it('멈춘 카드에서만 빼고 다른 카드에는 남긴다', () => {
    expect(draw([item('s', { state: 'stopped' })])).not.toContain('주간 94%');
    expect(draw([item('s', { state: 'stopped' }), item('r', { state: 'working' })]).match(/주간 94%/g)).toHaveLength(1);
    expect(draw([item('s', { state: 'stopped' })], { concurrent: 3, concurrentWindow: 'weekly' })).not.toContain('주간 94%');
  });
});
