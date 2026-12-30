import { homedir } from 'node:os';
import { realpathSync } from 'node:fs';
import { redactRecord, type AgentEvent, type Checkpoint, type GateTiming, type WorkflowCheck } from '@jangseung/agent';
import type { StudioEvent } from '@/lib/studio-events';

/**
 * 체크포인트 하나가 무엇을 확인하고 남았는지(#1983). 세션 기록에 있는 것만 정리한다: 판정을 다시 하지 않고, 없는 값은 만들지 않는다.
 *
 * 근거는 그 체크포인트의 `checkpoint` 이벤트가 가리키는 실행의, 마지막 검증에서만 읽는다(앞 시도와 다른 실행의 확인을 섞지 않는다).
 * 기록은 상한이 있어 오래된 것부터 잘린다. 검증 결과나 게이트 끝이 없으면 끝까지 읽지 못한 것이라 남은 확인만 보이고 나머지는 "기록 없음"이다.
 * 걸린 시간과 명령은 `gate_done.timings`에 있는 것만 낸다(#1997). 남기기 전의 기록에는 만들지 않는다.
 * 글은 화면으로 나가므로 비밀 값·자격 증명 모양·홈 경로·터미널 제어 문자를 지운 뒤에 자른다. 모양 규칙은 게이트가 남길 때와 같은 것이다(ADR-376).
 */

/** 게이트가 검증하는 단계(게이트가 도는 순서) */
const STAGES = ['run', 'contract_check', 'browser_check', 'test', 'concurrency_check', 'load_check', 'review'] as const;
/** 가볍게 확인이 건너뛰는 단계. review에는 기록 검사가 남을 수 있어 뺀다 */
const LIGHT_SKIPS: ReadonlySet<string> = new Set(['browser_check', 'test', 'concurrency_check', 'load_check']);
const MAX_LINE = 400;
const MAX_LINES = 20;

export interface EvidenceCheck {
  name: string;
  ok: boolean;
  attempts: number;
  /** 통과한 확인이 잰 것(테스트면 돌린 명령과 걸린 시간) */
  evidence: string[];
  detail: string[];
  /** browser 모드 화면 확인이 잰 로드 시간 */
  loadMs?: number;
  /** 게이트 기록의 시작·끝 시각 차이(재시도 포함) */
  durationMs?: number;
  /** 게이트 기록의 돌린 명령 */
  command?: string[];
}

export interface StageEvidence {
  stage: (typeof STAGES)[number];
  result: 'passed' | 'failed' | 'not_run' | 'no_record';
  /** 검증 기록은 없고 체크포인트 커밋의 Workflow-Passed에만 적혀 있다 */
  fromCommit?: true;
  checks: EvidenceCheck[];
  /** 검증 결과(재시작·계약)에서 읽은 사실 */
  lines: string[];
  /** 그 단계의 처음 시작부터 마지막 끝까지. 검사가 겹쳐 돌면 검사 시간의 합보다 짧다 */
  durationMs?: number;
}

export interface CheckpointEvidence {
  sha: string;
  /** gate: 게이트 기록이 끝까지 있다 · partial: 일부만 남았다 · none: 없다 · no_gate: 게이트 없이 남긴 체크포인트다 */
  record: 'gate' | 'partial' | 'none' | 'no_gate';
  stages: StageEvidence[];
  /** 걸린 시간을 남긴 기록이다. 없으면 남기기 전의 기록이라 어느 단계의 시간도 없다 */
  timed?: true;
}

