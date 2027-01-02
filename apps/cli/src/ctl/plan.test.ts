import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { StudioRequestError, type StudioClient } from '../desk/client';
import type { DeskPlan, DeskPlanTask } from '../desk/plans';
import { ctlMain } from './main';
import { EXIT } from './phase';

// 저장소의 작업 명세 파일을 검사하고 돌리는 명령(#2047). 명세를 읽는 것은 진짜고 스튜디오만 가짜다

let root = '';
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), 'plan-ctl-')));
  put('studio.yaml', 'version: 1\nname: demo\nservices:\n  app: { source: managed, template: nextjs, path: app, port: 3000, preview: browser }\n');
  put('compose.yaml', 'services:\n  app: { image: "busybox:1.37" }\n');
  put('app/readme.txt', '데모\n');
  put('contract.yaml', 'openapi: 3.1.0\n');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function put(name: string, content: string): void {
  mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
  writeFileSync(path.join(root, name), content);
}

const GOOD = `version: 1
id: demo
contracts: [{ path: contract.yaml }]
tasks:
  - id: a
    title: 가
    body: 가를 만든다
    allowed_paths: [app/a]
    expected_files: [app/a/out.txt]
    done_command: 'true'
    tell: { avoid: [새 라이브러리] }
`;

const task = (patch: Partial<DeskPlanTask> = {}): DeskPlanTask => ({ id: 'a', title: '가', dependsOn: [], status: 'queued', paths: ['app/a'], expectedFiles: ['app/a/out.txt'], maxAttempts: 2, ...patch });
const plan = (tasks: DeskPlanTask[], patch: Partial<DeskPlan> = {}): DeskPlan => ({
  id: 'abc123',
  projectId: 'demo',
  request: '명세 demo: 가',
  status: 'running',
  createdAt: '2027-01-02T00:00:00Z',
  source: 'file',
  planFile: { id: 'demo', path: 'plans/demo.yaml', sha256: 'f'.repeat(64), contracts: [{ path: 'contract.yaml', sha256: 'e'.repeat(64) }] },
  lanes: [{ id: 'lane-1', paths: ['app/a'], status: 'running', tasks }],
  ...patch,
});

/** 부른 것을 적고, plan()을 부를 때마다 다음 상태를 돌려주는 스튜디오 */
function studio(steps: DeskPlan[], patch: Record<string, unknown> = {}) {
  const calls: unknown[][] = [];
  const next = (): DeskPlan => (steps.length > 1 ? steps.shift()! : steps[0]!);
  const call =
    (name: string, result: () => unknown) =>
    async (...args: unknown[]) => {
      calls.push([name, ...args]);
      return result();
    };
  const client = {
    serverExperimental: async () => true,
    projects: async () => [{ id: 'demo', name: 'demo', folder: root }],
    plans: async () => [steps[0]!],
    plan: async () => next(),
    createFilePlan: call('createFilePlan', next),
    resumePlan: call('resumePlan', next),
    answerPlanTask: call('answerPlanTask', next),
    approvePlan: call('approvePlan', next),
    rejectPlan: call('rejectPlan', next),
    ...patch,
  };
  return { calls, client: client as unknown as StudioClient };
}

