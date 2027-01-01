import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { contentSha256, loadPlanFile, parsePlanFile } from './plan-file';
import { planLanes } from './task-plan';

const GOOD = `version: 1
id: login
contracts:
  - path: api/openapi.yaml
tasks:
  - id: login-api
    title: 로그인 API
    body: 이메일과 비밀번호를 받아 세션 쿠키를 준다
    allowed_paths: [api/src/login/]
    expected_files: [api/src/login/handler.ts]
    done_command: pnpm test login
    done_service: api
    max_attempts: 2
    tell:
      context: [api/openapi.yaml]
      steps: [테스트를 먼저 쓴다, 처리기를 쓴다]
      avoid: [새 라이브러리를 넣지 않는다]
  - id: login-ui
    title: 로그인 화면
    body: 로그인 폼을 만든다
    allowed_paths: [web/login]
    expected_files: [web/login/page.tsx]
    needs_approval: true
    backend: claude-code
    model: haiku
`;

const problemsOf = (source: string, self?: string): string[] => {
  const result = parsePlanFile(source, self === undefined ? {} : { self });
  return result.ok ? [] : result.problems;
};

/** 작업들만 바꿔 가며 본다 */
const withTasks = (...tasks: string[]): string => `version: 1\nid: p\ntasks:\n${tasks.map((task) => `  - ${task}\n`).join('')}`;
const task = (id: string, paths: string, more = ''): string => `{ id: ${id}, title: t, body: b, allowed_paths: [${paths}], done_command: 'true'${more ? `, ${more}` : ''} }`;

describe('명세 파일 읽기', () => {
  it('키를 읽고 적지 않은 것은 기본값으로 채운다', () => {
    const result = parsePlanFile(GOOD);
    expect(result).toEqual({
      ok: true,
      plan: {
        id: 'login',
        contracts: ['api/openapi.yaml'],
        tasks: [
          {
            id: 'login-api',
            title: '로그인 API',
            body: '이메일과 비밀번호를 받아 세션 쿠키를 준다',
            blockedBy: [],
            allowedPaths: ['api/src/login'],
            expectedFiles: ['api/src/login/handler.ts'],
            doneCommand: 'pnpm test login',
            doneService: 'api',
            maxAttempts: 2,
            needsApproval: false,
            tell: { context: ['api/openapi.yaml'], steps: ['테스트를 먼저 쓴다', '처리기를 쓴다'], avoid: ['새 라이브러리를 넣지 않는다'] },
          },
          {
            id: 'login-ui',
            title: '로그인 화면',
            body: '로그인 폼을 만든다',
            blockedBy: [],
            allowedPaths: ['web/login'],
            expectedFiles: ['web/login/page.tsx'],
            maxAttempts: 3,
            needsApproval: true,
            backend: 'claude-code',
            model: 'haiku',
            tell: { context: [], steps: [], avoid: [] },
          },
        ],
      },
    });
  });

  it('틀린 곳을 첫 번째에서 멈추지 않고 줄 번호와 함께 모두 알린다', () => {
    const problems = problemsOf(`version: 2
id: Login
owner: kim
tasks:
  - id: a
    title: 가
    body: 나
    allowed_paths: [src/a]
    blocked_by: [b, ghost]
    done_command: 'true'
    retries: 3
  - id: b
    title: 나
    allowed_paths: [src/b/**]
    blocked_by: [a]
    done_command: 'true'
    max_attempts: 0
`);
    expect(problems).toEqual([
      '1줄: version: 1이어야 합니다',
      expect.stringMatching(/^2줄: id: 소문자로 시작하고/),
      '3줄: owner: 모르는 키입니다',
      "5줄: tasks a: 없는 작업 'ghost'을(를) 기다립니다",
      '5줄: tasks a: 서로 기다리는 순환입니다: a → b → a',
      '11줄: tasks a.retries: 모르는 키입니다',
      '12줄: tasks b.body: 꼭 있어야 합니다',
      expect.stringMatching(/^14줄: tasks b\.allowed_paths\[0\]: 와일드카드는 쓰지 못합니다/),
      '17줄: tasks b.max_attempts: 1 이상이어야 합니다',
    ]);
  });

  it.each([
    ['함께 도는 작업의 경로가 겹친다', withTasks(task('a', 'src'), task('b', 'src/b')), "함께 도는 작업 'a'과 고쳐도 되는 경로가 겹칩니다"],
    ['대소문자만 다른 경로도 겹친다', withTasks(task('a', 'src/A'), task('b', 'src/a')), '겹칩니다'],
    ['id가 겹친다', withTasks(task('a', 'x'), task('a', 'y')), "id 'a'가 겹칩니다"],
    ['자기를 기다린다', withTasks(task('a', 'x', 'blocked_by: [a]')), '자기 자신을 기다립니다'],
    ['한 세션에서 도는 작업의 AI가 다르다', withTasks(task('a', 'x', 'backend: codex'), task('b', 'y', 'blocked_by: [a]')), 'backend이 같아야'],
    ['확인할 것이 없다', withTasks('{ id: a, title: t, body: b, allowed_paths: [x] }'), 'expected_files와 done_command 중 하나는 있어야 합니다'],
    ['나와야 하는 파일이 범위 밖이다', withTasks('{ id: a, title: t, body: b, allowed_paths: [x], expected_files: [y/z] }'), 'allowed_paths 밖이라 나올 수 없습니다'],
    ['나와야 하는 것이 폴더다', withTasks('{ id: a, title: t, body: b, allowed_paths: [x], expected_files: [x/y/] }'), '파일 경로여야 합니다'],
    ['프로젝트 밖 경로다', withTasks(task('a', '../other')), '프로젝트 안의 상대 경로여야 합니다'],
    ['프로젝트 전체를 적었다', withTasks(task('a', './')), '프로젝트 전체는 적을 수 없습니다'],
    ['실행기가 모르는 AI다', withTasks(task('a', 'x', 'backend: api')), '쓸 수 있는 값: claude-code'],
    ['완료 명령이 두 줄이다', withTasks('{ id: a, title: t, body: b, allowed_paths: [x], done_command: "a\\nb" }'), '한 줄이어야 합니다'],
    ['서비스만 적었다', withTasks('{ id: a, title: t, body: b, allowed_paths: [x], expected_files: [x/y], done_service: api }'), 'done_command가 없어 쓰이지 않습니다'],
    ['같은 키를 두 번 적었다', 'version: 1\nid: a\nid: b\n', 'YAML로 읽지 못했습니다'],
    ['빈 파일이다', '', '파일이 비어 있습니다'],
  ])('거절한다: %s', (_name, source, message) => {
    expect(problemsOf(source).join('\n')).toContain(message);
  });

  it('계약 파일이나 명세 파일 자신을 고칠 수 있는 작업은 거절한다', () => {
    const source = `version: 1\nid: p\ncontracts: [{ path: api/openapi.yaml }]\ntasks:\n  - ${task('a', 'API')}\n  - ${task('b', 'plans')}\n`;
    expect(problemsOf(source, 'plans/p.yaml')).toEqual([expect.stringContaining("'API'에 아무 작업도 고치지 못하는 파일 'api/openapi.yaml'"), expect.stringContaining("'plans'에 아무 작업도 고치지 못하는 파일 'plans/p.yaml'")]);
  });

  it('통과한 파일은 실행기의 레인 나누기도 통과한다', () => {
    const result = parsePlanFile(GOOD);
    if (!result.ok) throw new Error(result.problems.join('\n'));
    const lanes = planLanes({ tasks: result.plan.tasks.map((item) => ({ id: item.id, title: item.title, request: item.body, paths: item.allowedPaths, dependsOn: item.blockedBy, backend: item.backend, model: item.model })) });
    expect(lanes.map((lane) => lane.tasks.map((item) => item.id))).toEqual([['login-api'], ['login-ui']]);
  });
});