/** ANSI·OSC 열, 줄바꿈이 아닌 제어 글자, 보이지 않게 글을 꾸미는 문자 */
const UNSAFE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b\[[0-?]*[ -/]*[@-~]?|\x1b[@-Z\\-_]?|\x9b[0-?]*[ -/]*[@-~]?|[\x00-\x08\x0b-\x1f\x7f\u0080-\u009f\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff\ufff9-\ufffb]/g;

/** 글 하나를 화면에 낼 줄들로 바꾼다: 가리고, 지우고, 마지막에 자른다 */
export type EvidenceCleaner = (text: unknown, command?: boolean) => string[];

/** `places`는 [실제 경로, 화면에 적을 이름]. 긴 경로부터 바꾸고, 이름이 더 이어지는 다른 폴더(`/Users/a` 옆의 `/Users/ab`)는 건드리지 않는다 */
export function evidenceCleaner(redact: (text: string) => string, places: ReadonlyArray<readonly [string, string]>): EvidenceCleaner {
  const patterns = [...places]
    .filter(([from]) => from.length > 1)
    .sort((a, b) => b[0].length - a[0].length)
    .map(([from, to]) => [new RegExp(`${from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w.-])`, 'g'), to] as const);
  // `command`는 명령이 든 글(게이트가 남긴 명령, 테스트 단계의 근거 줄)이다
  return (text, command = false) => {
    if (typeof text !== 'string' || text === '') return [];
    // 제어 글자가 값 사이에 끼어 있으면 지운 뒤에야 맞으므로 앞뒤로 두 번 가린다. 모양 규칙은 제어 글자를 지운 글에 건다
    let safe = redactRecord(redact(text).replace(UNSAFE, ''), redact, command);
    for (const [pattern, to] of patterns) safe = safe.replace(pattern, to);
    const lines = safe.replace(/\t/g, '    ').split('\n').filter((line) => line.trim() !== '');
    const shown = lines.slice(0, MAX_LINES).map((line) => (line.length > MAX_LINE ? `${line.slice(0, MAX_LINE)}…` : line));
    return lines.length > MAX_LINES ? [...shown, `…(${lines.length - MAX_LINES}줄 더 있음)`] : shown;
  };
}

/** 세션의 작업 폴더·상태 폴더와 홈. 심볼릭 링크를 지난 실제 경로도 함께 지운다 */
export function evidencePlaces(snapshot: { workDir: string; stateDir?: string }): Array<[string, string]> {
  const real = (file: string): string => {
    try {
      return realpathSync(file);
    } catch {
      return file;
    }
  };
  const named: Array<[string | undefined, string]> = [
    [snapshot.workDir, '<작업 폴더>'],
    [snapshot.stateDir, '<상태 폴더>'],
    [homedir(), '~'],
  ];
  return named.flatMap(([file, name]) => (file ? [...new Set([file, real(file)])].map((entry): [string, string] => [entry, name]) : []));
}

/** 그 체크포인트를 남긴 실행의 마지막 검증에 속한 이벤트 */
function gateEvents(sha: string, history: readonly StudioEvent[]): AgentEvent[] {
  const landed = history.findLastIndex((event) => event.type === 'checkpoint' && event.checkpoint.sha === sha);
  const event = history[landed];
  if (event?.type !== 'checkpoint') return [];
  const run = history.slice(0, landed).flatMap((entry): AgentEvent[] => (entry.type === 'agent' && entry.runId === event.runId ? [entry.event] : []));
  return run.slice(Math.max(0, run.findLastIndex((entry) => entry.type === 'verify_start')));
}

/** 시작·끝이 수이고 끝이 앞서지 않는 기록만 쓴다 */
function measured(events: readonly AgentEvent[]): GateTiming[] {
  const done = events.find((event) => event.type === 'gate_done' && event.ok);
  const timings: unknown = done?.type === 'gate_done' ? done.timings : undefined;
  if (!Array.isArray(timings)) return [];
  return (timings as GateTiming[]).filter((entry) => Number.isFinite(entry?.startedAt) && Number.isFinite(entry.endedAt) && entry.endedAt >= entry.startedAt);
}

export function buildCheckpointEvidence(checkpoint: Checkpoint, history: readonly StudioEvent[], clean: EvidenceCleaner): CheckpointEvidence {
  const { sha, verify, passedStages } = checkpoint;
  const empty = (result: StageEvidence['result']): StageEvidence[] => STAGES.map((stage) => ({ stage, result, checks: [], lines: [] }));
  if (verify === 'docs' || verify === 'unverified') return { sha, record: 'no_gate', stages: empty('not_run') };

  const events = gateEvents(sha, history);
  const checks = events.flatMap((event): WorkflowCheck[] => (event.type === 'workflow_check' ? [event.check] : []));
  const verified = events.find((event) => event.type === 'verify_result');
  const report = verified?.type === 'verify_result' ? verified.report : undefined;
  const complete = report !== undefined && events.some((event) => event.type === 'gate_done' && event.ok);
  const line = (value: string): string => clean(value).join(' ');
  const timings = measured(events);

  const stages = STAGES.map((stage): StageEvidence => {
    const own = checks.filter((check) => check.stage === stage);
    const lines: string[] = [];
    let reported: boolean | undefined;
    if (report && stage === 'run') {
      reported = report.ok;
      for (const service of report.restarted) lines.push(line(`${service.service} ${service.ready ? '준비됨' : '준비 실패'}${service.error ? `: ${service.error.split('\n')[0]}` : ''}`));
      if (report.restarted.length === 0) lines.push('다시 띄운 서비스 없음');
      if ('elapsedMs' in report.sync) lines.push(`파일 반영 대기 ${(report.sync.elapsedMs / 1000).toFixed(1)}초`);
      if (report.unverifiedFiles.length > 0) lines.push(line(`확인하지 못한 파일(서비스 밖) ${report.unverifiedFiles.length}개: ${report.unverifiedFiles.join(', ')}`));
      if (report.skippedOff?.length) lines.push(line(`꺼 둬서 확인하지 않은 서비스: ${report.skippedOff.join(', ')}`));
    }
    if (report && stage === 'contract_check') {
      reported = report.ok;
      for (const contract of report.contracts) lines.push(line(`${contract.service} 계약 ${contract.error ? `확인 실패: ${contract.error}` : `변경 ${contract.changes.length}건`}`));
      if (report.contracts.length === 0) lines.push('비교한 계약 없음');
    }
    const spans = timings.filter((entry) => entry.stage === stage);
    // 같은 이름의 검사가 둘이면 기록한 순서대로 짝짓는다
    const unmatched = [...spans];
    const timingOf = (name: string): Pick<EvidenceCheck, 'durationMs' | 'command'> => {
      const at = unmatched.findIndex((entry) => entry.name === name);
      if (at < 0) return {};
      const [found] = unmatched.splice(at, 1);
      const command = clean(found!.command, true);
      return { durationMs: found!.endedAt - found!.startedAt, ...(command.length > 0 ? { command } : {}) };
    };
    const shown = own.map(
      (check): EvidenceCheck => ({
        name: line(check.name),
        ok: check.ok,
        attempts: check.attempts,
        evidence: (check.evidence ?? []).flatMap((text) => clean(text, stage === 'test')),
        detail: clean(check.detail),
        ...(check.metrics?.loadMs === undefined ? {} : { loadMs: check.metrics.loadMs }),
        ...timingOf(check.name),
      }),
    );
    const durationMs = spans.length === 0 ? undefined : Math.max(...spans.map((entry) => entry.endedAt)) - Math.min(...spans.map((entry) => entry.startedAt));
    const base = { stage, checks: shown, lines, ...(durationMs === undefined ? {} : { durationMs }) };
    if (own.some((check) => !check.ok) || reported === false) return { ...base, result: 'failed' };
    if (own.length > 0 || reported === true) return { ...base, result: 'passed' };
    const committed = passedStages?.includes(stage) === true;
    if (committed) return { ...base, result: 'passed', fromCommit: true };
    if (complete || (verify === 'light' && LIGHT_SKIPS.has(stage))) return { ...base, result: 'not_run' };
    return { ...base, result: 'no_record' };
  });
  return { sha, record: complete ? 'gate' : events.length > 0 ? 'partial' : 'none', stages, ...(timings.length > 0 ? { timed: true as const } : {}) };
}
