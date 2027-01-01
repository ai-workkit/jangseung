/**
 * desk 설정 화면의 기능 탭이 켜고 끄는 기능(ADR-383). 고른 값은 desk.json의 `features`에 있다.
 * 차례는 환경 변수 > desk.json > 지금까지의 기본값이다. launch는 이 차례로 서버 환경을 채우고, 무엇이 왜 그 값인지 기록을 남겨 desk가 읽는다.
 * 여기 없는 이름은 파일에 적혀 있어도 쓰지 않는다. 검사(게이트)·쓰기 범위·보호 경로·인증·네트워크처럼 안전에 걸린 것과, 켜면 권한이 늘어나는 것은 이 목록에 더하지 않는다
 */
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { experimentalEnabled } from '@jangseung/agent/experimental';
import { legacyEnvName, readEnv } from '@jangseung/spec/env';

export type FeatureId = 'plans' | 'compare' | 'codex' | 'stallNudge';
export type FeatureChoices = Partial<Record<FeatureId, boolean>>;
type Env = Readonly<Record<string, string | undefined>>;

interface FeatureSpec {
  id: FeatureId;
  label: string;
  help: string;
  /** 이 기능을 정하는 환경 변수. 적었으면 그 값이 이긴다 */
  env: string;
  /** 그 환경 변수의 값이 켜짐인가 */
  enabledBy: (value: string) => boolean;
  /** 서버가 뜰 때 정해진다. 아니면 desk가 화면을 여는 데만 쓰여 바로 적용된다 */
  restart: boolean;
}

const isExperimental = (value: string): boolean => experimentalEnabled({ JANGSEUNG_EXPERIMENTAL: value });

export const FEATURES: readonly FeatureSpec[] = [
  {
    id: 'plans',
    label: '작업 나누기',
    help: '요청 하나를 여러 세션으로 나눠 함께 돌리는 화면(Ctrl-b t)입니다. 실험 기능입니다. 끄면 화면만 열리지 않고, 이미 도는 계획은 멈추지 않습니다.',
    env: 'JANGSEUNG_EXPERIMENTAL',
    enabledBy: isExperimental,
    restart: false,
  },
  {
    id: 'compare',
    label: '여러 AI 비교',
    help: '같은 요청을 AI 여럿에 보내 견주는 화면(Ctrl-b f)입니다. 실험 기능입니다. 끄면 화면만 열리지 않고, 이미 도는 비교는 멈추지 않습니다.',
    env: 'JANGSEUNG_EXPERIMENTAL',
    enabledBy: isExperimental,
    restart: false,
  },
  {
    id: 'codex',
    label: 'Codex',
    help: '새 요청을 Codex CLI로도 보냅니다. 실험 기능입니다. 끄면 Codex로 만든 세션을 이어서 작업할 수 없고, 다시 켜면 됩니다.',
    env: 'JANGSEUNG_BACKENDS',
    enabledBy: (value) => value.split(',').some((name) => name.trim() === 'codex'),
    restart: true,
  },
  {
    id: 'stallNudge',
    label: '멈춤 깨우기',
    help: 'Claude Code가 오래 멈춰 있으면 빈 입력창에 이어서 하라는 글을 한 번 보냅니다(토큰을 씁니다). 권한을 묻고 있으면 보내지 않습니다. 끄면 멈췄다고 알리기만 합니다.',
    env: 'JANGSEUNG_TERMINAL_STALL_NUDGE',
    enabledBy: (value) => value === '1',
    restart: true,
  },
];

