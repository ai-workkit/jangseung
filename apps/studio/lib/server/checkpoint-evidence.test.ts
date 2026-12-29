import { describe, expect, it } from 'vitest';
import type { Checkpoint } from '@jangseung/agent';
import type { StudioEvent } from '@/lib/studio-events';
import { buildCheckpointEvidence, evidenceCleaner, type StageEvidence } from './checkpoint-evidence';

/**
 * 고른 체크포인트가 무엇을 확인하고 남았는지(#1983). 근거는 그 체크포인트를 만든 실행의 마지막 검증에서만 읽고,
 * 기록에 없는 값은 만들지 않는다. "돌지 않음"(게이트 기록이 끝까지 있는데 그 단계의 확인이 없다)과 "기록 없음"(기록이 없다)을 가른다
 */
const STAGES = ['run', 'contract_check', 'browser_check', 'test', 'concurrency_check', 'load_check', 'review'];

function checkpoint(sha: string, extra: Partial<Checkpoint> = {}): Checkpoint {
  return { sha, shortSha: sha.slice(0, 7), message: '변경', createdAt: '2026-12-30T00:00:00.000Z', files: ['a.ts'], ...extra };
}

const agent = (runId: string, event: unknown): StudioEvent => ({ type: 'agent', runId, event }) as StudioEvent;
const report = (ok = true) => ({ ok, sync: { elapsedMs: 1234 }, restarted: [{ service: 'api', ready: ok }], contracts: [], unverifiedFiles: [], secretLeaks: [], skippedOff: [] });
const testCheck = (name: string, command: string, ok = true) => ({ stage: 'test', name, ok, attempts: 1, ...(ok ? { evidence: [`api에서 \`${command}\` 종료 코드 0`, '걸린 시간 1.2초'] } : { detail: '실패한 출력' }) });

function gate(runId: string, checks: unknown[], ok = true, names = 'x'): StudioEvent[] {
  return [
    agent(runId, { type: 'verify_start', files: [names] }),
    agent(runId, { type: 'verify_result', report: report(), text: '', moreChecks: true }),
    ...checks.map((check) => agent(runId, { type: 'workflow_check', check })),
    agent(runId, { type: 'gate_done', ok }),
  ];
}

const landed = (runId: string, entry: Checkpoint): StudioEvent => ({ type: 'checkpoint', runId, checkpoint: entry });
const stageOf = (stages: StageEvidence[], name: string) => stages.find((stage) => stage.stage === name)!;
const clean = evidenceCleaner((text) => text, []);