async function run(args: string[], client?: StudioClient, deps: { tty?: boolean; signal?: AbortSignal; dockerReady?: () => Promise<boolean>; env?: Record<string, string> } = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await ctlMain(['plan', ...args], {
    env: {},
    cwd: root,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    timing: { planPollMs: 1 },
    connect: async () => {
      if (!client) throw new Error('스튜디오에 붙지 않아야 합니다');
      return client;
    },
    ...deps,
  });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

describe('plan check', () => {
  it('스튜디오 없이 검사하고, 강제하는 것과 전하기만 하는 것을 나눠 보인다', async () => {
    put('plans/demo.yaml', GOOD);
    const { code, out } = await run(['check', 'plans/demo.yaml']);
    expect(code).toBe(EXIT.ok);
    expect(out).toContain('문제 없음. 명세 demo, 작업 1개');
    expect(out).toContain('강제함  어느 작업도 고치지 못하는 계약 파일: contract.yaml');
    for (const line of ['고쳐도 되는 경로: app/a', '나와야 하는 파일: app/a/out.txt', '완료 명령: true', '시도 상한: 3번']) expect(out).toContain(`강제함       ${line}`);
    for (const line of ['하는 일: 가를 만든다', '하지 말 것: 새 라이브러리']) expect(out).toContain(`전하기만 함  ${line}`);
  });

  it('틀린 곳을 모두 찍고 1로 끝난다', async () => {
    put('plans/demo.yaml', GOOD.replace('id: demo', 'id: demo\nowner: kim').replace('[app/a/out.txt]', '[lib/out.txt]').replace('contract.yaml', 'nope.yaml'));
    const text = await run(['check', 'plans/demo.yaml']);
    expect(text.code).toBe(EXIT.failed);
    expect(text.err).toContain('문제 3개');
    expect(text.err).toContain("'nope.yaml'을 읽지 못했습니다");
    expect(text.err).toContain('owner: 모르는 키입니다');
    expect(text.err).toContain("'lib/out.txt'은 이 작업의 allowed_paths 밖");
    const json = await run(['check', 'plans/demo.yaml', '--json']);
    expect(JSON.parse(json.out)).toMatchObject({ ok: false, problems: [expect.stringContaining('owner'), expect.stringContaining('nope.yaml'), expect.stringContaining('lib/out.txt')] });
  });

  it('프로젝트 밖의 파일은 어느 프로젝트인지 몰라 8로 끝난다', async () => {
    rmSync(path.join(root, 'studio.yaml'));
    put('demo.yaml', GOOD);
    expect(await run(['check', 'demo.yaml'])).toMatchObject({ code: EXIT.notFound, err: expect.stringContaining('studio.yaml') });
  });
});

describe('저장소의 예시', () => {
  it('examples/orders의 명세가 검사를 통과한다', async () => {
    const example = path.resolve(import.meta.dirname, '../../../../examples/orders/plans/shipping-fee.yaml');
    expect(await run(['check', example])).toMatchObject({ code: EXIT.ok, err: '' });
  });
});

describe('plan run · resume', () => {
  it('프로젝트 안 경로로 곧바로 시작하고, 바뀔 때마다 한 줄씩 내다가 확인되면 0으로 끝난다', async () => {
    put('plans/demo.yaml', GOOD);
    const { calls, client } = studio([
      plan([task()]),
      plan([task({ status: 'running' })]),
      plan([task({ status: 'claimed' })]),
      plan([task({ status: 'claimed' })]),
      plan([task({ status: 'running', attempts: 1, feedback: '나와야 하는 파일이 없습니다' })]),
      plan([task({ status: 'done', attempts: 1, feedback: '나와야 하는 파일이 없습니다' })], { status: 'integrating', integration: { status: 'running', files: [], deleted: [] } }),
      plan([task({ status: 'done', attempts: 1 })], { status: 'done', integration: { status: 'done', files: ['app/a/out.txt'], deleted: [], checkpoint: { shortSha: 'c0ffee' }, sessionId: 's9' } }),
    ]);
    const { code, out } = await run(['run', 'plans/demo.yaml'], client);
    expect(code).toBe(EXIT.ok);
    expect(calls).toEqual([['createFilePlan', 'demo', 'plans/demo.yaml', true]]);
    expect(out.split('\n')).toEqual([
      '계획 abc123 시작했습니다: 명세 demo: 가',
      'a  작업 중  가',
      'a  끝났다고 함  가',
      'a  작업 중  확인 실패 1/2번  가',
      '    나와야 하는 파일이 없습니다',
      'a  확인됨  확인 실패 1/2번  가',
      '통합  작업 중',
      '통합  끝남',
      '계획 abc123 끝남',
      '체크포인트 c0ffee, 파일 1개, 통합 세션 s9',
    ]);
  });

  it('사람이 필요하면 다음에 칠 명령을 알리고, 보고 있는 터미널이면 벨을 울린다. 실패하면 1이다', async () => {
    const steps = () => [plan([task({ status: 'waiting_approval' })]), plan([task({ status: 'failed', attempts: 2, needsHuman: true, summary: '시도 상한에 닿았습니다' })], { status: 'failed', error: '레인이 실패했습니다' })];
    const shown = await run(['resume', 'abc'], studio(steps()).client, { tty: true });
    expect(shown.code).toBe(EXIT.failed);
    expect(shown.out).toContain('\x07    사람이 허락해야 시작합니다: jangseung plan approve abc123 a');
    expect(shown.out).toContain('\x07    사람이 봐야 합니다: 시도 상한에 닿았습니다');
    expect(shown.out).toContain('이어서: jangseung plan resume abc123');
    expect((await run(['resume', 'abc'], studio(steps()).client)).out).not.toContain('\x07');
  });

  const NOTE = 'CLI가 시작 창에서 사람의 답을 기다립니다(폴더 신뢰 등). 원본 폴더에서 claude를 한 번 켜 신뢰를 고르면 다음부터 묻지 않습니다';
  const stuck = (patch: Partial<DeskPlan['lanes'][number]> = {}) => plan([task({ status: 'running' })], { lanes: [{ id: 'lane-1', sessionId: 's7', paths: ['app/a'], status: 'running', tasks: [task({ status: 'running' })], waiting: NOTE, waitingHuman: true, ...patch }] });

  it('CLI가 사람을 기다리면 무엇을 기다리는지와 답하는 명령을 한 번 알리고 벨을 울린다. CLI가 뜨는 중이라는 글은 찍지 않는다', async () => {
    const steps = [stuck({ waiting: '터미널의 claude가 뜨기를 기다립니다.', waitingHuman: undefined }), stuck(), stuck(), plan([task({ status: 'done' })], { status: 'done' })];
    const { out, code } = await run(['resume', 'abc'], studio(steps).client, { tty: true });
    expect(code).toBe(EXIT.ok);
    expect(out).not.toContain('뜨기를 기다립니다');
    expect(out.split(NOTE)).toHaveLength(2);
    expect(out).toContain(`\x07    사람을 기다립니다: ${NOTE}`);
    expect(out).toContain('보기: jangseung read s7');
    expect(out).toContain('답하기: jangseung keys s7 <키>');
  });

  it('plan status는 글과 --json에 같은 것을 싣고, 끝난 계획의 남은 글은 보이지 않는다', async () => {
    const text = await run(['status', 'abc'], studio([stuck()]).client);
    expect(text.out).toContain(`사람을 기다립니다: ${NOTE}`);
    expect(text.out).toContain('답하기: jangseung keys s7 <키>');
    const json = JSON.parse((await run(['status', 'abc', '--json'], studio([stuck()]).client)).out);
    expect(json.lanes[0]).toMatchObject({ sessionId: 's7', waiting: NOTE, waitingHuman: true, answer: { read: 'jangseung read s7', keys: 'jangseung keys s7 <키>' } });
    // 계획을 고르지 않은 목록에서도 어느 계획이 멈춰 있는지 보인다
    expect((await run(['status'], studio([stuck()]).client)).out).toMatch(/^abc123\t.*\t사람을 기다림$/);
    expect(JSON.parse((await run(['status', '--json'], studio([stuck()]).client)).out)[0].lanes[0].answer.keys).toBe('jangseung keys s7 <키>');
    expect((await run(['status'], studio([stuck({ waitingHuman: undefined })]).client)).out).not.toContain('사람을 기다림');
    const booting = await run(['status', 'abc'], studio([stuck({ waiting: '터미널의 claude가 뜨기를 기다립니다.', waitingHuman: undefined })]).client);
    expect(booting.out).toContain('기다림       터미널의 claude가 뜨기를 기다립니다.');
    expect(booting.out).not.toContain('답하기');
    expect((await run(['status', 'abc'], studio([{ ...stuck(), status: 'interrupted' }]).client)).out).not.toContain('기다립니다');
  });

  it('Docker가 꺼져 있으면 시작도 이어 돌리기도 하지 않는다. 다른 컴퓨터의 스튜디오면 묻지 않는다', async () => {
    put('plans/demo.yaml', GOOD);
    for (const args of [['run', 'plans/demo.yaml'], ['resume', 'abc']]) {
      const { calls, client } = studio([plan([task({ status: 'done' })], { status: 'done' })]);
      const off = await run(args, client, { dockerReady: async () => false });
      expect(off).toMatchObject({ code: EXIT.failed, err: expect.stringContaining('Docker가 꺼져 있어') });
      expect(calls).toEqual([]);
      expect((await run(args, client, { dockerReady: async () => true })).code).toBe(EXIT.ok);
      const remote = { dockerReady: () => Promise.reject(new Error('묻지 않아야 합니다')) };
      expect((await run([...args, '--url', 'http://studio.example:3000'], client, remote)).code).toBe(EXIT.ok);
      expect((await run(args, client, { ...remote, env: { JANGSEUNG_URL: 'http://studio.example:3000' } })).code).toBe(EXIT.ok);
    }
  });

  it('--json은 끝난 계획만 stdout에 한 줄로 쓰고, --no-wait는 id만 쓰고 기다리지 않는다', async () => {
    const json = await run(['resume', 'abc123', '--json'], studio([plan([task({ status: 'running' })]), plan([task({ status: 'done' })], { status: 'done' })]).client);
    expect(JSON.parse(json.out)).toMatchObject({ id: 'abc123', status: 'done' });
    expect(json.err).toContain('a  확인됨');
    const fire = await run(['resume', 'abc123', '--no-wait'], studio([plan([task({ status: 'running' })])]).client);
    expect(fire).toMatchObject({ code: EXIT.ok, out: 'abc123' });
  });

  it('지켜보다 그만두면 계획은 계속 돈다고 알리고 성공으로 끝나지 않는다', async () => {
    const controller = new AbortController();
    controller.abort();
    const { code, err } = await run(['resume', 'abc123'], studio([plan([task({ status: 'running' })])]).client, { signal: controller.signal });
    expect(code).toBe(EXIT.failed);
    expect(err).toContain('계획은 계속 돕니다');
  });

  it('스튜디오를 몇 번 읽지 못해도 이어서 보고, 계속 못 읽거나 거절하면 멈춘다', async () => {
    let misses = 2;
    const flaky = studio([plan([task({ status: 'running' })])], { plan: async () => (misses-- > 0 ? Promise.reject(new TypeError('fetch failed')) : plan([task({ status: 'done' })], { status: 'done' })) });
    expect((await run(['resume', 'abc123'], flaky.client)).code).toBe(EXIT.ok);
    const down = studio([plan([task()])], { plan: async () => Promise.reject(new TypeError('fetch failed')) });
    expect((await run(['resume', 'abc123'], down.client)).code).toBe(EXIT.unreachable);
    const gone = studio([plan([task()])], { plan: async () => Promise.reject(new StudioRequestError('계획을 찾을 수 없습니다', 404)) });
    expect((await run(['resume', 'abc123'], gone.client)).code).toBe(EXIT.notFound);
  });

  it('스튜디오가 알린 문제는 모두 보이고, 실험 기능이 꺼졌거나 등록하지 않은 폴더면 시작하지 않는다', async () => {
    put('plans/demo.yaml', GOOD);
    const refused = studio([plan([task()])], { createFilePlan: async () => Promise.reject(new StudioRequestError('문제가 2개\n- 하나\n- 둘', 400)) });
    expect(await run(['run', 'plans/demo.yaml'], refused.client)).toMatchObject({ code: EXIT.failed, err: '문제가 2개\n- 하나\n- 둘' });
    const off = studio([plan([task()])], { serverExperimental: async () => false });
    expect(await run(['run', 'plans/demo.yaml'], off.client)).toMatchObject({ code: EXIT.failed, err: expect.stringContaining('JANGSEUNG_EXPERIMENTAL=1') });
    const unknown = studio([plan([task()])], { projects: async () => [] });
    expect(await run(['run', 'plans/demo.yaml'], unknown.client)).toMatchObject({ code: EXIT.notFound, err: expect.stringContaining('등록') });
    expect([...off.calls, ...unknown.calls]).toEqual([]);
  });

  it('폴더를 모르는 프로젝트는 --project로 고르고, studio.yaml이 있는 자리에서 경로를 잰다', async () => {
    put('plans/demo.yaml', GOOD);
    const { calls, client } = studio([plan([task()])], { projects: async () => [{ id: 'orders', name: 'orders' }] });
    await run(['run', 'plans/demo.yaml', '--project', 'orders', '--no-wait'], client);
    await run(['run', 'other/x.yaml', '--project', 'orders', '--no-wait'], client);
    expect(calls).toEqual([
      ['createFilePlan', 'orders', 'plans/demo.yaml', true],
      ['createFilePlan', 'orders', 'other/x.yaml', true],
    ]);
  });
});

describe('plan status · approve', () => {
  it('작업마다 끝났다고 함과 확인됨을 나눠 보이고, 강제하는 것과 전하기만 하는 것을 나눈다', async () => {
    const value = plan([task({ status: 'done' }), task({ id: 'b', title: '나', status: 'claimed', request: '나를 만든다' }), task({ id: 'c', title: '다', status: 'skipped', summary: '앞 작업이 실패했습니다' })]);
    const { code, out } = await run(['status', 'abc'], studio([value]).client);
    expect(code).toBe(EXIT.ok);
    expect(out).toContain('명세 plans/demo.yaml (시작할 때의 내용, sha256 ffffffffffff)');
    expect(out).toContain('a  확인됨  가');
    expect(out).toContain('b  끝났다고 함  나');
    expect(out).toContain('c  건너뜀  다\n    까닭         앞 작업이 실패했습니다');
    expect(out).toContain('    강제함       고쳐도 되는 경로: app/a');
    expect(out).toContain('    전하기만 함  하는 일: 나를 만든다');
    expect((await run(['status'], studio([value]).client)).out).toBe('abc123\t실행 중\tdemo\tplans/demo.yaml\t명세 demo: 가');
    expect((await run(['status', 'zzz'], studio([value]).client)).code).toBe(EXIT.notFound);
  });

  it('작업을 적으면 그 작업을, 안 적으면 계획을 허락하거나 거절한다', async () => {
    const { calls, client } = studio([plan([task()])]);
    for (const args of [['abc', 'a'], ['abc', 'a', '--reject', '--reason', '내일'], ['abc'], ['abc', '--reject']]) expect((await run(['approve', ...args], client)).code).toBe(EXIT.ok);
    expect(calls).toEqual([
      ['answerPlanTask', 'abc123', 'a', true, undefined],
      ['answerPlanTask', 'abc123', 'a', false, '내일'],
      ['approvePlan', 'abc123', false],
      ['rejectPlan', 'abc123'],
    ]);
  });

  it('틀린 사용법은 스튜디오에 붙기 전에 2로 끝난다', async () => {
    for (const args of [[], ['go'], ['check'], ['run'], ['run', 'a', 'b'], ['status', 'a', 'b'], ['resume'], ['approve'], ['approve', 'a', 'b', 'c'], ['approve', 'a', '--reason', 'x'], ['status', '--no-wait'], ['run', 'a', '--reject'], ['resume', 'a', '--project', 'p']]) {
      expect((await run(args)).code, args.join(' ')).toBe(EXIT.usage);
    }
  });
});
