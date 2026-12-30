/** 값 모양 가림의 규칙 범위 */
import { describe, expect, it } from 'vitest';
import { joinedCredentialRanges, redactCredentialShapes, redactCutShapes, redactModelKeys } from './credential-shapes';

/** 시험 값은 실행할 때 조각을 이어 만든다 */
const body = (length: number) => 'aB3'.repeat(Math.ceil(length / 3)).slice(0, length);
const upper = (length: number) => 'A7'.repeat(Math.ceil(length / 2)).slice(0, length);
const make = (...parts: string[]) => parts.join('');

const VALUES: ReadonlyArray<readonly [string, string]> = [
  ['AWS', make('AK', 'IA', upper(16))],
  ['GitHub', make('gh', 'p_', body(36))],
  ['GitHub PAT', make('github', '_pat_', body(40))],
  ['Slack', make('xo', 'xb-', body(24))],
  ['sk', make('s', 'k-', body(48))],
  ['sk-ant', make('s', 'k-', 'ant-api', '03-', body(80))],
  ['sk-proj', make('s', 'k-', 'proj-', body(100))],
  ['Stripe', make('s', 'k_', 'live_', body(24))],
  ['Google', make('AI', 'za', body(35))],
  ['JWT', make('ey', 'J', body(20), '.', 'ey', 'J', body(20), '.', body(30))],
  ['npm', make('np', 'm_', body(36))],
  ['GitLab', make('glp', 'at-', body(20))],
];

const AROUND = ['', ' ', 'abc', 'Z', '7', '_', 'name_', '\\n', '%3D', '값'];

describe('가림 규칙 범위', () => {
  it.each(VALUES)('%s 모양의 규칙 범위', (_name, value) => {
    for (const before of AROUND) {
      expect(redactCredentialShapes(`${before}${value} end`), JSON.stringify(before)).toBe(`${before}*** end`);
    }
  });

  it('고정 길이 모양의 규칙 범위', () => {
    const value = VALUES[0]![1];
    for (const after of ['', 'abc', '_x', 'Z9']) expect(redactCredentialShapes(`${value}${after}`)).toBe(`***${after}`);
  });

  it('인증 방식의 규칙 범위', () => {
    const token = body(32);
    for (const before of ['', 'x', '7']) {
      expect(redactCredentialShapes(`${before}${make('Bea', 'rer ')}${token}`)).toBe(`${before}Bearer ***`);
      expect(redactCredentialShapes(`${before}${make('Authori', 'zation: ')}Basic ${token}`)).toBe(`${before}Authorization: ***`);
    }
  });

  it.each([
    'task-manager-frontend-service-configuration',
    'disk-usage-monitoring-and-alerting-rules',
    'ask-me-anything-about-the-deployment',
    'task-ant-colony-optimization-solver',
    `task-${'3f2a9c1e8b7d4a6f'.repeat(2)}`,
    'task-RefactorPaymentServiceAndAddIntegrationCoverage',
    'task_test_configuration',
    'risk_live_monitoring_dashboard',
    'keyJsonParserFactory.configuration.load',
    'surveyJsonDocument.definitions.items',
    'torchbearer responsibilities',
    'pnpm_config_store_dir=/cache/pnpm',
    'highs_and_lows of ghost_pages',
  ])('평범한 글은 그대로 둔다: %s', (text) => {
    expect(redactCredentialShapes(text)).toBe(text);
    expect(redactCutShapes(text)).toBe(text);
    expect(redactModelKeys(text, '***')).toBe(text);
  });

  it('헤더 규칙은 평범한 글의 줄 끝까지 넓히지 않는다', () => {
    // 이름에 비밀 낱말이 있어 대입 가림이 첫 낱말만 가린다(전부터의 동작)
    expect(redactCredentialShapes('Preauthorization: basic requirements apply')).toBe('Preauthorization: *** requirements apply');
  });

  it('잘려서 앞부분만 남은 값도 가린다', () => {
    for (const value of [make('gh', 'p_', body(9)), make('AK', 'IA', upper(9)), make('np', 'm_', body(9)), make('glp', 'at-', body(9)), make('s', 'k-', 'ant-api', '03-', body(9))]) {
      for (const before of ['', ' ', 'abc', '_']) expect(redactCutShapes(`${before}${value}`), before).toBe(`${before}***`);
    }
  });

  it('모델 통로의 키 가림도 같은 범위다', () => {
    const value = make('s', 'k-', body(48));
    for (const before of AROUND) expect(redactModelKeys(`${before}${value}`, '[x]')).toBe(`${before}[x]`);
  });

  it('조각을 이은 글에서도 같은 범위를 찾는다', () => {
    for (const [name, value] of VALUES) {
      const found = joinedCredentialRanges(`abc${value}`, new Set());
      expect(found.some((range) => range.from === 3 && range.to === 3 + value.length), name).toBe(true);
    }
  });

  it('큰 입력에서도 글 길이에 비례해 끝난다', () => {
    const inputs = ['AKIA', 'ghp_', 'github_pat_', 'xoxb-', 'ask-', 'sk-', 'sk_test_', 'AIza', 'eyJ', 'eyJ-', 'npm_', 'glpat-', 'xBearer ', 'xauthorization: Basic ']
      .map((unit) => unit.repeat(Math.ceil(200_000 / unit.length)));
    inputs.push(`${'eyJ'.repeat(30_000)}.${'eyJ'.repeat(30_000)}.x`);
    const started = performance.now();
    for (const input of inputs) {
      redactCredentialShapes(input);
      redactCutShapes(input);
      redactModelKeys(input, '***');
      joinedCredentialRanges(input, new Set());
    }
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});
