/** 켜고 끄는 기능(ADR-383): 환경 변수 > desk.json > 기본값, 목록에 없는 이름은 무시하고 알린다 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadDeskConfig, loadFeatures, saveDeskConfig } from './desk/config';
import { featureRecordFile, FEATURES, featureViews, isOff, parseFeatures, readFeatureRecord, startingFeatures, writeFeatureRecord, type FeatureRecord, type FeatureView } from './features';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'jangseung-features-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const write = (text: string) => writeFileSync(path.join(dir, 'desk.json'), text);
const STUDIO = { JANGSEUNG_EXPERIMENTAL: '1', JANGSEUNG_BACKENDS: 'codex' };
const start = (env: Record<string, string>, chosen: Parameters<typeof startingFeatures>[0]['chosen'] = {}, defaults: Record<string, string> = STUDIO, mode = 'claude-code') => startingFeatures({ env, chosen, defaults, mode });
const row = (views: FeatureView[], id: string) => views.find((view) => view.id === id)!;

describe('desk.json의 features', () => {
  it('고른 값을 쓰면 다시 읽히고, 파일의 다른 값과 다른 기능은 그대로다', () => {
    write(JSON.stringify({ notify: false, features: { plans: false, mine: 1 } }));
    saveDeskConfig(dir, { features: { codex: false } });
    expect(loadFeatures(dir).chosen).toEqual({ plans: false, codex: false });
    expect(loadDeskConfig(dir).config).toEqual({ notify: false, features: { plans: false, codex: false } });
  });

  it('파일이 없으면 고른 것이 없고 없다고 알린다. 처음 바꾸면 만든다', () => {
    expect(loadFeatures(dir)).toEqual({ chosen: {}, notes: [], missing: true });
    saveDeskConfig(dir, { features: { compare: false } });
    expect(loadFeatures(dir)).toEqual({ chosen: { compare: false }, notes: [], missing: false });
  });

  it.each([
    ['JSON이 아님', '{"features": {"plans": false}', 'JSON으로 읽지 못해'],
    ['객체가 아님', '[]', '객체여야'],
    ['features가 객체가 아님', '{"features": ["plans"]}', 'features는 객체여야'],
    ['값이 글', '{"features": {"plans": "off"}}', 'features.plans는 true나 false여야'],
  ])('깨졌으면 기본값을 쓰고 까닭을 알린다: %s', (_name, text, why) => {
    write(text);
    const { chosen, notes } = loadFeatures(dir);
    expect(chosen).toEqual({});
    expect(notes.join('\n')).toContain(why);
    expect(loadDeskConfig(dir).warnings.join('\n')).toContain(why);
  });

  it('열지 못한 파일도 없는 것으로 넘기지 않고 까닭을 알린다', () => {
    mkdirSync(path.join(dir, 'desk.json'));
    expect(loadFeatures(dir)).toMatchObject({ chosen: {}, missing: false, notes: [expect.stringContaining('EISDIR')] });
  });

  it('안전에 걸린 이름은 적혀 있어도 무시하고 알린다. 함께 적은 기능은 그대로 쓴다', () => {
    for (const name of ['gate', 'writeScope', 'protectedPaths', 'auth', 'JANGSEUNG_AUTH', 'JANGSEUNG_SERVER_TERMINAL', 'phone', 'constructor', '__proto__']) {
      const { chosen, notes } = parseFeatures(JSON.parse(`{"${name}": false, "plans": false}`));
      expect(chosen).toEqual({ plans: false });
      expect(notes).toHaveLength(1);
      expect(notes[0]).toContain(`"${name}"`);
      expect(notes[0]).toContain('무시합니다');
    }
    expect(FEATURES.map((feature) => feature.id)).toEqual(['plans', 'compare', 'codex', 'stallNudge']);
  });

  it('알림에 파일의 제어 글자를 싣지 않고, 이름이 많으면 줄인다', () => {
    const { notes } = parseFeatures({ '\x1b]52;c;AAAA\x07\x9b2J\u202e': true, b: 1, c: 1, d: 1 });
    expect(notes[0]).not.toMatch(/\p{C}/u);
    expect(notes[0]).toContain('등 4개');
  });
});

describe('새로 띄우는 서버의 환경', () => {
  it('고르지 않았으면 부른 쪽의 기본값 그대로다', () => {
    expect(start({}).defaults).toEqual(STUDIO);
    expect(start({}, {}, {}).defaults).toEqual({});
    expect(start({}).started).toEqual({ JANGSEUNG_EXPERIMENTAL: { on: true, by: 'default' }, JANGSEUNG_BACKENDS: { on: true, by: 'default' }, JANGSEUNG_TERMINAL_STALL_NUDGE: { on: false, by: 'default' } });
  });

  it('고른 값이 기본값을 바꾼다', () => {
    const off = start({}, { codex: false, stallNudge: true });
    expect(off.defaults).toEqual({ JANGSEUNG_EXPERIMENTAL: '1', JANGSEUNG_TERMINAL_STALL_NUDGE: '1' });
    expect(off.started.JANGSEUNG_BACKENDS).toEqual({ on: false, by: 'setting' });
    expect(start({}, { codex: true }, {}).defaults).toEqual({ JANGSEUNG_BACKENDS: 'codex' });
  });

  it('환경 변수를 적었으면 고른 값을 쓰지 않는다. 옛 이름도 같고, 빈 값은 적지 않은 것이다', () => {
    const fixed = start({ JANGSEUNG_BACKENDS: 'gemini', B_STUDIO_TERMINAL_STALL_NUDGE: '0' }, { codex: true, stallNudge: true });
    expect(fixed.defaults).toEqual(STUDIO);
    expect(fixed.started.JANGSEUNG_BACKENDS).toEqual({ on: false, by: 'env', env: 'JANGSEUNG_BACKENDS' });
    expect(fixed.started.JANGSEUNG_TERMINAL_STALL_NUDGE).toEqual({ on: false, by: 'env', env: 'B_STUDIO_TERMINAL_STALL_NUDGE' });
    expect(start({ JANGSEUNG_BACKENDS: ' ' }, { codex: false }).started.JANGSEUNG_BACKENDS).toEqual({ on: false, by: 'setting' });
  });

  it('실험 화면을 켜고 꺼도 서버의 실험 스위치는 바꾸지 않는다(컨테이너 방식 터미널도 여는 값이다)', () => {
    expect(start({}, { plans: true, compare: true }, {}).defaults).toEqual({});
    expect(start({}, { plans: false, compare: false }).defaults).toEqual(STUDIO);
  });

  it('Codex 모드의 서버는 Codex를 끄지 못한다', () => {
    expect(start({}, { codex: false }, STUDIO, 'codex').started.JANGSEUNG_BACKENDS).toEqual({ on: true, by: 'mode' });
  });
});

describe('서버의 기록', () => {
  const record = (patch: Partial<FeatureRecord> = {}): FeatureRecord => ({ pid: 77, started: start({}).started, ...patch });
  const alive = (pid: number) => pid === 77;

  it('쓴 기록을 읽는다. 서버가 끝났거나 포트가 다르거나 깨졌으면 없는 것이다', () => {
    writeFeatureRecord(dir, record({ port: 3100 }));
    expect(readFeatureRecord(dir, { socket: '/s' }, alive)).toEqual(record({ port: 3100 }));
    expect(readFeatureRecord(dir, { port: 3100 }, alive)).toBeDefined();
    expect(readFeatureRecord(dir, { port: 3000 }, alive)).toBeUndefined();
    expect(readFeatureRecord(dir, { socket: '/s' }, () => false)).toBeUndefined();
    for (const text of ['', 'null', '{"pid":77}', '{"pid":77,"started":{}}', '{"pid":-1,"started":{}}']) {
      writeFileSync(featureRecordFile(dir), text);
      expect(readFeatureRecord(dir, { socket: '/s' }, alive)).toBeUndefined();
    }
  });
});

describe('기능 탭에 보일 값', () => {
  const view = (patch: Partial<Parameters<typeof featureViews>[0]> = {}) => featureViews({ env: {}, chosen: {}, record: { pid: 1, started: start({}).started }, experimental: true, remote: false, ...patch });

  it('고르지 않았으면 떠 있는 서버의 값이고 기본값이라고 적는다', () => {
    expect(view().map(({ id, on, isDefault, locked }) => [id, on, isDefault, locked])).toEqual([['plans', true, true, undefined], ['compare', true, true, undefined], ['codex', true, true, undefined], ['stallNudge', false, true, undefined]]);
    const quiet = view({ experimental: false, record: { pid: 1, started: start({}, {}, {}).started } });
    expect(quiet.map((entry) => entry.on)).toEqual([false, false, false, false]);
    // 묻지 못한 서버면 실험 화면을 숨기지 않는다
    expect(isOff(row(view({ experimental: undefined }), 'plans'))).toBe(false);
  });

  it('실험 화면은 고르면 바로, 기능마다 따로 바뀐다', () => {
    const views = view({ chosen: { plans: false } });
    expect(row(views, 'plans')).toMatchObject({ on: false, restart: false });
    expect(isOff(row(views, 'plans'))).toBe(true);
    expect(isOff(row(views, 'compare'))).toBe(false);
    expect(isOff(row(view({ chosen: { plans: true }, experimental: false }), 'plans'))).toBe(false);
  });

  it('서버의 기능은 떠 있는 값이 그대로 남는다', () => {
    const codex = row(view({ chosen: { codex: false } }), 'codex');
    expect(codex).toMatchObject({ on: false, restart: true, running: true });
    expect(isOff(codex)).toBe(false);
  });

  it('환경 변수가 이기고 그 이름을 보인다: desk를 띄운 환경과 서버를 띄운 환경 모두', () => {
    const own = view({ env: { JANGSEUNG_EXPERIMENTAL: '0' }, chosen: { plans: true } });
    expect(row(own, 'plans')).toMatchObject({ on: false, locked: '환경 변수 JANGSEUNG_EXPERIMENTAL' });
    expect(isOff(row(own, 'plans'))).toBe(true);
    const server = view({ record: { pid: 1, started: start({ B_STUDIO_EXPERIMENTAL: 'off', JANGSEUNG_BACKENDS: 'codex' }).started }, experimental: false, chosen: { compare: true, codex: false } });
    expect(row(server, 'compare')).toMatchObject({ on: false, locked: '환경 변수 B_STUDIO_EXPERIMENTAL' });
    expect(row(server, 'codex')).toMatchObject({ on: true, locked: '환경 변수 JANGSEUNG_BACKENDS' });
  });

  it('기록이 없는 서버는 서버의 값을 쓰고, 고른 값은 다시 띄운 뒤로 미룬다', () => {
    const views = view({ record: undefined, experimental: false, chosen: { plans: true } });
    expect(row(views, 'plans')).toMatchObject({ on: true, restart: true, running: false });
    expect(isOff(row(views, 'plans'))).toBe(true);
    expect(row(views, 'codex')).toMatchObject({ isDefault: false });
    expect(row(views, 'codex').on).toBeUndefined();
  });

  it('다른 컴퓨터의 서버는 고른 값과 상관없이 그 서버의 값이다', () => {
    const views = view({ record: undefined, remote: true, experimental: false, chosen: { plans: true, codex: true }, env: { JANGSEUNG_BACKENDS: 'codex' } });
    expect(row(views, 'plans')).toMatchObject({ on: false, locked: '다른 컴퓨터의 서버' });
    expect(row(views, 'codex')).toMatchObject({ locked: '다른 컴퓨터의 서버' });
    expect(row(views, 'codex').on).toBeUndefined();
  });
});