describe('프로젝트 폴더에서 명세 읽기', () => {
  function project(): string {
    const root = mkdtempSync(path.join(tmpdir(), 'plan-file-'));
    mkdirSync(path.join(root, 'plans'));
    mkdirSync(path.join(root, 'api'));
    writeFileSync(path.join(root, 'api/openapi.yaml'), 'openapi: 3.1.0\n');
    writeFileSync(path.join(root, 'plans/login.yaml'), GOOD);
    return root;
  }

  it('읽은 글과 계약 파일의 checksum을 함께 돌려준다', () => {
    const loaded = loadPlanFile(project(), 'plans/login.yaml', { services: ['api'] });
    expect(loaded).toMatchObject({ ok: true, sha256: contentSha256(GOOD), contracts: [{ path: 'api/openapi.yaml', sha256: contentSha256('openapi: 3.1.0\n') }] });
  });

  it('없는 파일과 없는 서비스를 모두 알린다', () => {
    const root = project();
    writeFileSync(path.join(root, 'plans/login.yaml'), GOOD.replaceAll('api/openapi.yaml', 'api/none.yaml'));
    const loaded = loadPlanFile(root, 'plans/login.yaml', { services: ['web'] });
    expect(loaded).toEqual({
      ok: false,
      problems: [expect.stringContaining("'api/none.yaml'을 읽지 못했습니다"), expect.stringContaining("done_service: 'api'가 studio.yaml에 없습니다"), expect.stringContaining("tell.context[0]: 'api/none.yaml'이 없습니다")],
    });
  });

  it('링크인 명세와 계약은 따라가지 않는다', () => {
    const root = project();
    symlinkSync(path.join(root, 'plans/login.yaml'), path.join(root, 'plans/link.yaml'));
    expect(loadPlanFile(root, 'plans/link.yaml', { services: ['api'] })).toMatchObject({ ok: false });
    expect(loadPlanFile(root, '../x.yaml', { services: ['api'] })).toMatchObject({ ok: false });
  });
});
