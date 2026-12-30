/**
 * AI마다 다른 기본 캐릭터(#2009). 색이 없어도 모양으로 가려져야 하므로 색이 아니라 불투명한 자리와 글자만 비교한다
 */
import { describe, expect, it } from 'vitest';
import { ART_NARROW, ART_WIDE, cardLines, spriteFor } from './cards';
import { openFleets, renderFleets } from './fleets';
import { openInside, renderInside } from './inside';
import { initialState, type DeskState } from './keys';
import { stripAnsi } from './screen';
import { defaultSprite, spriteFromRows, spriteLines, subagentSprite, trimSprite, type Sprite } from './sprite';
import { DEFAULT_THEME } from './theme';
import type { DeskFleet, DeskItem } from './types';
import { accountSprite, usageCardLines } from './usage';

const NOW = Date.parse('2026-12-30T00:00:00Z');

/** 그림 자리의 크기 전부: 넓은 카드, 좁은 카드, 에이전트 안(좁은 카드와 같다) */
const SIZES = [ART_WIDE, ART_NARROW] as const;

const FIGURES: Array<[string, Sprite]> = [
  ['claude-code', defaultSprite('claude-code')],
  ['codex', defaultSprite('codex')],
  ['gemini', defaultSprite('gemini')],
  ['모르는 AI', defaultSprite(undefined)],
  ['서브에이전트', subagentSprite('Explore')],
];
const PAIRS = FIGURES.flatMap(([name, first], at) => FIGURES.slice(at + 1).map(([other, second]) => [name, other, first, second] as const));

/** 색을 뺀 윤곽: 12×10 자리에 가운데 아래를 맞춰 놓은 불투명한 칸 */
function outline(source: Sprite): string {
  const sprite = trimSprite(source);
  const left = Math.floor((12 - sprite.width) / 2);
  const top = 10 - sprite.height;
  return Array.from({ length: 10 }, (_, y) =>
    Array.from({ length: 12 }, (_, x) => {
      const [sx, sy] = [x - left, y - top];
      return sx >= 0 && sy >= 0 && sx < sprite.width && sy < sprite.height && sprite.pixels[(sy * sprite.width + sx) * 4 + 3] ? '#' : '.';
    }).join(''),
  ).join('\n');
}
const differing = (a: string, b: string) => [...a].filter((char, at) => char !== b[at]).length;

const art = (sprite: Sprite, size: { cols: number; rows: number }) => spriteLines(sprite, size.cols, size.rows, DEFAULT_THEME, 0);

describe('색을 빼도 캐릭터가 서로 다르다(#2009)', () => {
  it.each(PAIRS)('윤곽이 열 칸 넘게 다르다: %s ↔ %s', (_name, _other, first, second) => {
    expect(differing(outline(first), outline(second))).toBeGreaterThan(10);
  });

  it('모든 기본 그림은 가장 작은 그림 자리(12칸×5줄)에 줄이지 않고 들어간다', () => {
    for (const [, sprite] of FIGURES) {
      const cut = trimSprite(sprite);
      expect(cut.width).toBeLessThanOrEqual(ART_NARROW.cols);
      expect(cut.height).toBeLessThanOrEqual(ART_NARROW.rows * 2);
    }
  });

  it.each(SIZES.map(({ cols, rows }) => [cols, rows] as const))('색 코드를 지운 글자만으로도 다섯 그림이 다르다: %i칸×%i줄', (cols, rows) => {
    const size = { cols, rows };
    const texts = FIGURES.map(([, sprite]) => art(sprite, size).map(stripAnsi).join('\n'));
    expect(new Set(texts).size).toBe(FIGURES.length);
  });

  it('모르는 AI는 전부 같은 로봇이고, AI와 서브에이전트가 아닌 이름도 그렇다', () => {
    const robot = outline(defaultSprite(undefined));
    for (const backend of ['api', 'opencode', 'commandcode', '__proto__', 'constructor', '']) expect(outline(defaultSprite(backend))).toBe(robot);
    // 로봇: 맨 위에 안테나, 맨 아래에 두 다리
    expect(robot.split('\n')[0]).toBe('.....##.....');
    expect(robot.split('\n')[9]).toBe('....#..#....');
  });

  it('같은 AI는 같은 그림 객체다(Kitty가 그림을 객체로 기억해 다시 보내지 않는다)', () => {
    for (const backend of ['claude-code', 'codex', 'gemini', undefined]) expect(defaultSprite(backend)).toBe(defaultSprite(backend));
    expect(defaultSprite('api')).toBe(defaultSprite(undefined));
  });
});

const usage = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 };
const item = (backend: string): DeskItem => ({ kind: 'session', id: 's1', title: '주문', projectName: 'shop', state: 'idle', backend, lastActivityAt: new Date(NOW).toISOString() });
const fleet = (backend: string): DeskFleet => ({ id: 'f1', projectId: 'shop', projectName: 'shop', request: '요청', createdAt: new Date(NOW).toISOString(), members: [{ sessionId: 's1', backend, label: '계정 기본', provider: backend, status: 'done', usage }] });

/** 화면 네 곳에서 그 세션(계정)의 그림이 놓인 줄. 그림 줄이 모두 화면에 있으면 true */
function drawnOn(backend: string, expected: Sprite, sprites: Record<string, Sprite> = {}): Record<'card' | 'usage' | 'fleets' | 'inside', boolean> {
  const has = (lines: readonly string[], size: { cols: number; rows: number }) => art(expected, size).every((row) => lines.some((line) => line.includes(row)));
  const target = item(backend);
  const card = cardLines({ item: target, selected: false, flagged: false, withLimits: false, sprite: spriteFor(target, sprites) }, 84, DEFAULT_THEME, NOW);
  const account = { id: 'acct-1', name: '피오', backend, windows: [], status: 'ok', source: 'test' } as unknown as Parameters<typeof accountSprite>[0];
  const usageCard = usageCardLines({ account, selected: false, sprite: accountSprite(account, sprites) }, 84, DEFAULT_THEME, NOW);
  const compare = renderFleets({ ...openFleets(), loading: false, fleets: [fleet(backend)], mode: 'detail', detail: 'f1' }, { items: [target], theme: DEFAULT_THEME, sprites, spriteClock: 0, now: NOW }, { w: 100, h: 30 });
  const state: DeskState = { ...initialState(), items: [target], sprites, inside: { ...openInside('s1', '주문'), loading: false, data: { agents: [{ id: 'main', main: true, entries: [] }] } } };
  const inside = renderInside(state, { w: 80, h: 30 }, NOW);
  return { card: has(card, ART_WIDE), usage: has(usageCard, ART_WIDE), fleets: has(compare.lines, ART_NARROW), inside: has(inside.lines, ART_NARROW) };
}
const everywhere = { card: true, usage: true, fleets: true, inside: true };

describe('카드, 사용량, 여러 AI 비교, 들여다보기가 같은 그림을 쓴다(#2009)', () => {
  it.each(['claude-code', 'codex', 'gemini', 'api'])('%s', (backend) => {
    expect(drawnOn(backend, defaultSprite(backend))).toEqual(everywhere);
  });

  it('사용자가 넣은 그림이 기본 캐릭터보다 먼저다', () => {
    const mine = spriteFromRows(['a a a', ' a a ', 'a a a'], { a: '#ff00ff' });
    expect(drawnOn('codex', mine, { codex: mine, 'acct:acct-1': mine })).toEqual(everywhere);
    expect(drawnOn('codex', defaultSprite('codex'), { codex: mine, 'acct:acct-1': mine })).toEqual({ card: false, usage: false, fleets: false, inside: false });
  });
});
