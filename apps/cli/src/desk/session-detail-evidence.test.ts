import { describe, expect, it } from 'vitest';
import { cardLines } from './cards';
import { defaultSprite } from './sprite';
import { headStatus } from './sidebar';
import { stripAnsi } from './screen';
import { detailKey, openDetail, sessionDetailLines, type DetailSnapshot, type DetailState } from './session-detail';
import { DEFAULT_THEME } from './theme';
import type { CheckpointEvidenceView, DeskItem, StageEvidenceView } from './types';

/** 세션 자세히에서 고른 체크포인트의 근거를 편다(#1983) */
const item: DeskItem = { kind: 'session', id: 's1', title: '주문 메모', projectName: 'shop', state: 'idle', backend: 'claude-code', lastActivityAt: '2026-12-30T00:00:00Z' };
const snapshot: DetailSnapshot = {
  id: 's1',
  status: 'ready',
  running: false,
  checkpoints: [
    { sha: 'bbbbbbb1', shortSha: 'bbbbbbb', message: '메모 필드', createdAt: '2026-12-30T01:00:00.000Z', files: ['a.ts'], passedStages: ['run', 'contract_check', 'test'] },
    { sha: 'aaaaaaa1', shortSha: 'aaaaaaa', message: '세션 시작', createdAt: '2026-12-29T01:00:00.000Z', files: ['a.ts'] },
  ],
};

const stage = (name: string, result: StageEvidenceView['result'], extra: Partial<StageEvidenceView> = {}): StageEvidenceView => ({ stage: name, result, checks: [], lines: [], ...extra });
const view: CheckpointEvidenceView = {
  sha: 'bbbbbbb1',
  record: 'gate',
  stages: [
    stage('run', 'passed', { lines: ['api 준비됨', '파일 반영 대기 0.4초'] }),
    stage('contract_check', 'passed', { lines: ['비교한 계약 없음'] }),
    stage('browser_check', 'not_run'),
    stage('test', 'passed', { checks: [{ name: 'unit', ok: true, attempts: 1, evidence: ['api에서 `pnpm test` 종료 코드 0', '걸린 시간 3.1초'], detail: [] }] }),
    stage('concurrency_check', 'no_record'),
    stage('load_check', 'not_run'),
    stage('review', 'passed', { fromCommit: true }),
  ],
};

function state(extra: Partial<DetailState> = {}): DetailState {
  return { ...openDetail(item), snapshot, loading: false, ...extra };
}
const draw = (value: DetailState, width = 110, height = 50) => sessionDetailLines(value, { theme: DEFAULT_THEME, width, height, now: 0 }).map((line) => stripAnsi(line)).join('\n');
const row = (text: string, label: string) => text.split('\n').find((line) => line.includes(label))?.trim().replace(/\s+/g, ' ');

