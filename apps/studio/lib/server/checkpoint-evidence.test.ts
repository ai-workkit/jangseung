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
  // ── 단계별 시간과 명령(#1997) ─────────────────────────────────────────

  const timed = (runId: string, checks: unknown[], timings: unknown[]): StudioEvent[] => {
    const events = gate(runId, checks);
    return [...events.slice(0, -1), agent(runId, { type: 'gate_done', ok: true, timings })];
  };

  it('기록에 남은 시작·끝 시각으로 단계와 검사의 걸린 시간을, 검사의 돌린 명령을 보인다', () => {
    const view = buildCheckpointEvidence(
      a,
      [
        ...timed('r1', [testCheck('unit-a', 'pnpm test:a'), { stage: 'test', name: 'unit-b', ok: true, attempts: 1 }], [
          { stage: 'run', startedAt: 1_000, endedAt: 3_500 },
          { stage: 'contract_check', startedAt: 3_500, endedAt: 3_500 },
          { stage: 'test', name: 'unit-a', startedAt: 4_000, endedAt: 5_000, command: 'pnpm test:a' },
          { stage: 'test', name: 'unit-b', startedAt: 4_500, endedAt: 9_000, command: 'pnpm test:b' },
          { stage: 'review', startedAt: 9_000, endedAt: 9_100 },
        ]),
        landed('r1', a),
      ],
      clean,
    );
    expect(stageOf(view.stages, 'run').durationMs).toBe(2_500);
    expect(stageOf(view.stages, 'contract_check').durationMs).toBe(0);
    // 검사가 겹쳐 돌므로 단계는 처음 시작부터 마지막 끝까지다
    expect(stageOf(view.stages, 'test').durationMs).toBe(5_000);
    expect(stageOf(view.stages, 'test').checks.map((check) => [check.name, check.durationMs, check.command])).toEqual([
      ['unit-a', 1_000, ['pnpm test:a']],
      ['unit-b', 4_500, ['pnpm test:b']],
    ]);
    expect(stageOf(view.stages, 'review').durationMs).toBe(100);
    expect(view.timed).toBe(true);
  });

  it('시간을 남기기 전의 기록에는 값을 만들지 않는다', () => {
    const view = buildCheckpointEvidence(a, history, clean);
    expect(view.timed).toBeUndefined();
    expect(JSON.stringify(view)).not.toMatch(/durationMs|command/);
  });

  it('읽을 수 없는 시각은 버리고, 명령은 다시 가린 뒤에 낸다', () => {
    const view = buildCheckpointEvidence(
      a,
      [
        ...timed('r1', [testCheck('unit-a', 'x')], [
          { stage: 'run', startedAt: 5, endedAt: 1 },
          { stage: 'contract_check', startedAt: 'a', endedAt: 2 },
          { stage: 'test', name: 'unit-a', startedAt: 1, endedAt: 2, command: 'cat /Users/someone/.npmrc secret-value' },
        ]),
        landed('r1', a),
      ],
      evidenceCleaner((text) => text.replaceAll('secret-value', '[가림]'), [['/Users/someone', '~']]),
    );
    expect(stageOf(view.stages, 'run').durationMs).toBeUndefined();
    expect(stageOf(view.stages, 'contract_check').durationMs).toBeUndefined();
    expect(stageOf(view.stages, 'test').checks[0]!.command).toEqual(['cat ~/.npmrc [가림]']);
  });

  // ── 모양으로 아는 자격 증명(#2010) ─────────────────────────────────────

  /** 값은 실행할 때 조각을 이어 만든다 */
  const fake = ['gh', 'p_', 'aB3'.repeat(12)].join('');

  it('남기기 전의 기록에 있는 자격 증명 모양도 낼 때 가린다(줄·명령·상세)', () => {
    const old = { stage: 'test', name: 'unit', ok: true, attempts: 1, evidence: [`api에서 \`X=${fake} run\` 종료 코드 0`], detail: `API_KEY=${fake}` };
    const view = buildCheckpointEvidence(a, [...timed('r1', [old], [{ stage: 'test', name: 'unit', startedAt: 1, endedAt: 2, command: `run ${fake}` }]), landed('r1', a)], clean);
    const [check] = stageOf(view.stages, 'test').checks;
    expect(JSON.stringify(view)).not.toContain(fake);
    expect(check!.evidence).toEqual(['api에서 `X=*** run` 종료 코드 0']);
    expect(check!.command).toEqual(['run ***']);
    expect(check!.detail).toEqual(['API_KEY=***']);
  });

  it('제어 글자가 값 사이에 끼어 있어도 지운 뒤에 가린다', () => {
    expect(clean(`x ${fake.slice(0, 10)}\x1b[0m${fake.slice(10)} y`)).toEqual(['x *** y']);
  });

  it('모양 가림은 줄 길이로 자르기 전에 한다', () => {
    expect(clean(`${'가'.repeat(390)} ${fake}`).join('')).not.toContain(['gh', 'p_'].join(''));
  });

  it('셸에서 이스케이프한 꼴로 남은 선언 값도 낼 때 가린다', () => {
    const redacting = evidenceCleaner((text) => text.replaceAll('hidden value', '[가림]'), []);
    expect(redacting("run hid'den v'alue")).toEqual(['run [가림]']);
  });

  it('근거 줄의 경로·줄 번호·해시·시험 이름은 그대로 둔다', () => {
    const lines = ['src/auth.ts:12:5', 'tests/test_auth.py::test_login', 'auth::tests::rejects_anonymous', `sha256:${'0f'.repeat(32)}`, 'PGPASSWORD=$DB_PASSWORD psql', 'http://auth:3000/health'];
    expect(clean(lines.join('\n'))).toEqual(lines);
  });

  it('이름이 같은 검사는 시간과 명령을 기록한 순서대로 짝짓고, 남은 검사에는 만들지 않는다', () => {
    const same = { stage: 'test', name: 'unit', ok: true, attempts: 1 };
    const view = buildCheckpointEvidence(
      a,
      [
        ...timed('r1', [same, same, same], [
          { stage: 'test', name: 'unit', startedAt: 0, endedAt: 1_000, command: 'run first' },
          { stage: 'test', name: 'other', startedAt: 0, endedAt: 9_000, command: 'run other' },
          { stage: 'test', name: 'unit', startedAt: 0, endedAt: 2_000, command: 'run second' },
        ]),
        landed('r1', a),
      ],
      clean,
    );
    expect(stageOf(view.stages, 'test').checks.map((check) => [check.durationMs, check.command])).toEqual([
      [1_000, ['run first']],
      [2_000, ['run second']],
      [undefined, undefined],
    ]);
  });

  it('명령과 테스트 근거 줄은 대입의 값을 셸 낱말 끝까지 가리고, 다른 줄은 값 뒤의 글을 남긴다', () => {
    const line = 'PASSWORD="abc"tail9 run';
    const view = buildCheckpointEvidence(a, [...timed('r1', [{ stage: 'test', name: 'unit', ok: true, attempts: 1, evidence: [line] }], [{ stage: 'test', name: 'unit', startedAt: 1, endedAt: 2, command: line }]), landed('r1', a)], clean);
    const [check] = stageOf(view.stages, 'test').checks;
    // 값 뒤에 글자가 이어 붙어 끝이 분명하지 않으면 글 끝까지 가린다
    expect(check!.command).toEqual(['PASSWORD=***']);
    expect(check!.evidence).toEqual(['PASSWORD=***']);
    expect(clean('PASSWORD=abc run', true)).toEqual(['PASSWORD=***']);
    expect(clean('PASSWORD=$DB_PASSWORD run', true)).toEqual(['PASSWORD=$DB_PASSWORD run']);
    expect(clean("'API_KEY=abc' 화면에 있음")).toEqual(["'API_KEY=***' 화면에 있음"]);
  });

  it('테스트 명령 근거 줄은 다시 가려도 파일 줄 번호와 시험 이름과 종료 코드를 남기고, 비밀은 남기지 않는다', () => {
    for (const command of ['vitest run src/auth.ts:12', 'pytest tests/test_token.py::test_login', 'cargo test auth::tests::x']) {
      const line = `api에서 \`${command}\` 종료 코드 0`;
      expect(clean(line, true)).toEqual([line]);
    }
    const view = buildCheckpointEvidence(a, [...timed('r1', [{ stage: 'test', name: 'unit', ok: true, attempts: 1, evidence: ['api에서 `TOKEN=ab tail9` 종료 코드 0'] }], []), landed('r1', a)], clean);
    expect(stageOf(view.stages, 'test').checks[0]!.evidence).toEqual(['api에서 `TOKEN=***` 종료 코드 0']);
  });
});