/** desk.json의 `features`. 목록에 없는 이름과 true·false가 아닌 값은 버리고 알린다 */
export function parseFeatures(raw: unknown): { chosen: FeatureChoices; notes: string[] } {
  if (raw === undefined) return { chosen: {}, notes: [] };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { chosen: {}, notes: ['desk.json의 features는 객체여야 해서 기본값을 씁니다'] };
  const values = raw as Record<string, unknown>;
  const chosen: FeatureChoices = {};
  const notes: string[] = [];
  for (const { id } of FEATURES) {
    if (!Object.hasOwn(values, id)) continue;
    const value = values[id];
    if (typeof value === 'boolean') chosen[id] = value;
    else notes.push(`desk.json의 features.${id}는 true나 false여야 해서 기본값을 씁니다`);
  }
  const unknown = Object.keys(values).filter((name) => !FEATURES.some(({ id }) => id === name));
  if (unknown.length > 0) {
    // 파일의 글이 그대로 터미널에 나간다
    const names = unknown.slice(0, 3).map((name) => JSON.stringify(name.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, '').slice(0, 40)));
    notes.push(`desk.json의 features에 적힌 ${names.join(', ')}${unknown.length > names.length ? ` 등 ${unknown.length}개` : ''}는 여기서 켜고 끌 수 없어 무시합니다(검사와 쓰기 범위는 studio.yaml, 인증과 네트워크는 서버의 환경 변수로 정합니다)`);
  }
  return { chosen, notes };
}

/** 서버가 왜 그 값으로 떴는가. mode는 서버 모드(`--mode codex`)가 그 기능을 늘 켜 둔 것이다 */
interface Started {
  on: boolean;
  by: 'env' | 'setting' | 'default' | 'mode';
  /** by가 env일 때 사람이 적은 이름(옛 이름일 수 있다) */
  env?: string;
}

/** launch가 띄운 서버의 값. 환경 변수 하나가 기능 둘(실험 화면)을 정하므로 이름이 아니라 변수마다 적는다 */
export interface FeatureRecord {
  pid: number;
  /** 연 포트. 소켓만 열었으면 없다 */
  port?: number;
  started: Record<string, Started>;
}

/** 환경 변수를 적었으면 그 이름과 값. 빈 값은 적지 않은 것으로 본다(launch의 withDefaults와 같다) */
function written(env: Env, name: string): { name: string; value: string } | undefined {
  const value = readEnv(env, name)?.trim();
  if (!value) return undefined;
  const legacy = legacyEnvName(name);
  return { name: env[name] === undefined && legacy ? legacy : name, value };
}

/**
 * 새로 띄우는 서버에 채울 기본 환경과 남길 기록. defaults는 launch를 부른 쪽의 기본값이고, 고른 값이 그것을 바꾼다.
 * 사람이 적은 환경 변수는 건드리지 않는다. 실험 스위치는 서버의 다른 경로(컨테이너 방식 터미널 등)도 열므로 화면 설정으로 바꾸지 않는다
 */
export function startingFeatures(input: { env: Env; defaults: Readonly<Record<string, string>>; chosen: FeatureChoices; mode: string }): { defaults: Record<string, string>; started: FeatureRecord['started'] } {
  const defaults = { ...input.defaults };
  const started: FeatureRecord['started'] = {};
  for (const spec of FEATURES) {
    const own = written(input.env, spec.env);
    const chosen = spec.restart ? input.chosen[spec.id] : undefined;
    if (spec.id === 'codex' && input.mode === 'codex') started[spec.env] = { on: true, by: 'mode' };
    else if (own) started[spec.env] = { on: spec.enabledBy(own.value), by: 'env', env: own.name };
    else if (chosen === undefined) started[spec.env] = { on: spec.enabledBy(defaults[spec.env] ?? ''), by: 'default' };
    else {
      if (!chosen) delete defaults[spec.env];
      else defaults[spec.env] = spec.id === 'codex' ? 'codex' : '1';
      started[spec.env] = { on: chosen, by: 'setting' };
    }
  }
  return { defaults, started };
}

export function featureRecordFile(launchDir: string): string {
  return path.join(launchDir, 'studio-features.json');
}

export function writeFeatureRecord(launchDir: string, record: FeatureRecord): void {
  const file = featureRecordFile(launchDir);
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, file);
}