describe('고른 체크포인트의 근거 (#1983)', () => {
  it('단계마다 결과·걸린 시간·돌린 명령·근거를 편다', () => {
    const text = draw(state({ evidence: { bbbbbbb1: { view } } }));
    expect(row(text, '(run)')).toContain('통과');
    expect(text).toContain('api 준비됨');
    expect(text).toContain('api에서 `pnpm test` 종료 코드 0');
    expect(text).toContain('걸린 시간 3.1초');
    expect(row(text, '(browser_check)')).toContain('돌지 않음');
    expect(row(text, '(concurrency_check)')).toContain('기록 없음');
    expect(row(text, '(review)')).toContain('커밋에 통과로 적힘');
    // 시간·명령을 남기지 않는 단계는 그렇게 적는다(테스트 단계는 근거에 있다)
    expect(text.match(/걸린 시간·돌린 명령: 기록 없음/g)).toHaveLength(3);
  });

  it('시간을 남긴 기록은 돈 단계마다 걸린 시간을, 검사에는 돌린 명령을 보인다 (#1997)', () => {
    const timed: CheckpointEvidenceView = {
      sha: 'bbbbbbb1',
      record: 'gate',
      timed: true,
      stages: [
        stage('run', 'passed', { durationMs: 2_500 }),
        stage('contract_check', 'passed', { durationMs: 0 }),
        stage('browser_check', 'not_run'),
        stage('test', 'passed', {
          durationMs: 75_400,
          checks: [
            { name: 'unit', ok: true, attempts: 1, evidence: ['api에서 `pnpm test` 종료 코드 0'], detail: [], durationMs: 1_200, command: ['pnpm test'] },
            { name: 'lint', ok: true, attempts: 1, evidence: [], detail: [], durationMs: 900, command: ['pnpm lint'] },
          ],
        }),
        stage('concurrency_check', 'not_run'),
        stage('load_check', 'not_run'),
        stage('review', 'passed'),
      ],
    };
    const text = draw(state({ evidence: { bbbbbbb1: { view: timed } } }));
    expect(row(text, '(run)')).toContain('통과 · 2.5초');
    expect(row(text, '(contract_check)')).toContain('통과 · 0.0초');
    expect(row(text, '(test)')).toContain('통과 · 75초');
    expect(row(text, '✓ unit')).toContain('1.2초');
    expect(text).toContain('명령: pnpm lint');
    // 근거에 이미 있는 명령은 두 번 적지 않는다
    expect(text).not.toContain('명령: pnpm test');
    // 시간이 없는 단계(여기서는 자동 점검)만 그렇게 적고, 돌지 않은 단계에는 적지 않는다
    expect(text.match(/걸린 시간: 기록 없음/g)).toHaveLength(1);
    expect(text).not.toContain('돌린 명령: 기록 없음');
  });

  it('고른 것과 다른 체크포인트의 근거는 보이지 않는다', () => {
    const text = draw(state({ selected: 1, evidence: { bbbbbbb1: { view }, aaaaaaa1: { view } } }));
    expect(text).not.toContain('pnpm test');
    expect(draw(state({ selected: 1, evidence: { bbbbbbb1: { view } } }))).not.toContain('pnpm test');
  });

  it('불러오는 중과 실패를 알린다', () => {
    expect(draw(state({ evidence: { bbbbbbb1: {} } }))).toContain('근거를 불러오는 중');
    expect(draw(state({ evidence: { bbbbbbb1: { error: '스튜디오가 404로 답했습니다' } } }))).toContain('근거를 불러오지 못했습니다: 스튜디오가 404로 답했습니다');
  });

  it('좁은 화면에서는 긴 명령을 접어 다 보이고, PgDn으로 굴린다', () => {
    const long: CheckpointEvidenceView = { ...view, stages: view.stages.map((entry) => (entry.stage === 'test' ? { ...entry, checks: [{ ...entry.checks[0]!, evidence: [`api에서 \`${'x'.repeat(120)} END\` 종료 코드 0`] }] } : entry)) };
    expect(draw(state({ evidence: { bbbbbbb1: { view: long } } }), 60, 60)).toContain('END');
    let value = state({ evidence: { bbbbbbb1: { view } } });
    expect(draw(value, 110, 10)).not.toContain('(review)');
    for (let i = 0; i < 4; i++) value = detailKey(value, '\x1b[6~').detail!;
    expect(draw(value, 110, 10)).toContain('(review)');
    expect(detailKey(value, '\x1b[B').detail!.scroll).toBe(0);
  });

  it('체크포인트를 고르면 아직 받지 않은 것의 근거만 부른다', () => {
    expect(detailKey(state({ evidence: { bbbbbbb1: { view } } }), '\x1b[B').action).toEqual({ kind: 'evidence', sha: 'aaaaaaa1' });
    expect(detailKey(state({ selected: 1, evidence: { bbbbbbb1: { view }, aaaaaaa1: {} } }), '\x1b[A').action).toBeUndefined();
  });

  it('카드의 "통과" 옆에 지난 단계 수를 적고, 모르면 적지 않는다', () => {
    expect(headStatus({ ...item, gate: { state: 'passed', checkpoints: 1, passedStages: 3 } }).label).toBe('검증 통과 3단계');
    expect(headStatus({ ...item, gate: { state: 'passed', checkpoints: 1 } }).label).toBe('검증 통과');
  });

  it('카드의 머리와 고른 카드의 검증 줄에 단계 수가 있다', () => {
    const passed: DeskItem = { ...item, gate: { state: 'passed', checkpoints: 1, passedStages: 3 } };
    const draw = (target: DeskItem) =>
      cardLines({ item: target, selected: true, flagged: false, withLimits: false, sprite: defaultSprite('claude-code') }, 84, DEFAULT_THEME, 0).map((line) => stripAnsi(line)).join('\n');
    expect(draw(passed)).toContain('검증 통과 3단계');
    // 머리가 "작업 중"이어도 고른 카드의 검증 줄에는 단계 수가 남는다
    expect(draw({ ...passed, state: 'working' })).toContain('검증 통과 3단계');
    // "확인 필요"에는 단계 수를 붙이지 않는다
    expect(draw({ ...passed, attention: 'needs_review' })).not.toContain('3단계');
  });
});