describe('체크포인트의 근거 (#1983)', () => {
  const a = checkpoint('a'.repeat(40), { passedStages: ['run', 'contract_check', 'test'] });
  const b = checkpoint('b'.repeat(40), { passedStages: ['run', 'contract_check', 'test'] });
  const history = [...gate('r1', [testCheck('unit-a', 'pnpm test:a')]), landed('r1', a), ...gate('r2', [testCheck('unit-b', 'pnpm test:b')]), landed('r2', b)];

  it('고른 체크포인트를 만든 실행의 근거만 읽는다', () => {
    for (const [entry, name, other] of [[a, 'unit-a', 'unit-b'], [b, 'unit-b', 'unit-a']] as const) {
      const view = buildCheckpointEvidence(entry, history, clean);
      expect(view.sha).toBe(entry.sha);
      expect(view.record).toBe('gate');
      expect(view.stages.map((stage) => stage.stage)).toEqual(STAGES);
      expect(stageOf(view.stages, 'test').checks.map((check) => check.name)).toEqual([name]);
      expect(JSON.stringify(view)).not.toContain(other);
    }
  });

  it('게이트 기록이 끝까지 있으면 확인이 없는 단계는 "돌지 않음"이고, 서비스·계약은 무엇을 봤는지 적는다', () => {
    const view = buildCheckpointEvidence(a, history, clean);
    for (const name of ['browser_check', 'concurrency_check', 'load_check', 'review']) expect(stageOf(view.stages, name).result).toBe('not_run');
    expect(stageOf(view.stages, 'run')).toMatchObject({ result: 'passed', lines: ['api 준비됨', '파일 반영 대기 1.2초'] });
    expect(stageOf(view.stages, 'contract_check')).toMatchObject({ result: 'passed', lines: ['비교한 계약 없음'] });
    expect(stageOf(view.stages, 'test').checks[0]!.evidence).toEqual(['api에서 `pnpm test:a` 종료 코드 0', '걸린 시간 1.2초']);
  });

  it('돌려보낸 앞 시도의 확인은 섞지 않는다', () => {
    const view = buildCheckpointEvidence(a, [...gate('r1', [testCheck('first-try', 'x', false)], false), ...gate('r1', [testCheck('second-try', 'y')]), landed('r1', a)], clean);
    expect(stageOf(view.stages, 'test').checks.map((check) => check.name)).toEqual(['second-try']);
    expect(stageOf(view.stages, 'test').result).toBe('passed');
  });

  it('기록이 없으면 "기록 없음"이고, 커밋에 적힌 통과 단계만 통과로 적는다', () => {
    const view = buildCheckpointEvidence(a, [], clean);
    expect(view.record).toBe('none');
    expect(stageOf(view.stages, 'test')).toMatchObject({ result: 'passed', fromCommit: true, checks: [] });
    for (const name of ['browser_check', 'concurrency_check', 'load_check', 'review']) expect(stageOf(view.stages, name).result).toBe('no_record');
  });

  it('게이트 기록도 커밋 기록도 없는 체크포인트(세션 시작)는 모든 단계가 "기록 없음"이다', () => {
    const view = buildCheckpointEvidence(checkpoint('c'.repeat(40)), history, clean);
    expect(view.stages.every((stage) => stage.result === 'no_record')).toBe(true);
  });

  it('오래된 기록이 잘려 검증 결과가 없으면 남은 것만 보이고 나머지는 "기록 없음"이다', () => {
    const view = buildCheckpointEvidence(a, [agent('r1', { type: 'workflow_check', check: testCheck('unit-a', 'x') }), agent('r1', { type: 'gate_done', ok: true }), landed('r1', a)], clean);
    expect(view.record).toBe('partial');
    expect(stageOf(view.stages, 'test').checks).toHaveLength(1);
    expect(stageOf(view.stages, 'browser_check').result).toBe('no_record');
  });

  it('게이트 없이 남긴 체크포인트는 "돌지 않음"이다', () => {
    for (const verify of ['docs', 'unverified'] as const) {
      const view = buildCheckpointEvidence(checkpoint('d'.repeat(40), { verify }), [], clean);
      expect(view.record).toBe('no_gate');
      expect(view.stages.every((stage) => stage.result === 'not_run')).toBe(true);
    }
  });

  it('가볍게 확인은 기록이 없어도 건너뛴 단계를 "돌지 않음"으로 적는다', () => {
    const view = buildCheckpointEvidence(checkpoint('e'.repeat(40), { verify: 'light', passedStages: ['run', 'contract_check'] }), [], clean);
    for (const name of ['browser_check', 'test', 'concurrency_check', 'load_check']) expect(stageOf(view.stages, name).result).toBe('not_run');
    expect(stageOf(view.stages, 'review').result).toBe('no_record');
  });

  it('비밀 값·홈 경로·터미널 제어 문자를 지우고, 가림은 자르기 전에 한다', () => {
    const secret = `SECRET-${'s'.repeat(60)}`;
    const redacting = evidenceCleaner((text) => text.replaceAll(secret, '[가림]'), [['/Users/someone/work/session', '<작업 폴더>'], ['/Users/someone', '~']]);
    const long = `${'가'.repeat(380)}${secret}`;
    const dirty = { stage: 'test', name: 'n\x1b]0;title\x07ame', ok: true, attempts: 1, evidence: [`\x1b[31m/Users/someone/work/session/api\x1b[0m /Users/someone/.npmrc /Users/someone-else/x`, long, 'SECRET-\x1b[0m' + 's'.repeat(60)], detail: `첫 줄\r\n\x07${secret}` };
    const view = buildCheckpointEvidence(a, [...gate('r1', [dirty]), landed('r1', a)], redacting);
    const text = JSON.stringify(view);
    expect(text).not.toContain('SECRET');
    expect(text).not.toContain('/Users/someone/');
    expect(text).not.toMatch(/\\u001b|\\u0007|\\r/);
    const [check] = stageOf(view.stages, 'test').checks;
    expect(check!.name).toBe('name');
    expect(check!.evidence[0]).toBe('<작업 폴더>/api ~/.npmrc /Users/someone-else/x');
    expect(check!.detail).toEqual(['첫 줄', '[가림]']);
  });
});