/** 떠 있는 서버의 기록. 없거나, 깨졌거나, 그 서버가 이미 끝났거나, 붙은 포트가 다르면 없다 */
export function readFeatureRecord(launchDir: string, connection: { socket?: string; port?: number }, isAlive: (pid: number) => boolean = processAlive): FeatureRecord | undefined {
  let record: Partial<FeatureRecord> | null;
  try {
    record = JSON.parse(readFileSync(featureRecordFile(launchDir), 'utf8')) as Partial<FeatureRecord> | null;
  } catch {
    return undefined;
  }
  if (!record || !Number.isInteger(record.pid) || record.pid! <= 0 || !record.started || typeof record.started !== 'object') return undefined;
  for (const { env } of FEATURES) if (typeof record.started[env]?.on !== 'boolean' || !['env', 'setting', 'default', 'mode'].includes(record.started[env].by)) return undefined;
  if (connection.socket === undefined && connection.port !== record.port) return undefined;
  return isAlive(record.pid!) ? (record as FeatureRecord) : undefined;
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** 기능 탭의 한 줄 */
export interface FeatureView {
  id: FeatureId;
  label: string;
  help: string;
  /** 고른 값. 모르면 없다 */
  on?: boolean;
  /** 고르지 않아 기본값이다 */
  isDefault: boolean;
  /** 여기서 바꾸지 못하는 까닭 */
  locked?: string;
  /** 바꾸면 스튜디오를 다시 띄워야 적용된다 */
  restart: boolean;
  /** 떠 있는 스튜디오의 값(restart일 때만). 모르면 없다 */
  running?: boolean;
}

/**
 * 기능 탭에 보일 값. env는 desk를 띄운 환경, record는 떠 있는 서버의 기록, experimental은 그 서버의 `/api/health` 값이다.
 * 기록이 없는 서버(옛 판, 직접 띄운 서버)는 환경 변수로 정한 것인지 알 수 없다. 그래서 서버의 값을 그대로 쓰고, 고른 값은 다시 띄운 뒤부터 쓴다
 */
export function featureViews(input: { env: Env; chosen: FeatureChoices; record?: FeatureRecord; experimental?: boolean; remote: boolean }): FeatureView[] {
  return FEATURES.map(({ id, label, help, env, enabledBy, restart }): FeatureView => {
    const base = { id, label, help };
    const started = input.record?.started[env];
    // 묻지 못한 서버면 화면을 숨기지 않는다(전부터 그랬다)
    const running = restart ? started?.on : input.experimental !== false;
    const live = running === undefined ? {} : { running };
    const own = input.remote && restart ? undefined : written(input.env, env);
    if (own) return { ...base, on: enabledBy(own.value), isDefault: false, locked: `환경 변수 ${own.name}`, restart, ...(restart ? live : {}) };
    if (input.remote) return { ...base, ...(running === undefined ? {} : { on: running }), isDefault: false, locked: '다른 컴퓨터의 서버', restart, ...(restart ? live : {}) };
    if (started?.by === 'env') return { ...base, on: started.on, isDefault: false, locked: `환경 변수 ${started.env ?? env}`, restart, ...(restart ? live : {}) };
    if (started?.by === 'mode') return { ...base, on: started.on, isDefault: false, locked: '서버 모드', restart, ...live };
    const chosen = input.chosen[id];
    const on = chosen ?? running;
    const needsRestart = restart || !input.record;
    return { ...base, ...(on === undefined ? {} : { on }), isDefault: chosen === undefined && input.record !== undefined, restart: needsRestart, ...(needsRestart ? live : {}) };
  });
}

/** 지금 이 기능이 꺼져 있는가. 다시 띄워야 바뀌는 것은 떠 있는 서버의 값으로 본다. 모르면 꺼진 것으로 보지 않는다 */
export function isOff(view: FeatureView): boolean {
  return (view.restart ? view.running : view.on) === false;
}
