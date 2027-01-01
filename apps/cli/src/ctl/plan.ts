/**
 * `jangseung plan …`: 저장소에 둔 작업 명세 파일을 검사하고, 돌리고, 지켜본다(#2047).
 * 명세를 읽는 규칙은 @jangseung/agent의 `loadPlanFile` 하나고, 돌리고 확인하는 일은 스튜디오의 계획 실행기가 한다. 여기에는 판정이 없다
 */
import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { loadProject, SPEC_FILE } from '@jangseung/spec';
import { StudioRequestError } from '../desk/client';
import { projectHere } from '../desk/here';
import { laneWaiting, planStatus, planTaskStatus, planTaskTerms, stepStatus, type DeskPlan, type DeskPlanLane, type DeskPlanTask } from '../desk/plans';
import { cleanText } from '../desk/screen';
import { CtlError } from './connect';
import { findProject, type Ctx } from './commands';
import { EXIT } from './phase';

const clean = (text: string | undefined): string => cleanText(text ?? '').replace(/\s+/g, ' ').trim();
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function termLines(task: Parameters<typeof planTaskTerms>[0]): string[] {
  const { enforced, told } = planTaskTerms(task);
  return [...enforced.map((line) => `    강제함       ${clean(line)}`), ...told.map((line) => `    전하기만 함  ${clean(line)}`)];
}

/** 이 파일이 든 프로젝트 폴더: 위쪽에서 studio.yaml이 처음 나오는 곳 */
function specRoot(file: string): string | undefined {
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
    if (existsSync(path.join(dir, SPEC_FILE))) return dir;
    if (dir === path.dirname(dir)) return undefined;
  }
}

const inside = (root: string, file: string): string => path.relative(root, file).split(path.sep).join('/');

// ─── check ───

export async function planCheck(file: string, options: { env: Record<string, string | undefined>; cwd: string; json: boolean; out: (line: string) => void; err: (line: string) => void }): Promise<number> {
  const target = path.resolve(options.cwd, file);
  const root = specRoot(target);
  if (!root) throw new CtlError(`${file}이(가) 든 프로젝트를 찾지 못했습니다(위쪽 폴더에 ${SPEC_FILE}이 없습니다)`, EXIT.notFound);
  const project = await loadProject(root);
  // 명세를 읽는 코드는 이 명령에서만 쓴다. 다른 명령이 뜨는 시간을 늘리지 않게 여기서 부른다
  const { loadPlanFile, planLimitsFromEnv } = await import('@jangseung/agent');
  const loaded = loadPlanFile(root, inside(root, target), { limits: planLimitsFromEnv(options.env), services: project.managed.map(([name]) => name) });
  if (!loaded.ok) {
    if (options.json) options.out(JSON.stringify({ ok: false, problems: loaded.problems }));
    else {
      options.err(`${file}: 문제 ${loaded.problems.length}개`);
      for (const problem of loaded.problems) options.err(`- ${clean(problem)}`);
    }
    return EXIT.failed;
  }
  const { plan } = loaded;
  if (options.json) {
    options.out(JSON.stringify({ ok: true, id: plan.id, sha256: loaded.sha256, contracts: loaded.contracts, tasks: plan.tasks }));
    return EXIT.ok;
  }
  options.out(`${file}: 문제 없음. 명세 ${plan.id}, 작업 ${plan.tasks.length}개`);
  if (plan.contracts.length > 0) options.out(`  강제함  어느 작업도 고치지 못하는 계약 파일: ${plan.contracts.join(', ')}`);
  for (const task of plan.tasks) {
    options.out(`  ${task.id}  ${clean(task.title)}`);
    for (const line of termLines({ ...task, dependsOn: task.blockedBy, paths: task.allowedPaths, request: task.body })) options.out(line);
  }
  options.out('이 컴퓨터의 스튜디오가 그 AI를 띄울 수 있는지는 시작할 때 봅니다');
  return EXIT.ok;
}

// ─── run · resume ───

export interface FollowOptions {
  wait: boolean;
  tty: boolean;
}

export async function planRun(ctx: Ctx, file: string, options: FollowOptions & { cwd: string; project?: string }): Promise<number> {
  await assertExperimental(ctx);
  const target = path.resolve(options.cwd, file);
  const project = options.project === undefined ? projectHere(path.dirname(target), await ctx.client.projects()) : await findProject(ctx, options.project);
  if (!project) throw new CtlError(`${file}이(가) 든 프로젝트가 스튜디오에 등록돼 있지 않습니다. desk에서 Ctrl-b a로 등록하거나 --project를 주세요`, EXIT.notFound);
  // 폴더를 알려 주지 않는 프로젝트(예제)는 studio.yaml이 있는 자리를 프로젝트 폴더로 본다. 파일이 여기 없으면 적은 그대로 보낸다
  const root = existsSync(target) ? (project.folder ?? specRoot(target)) : undefined;
  const relative = root === undefined ? file : inside(realpathSync(root), realpathSync(target));
  await assertDocker(ctx);
  return started(ctx, await ctx.client.createFilePlan(project.id, relative, true), '시작했습니다', options);
}

export async function planResume(ctx: Ctx, ref: string, options: FollowOptions): Promise<number> {
  await assertExperimental(ctx);
  const { id } = await findPlan(ctx, ref);
  await assertDocker(ctx);
  return started(ctx, await ctx.client.resumePlan(id), '이어서 돌립니다', options);
}

/** 작업 나누기는 실험 기능이다. desk와 같은 안내를 낸다. 그 값을 모르는 옛 스튜디오는 막지 않는다 */
async function assertExperimental(ctx: Ctx): Promise<void> {
  if ((await ctx.client.serverExperimental()) === false) throw new CtlError('작업 명세 파일은 실험 기능입니다(JANGSEUNG_EXPERIMENTAL=1로 띄우세요)', EXIT.failed);
}

/** Docker가 꺼져 있으면 레인이 모두 바로 실패한다. 실패한 계획을 남기지 않고 시작하기 전에 알린다 */
async function assertDocker(ctx: Ctx): Promise<void> {
  if (ctx.dockerReady && !(await ctx.dockerReady())) throw new CtlError('Docker가 꺼져 있어 시작하지 않았습니다. colima start(또는 Docker Desktop)로 켠 뒤 다시 실행하세요', EXIT.failed);
}

/** 사람을 기다리는 레인: 무엇을 기다리는지와 답하는 명령 */
function humanLines(lane: DeskPlanLane, note: string): string[] {
  const answer = answerOf(lane);
  return [`    사람을 기다립니다: ${clean(note)}`, ...(answer ? [`    보기: ${answer.read} · 답하기: ${answer.keys} (예: Down Enter). desk에서는 그 칸을 엽니다`] : [])];
}

function answerOf(lane: DeskPlanLane): { read: string; keys: string } | undefined {
  return lane.sessionId ? { read: `jangseung read ${lane.sessionId}`, keys: `jangseung keys ${lane.sessionId} <키>` } : undefined;
}

async function started(ctx: Ctx, plan: DeskPlan, how: string, options: FollowOptions): Promise<number> {
  if (!options.wait) {
    if (ctx.json) ctx.out(JSON.stringify({ ok: true, id: plan.id }));
    else {
      ctx.out(plan.id);
      ctx.err(`${how}. 상태: jangseung plan status ${plan.id}`);
    }
    return EXIT.ok;
  }
  const say = ctx.json ? ctx.err : ctx.out;
  say(`계획 ${plan.id} ${how}: ${clean(plan.request)}`);
  const last = await follow(ctx, plan, say, options.tty ? '\x07' : '');
  if (!last) {
    ctx.err(`지켜보기를 그만두었습니다. 계획은 계속 돕니다: jangseung plan status ${plan.id}`);
    return EXIT.failed;
  }
  if (ctx.json) ctx.out(JSON.stringify(last));
  return last.status === 'done' ? EXIT.ok : EXIT.failed;
}

const ENDED = ['done', 'failed', 'interrupted', 'rejected'];
/** 스튜디오를 읽지 못해도 이만큼은 다시 해 본다 */
const MAX_MISSES = 5;

/** 계획이 끝날 때까지 바뀐 것만 한 줄씩 낸다. 사람이 그만두면 undefined */
async function follow(ctx: Ctx, first: DeskPlan, say: (line: string) => void, bell: string): Promise<DeskPlan | undefined> {
  const shown = new Map<string, string>();
  const changed = (key: string, value: string): boolean => {
    if (shown.get(key) === value) return false;
    shown.set(key, value);
    return true;
  };
  let plan = first;
  let misses = 0;
  for (;;) {
    for (const task of plan.lanes.flatMap((lane) => lane.tasks)) {
      const attempts = task.attempts ?? 0;
      if (!changed(task.id, `${task.status} ${attempts}`) || (task.status === 'queued' && attempts === 0)) continue;
      say(taskLine(task, true));
      if (attempts > 0 && changed(`${task.id} 까닭`, `${attempts}`) && task.feedback && task.status !== 'done') say(`    ${clean(task.feedback)}`);
      if (task.status === 'waiting_approval') say(`${bell}    사람이 허락해야 시작합니다: jangseung plan approve ${plan.id} ${task.id}`);
      else if (task.needsHuman) say(`${bell}    사람이 봐야 합니다: ${clean(task.summary) || '스스로 더 나아갈 수 없습니다'}`);
    }
    for (const lane of plan.lanes) {
      const waiting = laneWaiting(plan, lane);
      const human = waiting?.human ? waiting.note : '';
      if (changed(`${lane.id} 사람`, human) && human) for (const [index, line] of humanLines(lane, human).entries()) say(`${index === 0 ? bell : ''}${line}`);
    }
    if (plan.integration && changed('통합', plan.integration.status)) say(`통합  ${stepStatus(plan.integration.status).label}`);
    if (ENDED.includes(plan.status)) {
      say(`${bell}계획 ${plan.id} ${planStatus(plan.status).label}${plan.error ? `: ${clean(plan.error)}` : ''}`);
      if (plan.status === 'done' && plan.integration?.checkpoint) say(`체크포인트 ${plan.integration.checkpoint.shortSha}, 파일 ${plan.integration.files.length}개, 통합 세션 ${plan.integration.sessionId ?? '-'}`);
      if (plan.status === 'failed' || plan.status === 'interrupted') say(`확인되지 않은 작업부터 이어서: jangseung plan resume ${plan.id}`);
      return plan;
    }
    await sleep(ctx.timing.planPollMs);
    if (ctx.signal?.aborted) return undefined;
    try {
      plan = await ctx.client.plan(plan.id);
      misses = 0;
    } catch (error) {
      // 스튜디오가 답한 거절(지워진 계획, 인증)은 기다려도 바뀌지 않는다
      if (error instanceof StudioRequestError || ++misses >= MAX_MISSES) throw error;
    }
  }
}

// ─── status · approve ───

/** --json에도 답하는 명령을 싣는다: 사람을 기다리는 레인에만 answer가 있다 */
function withAnswers(plan: DeskPlan): unknown {
  return { ...plan, lanes: plan.lanes.map((lane) => (laneWaiting(plan, lane)?.human ? { ...lane, answer: answerOf(lane) } : lane)) };
}

export async function planStatusCommand(ctx: Ctx, ref?: string): Promise<number> {
  if (ref === undefined) {
    const plans = await ctx.client.plans();
    if (ctx.json) ctx.out(JSON.stringify(plans.map(withAnswers)));
    else if (plans.length === 0) ctx.err('계획이 없습니다');
    else for (const plan of plans) ctx.out([plan.id, planStatus(plan.status).label, plan.projectId, plan.planFile?.path ?? '-', clean(plan.request), ...(plan.lanes.some((lane) => laneWaiting(plan, lane)?.human) ? ['사람을 기다림'] : [])].join('\t'));
    return EXIT.ok;
  }
  const plan = await findPlan(ctx, ref);
  if (ctx.json) {
    ctx.out(JSON.stringify(withAnswers(plan)));
    return EXIT.ok;
  }
  ctx.out(`계획 ${plan.id} · ${planStatus(plan.status).label} · ${plan.projectId} · ${clean(plan.request)}`);
  if (plan.planFile) {
    ctx.out(`명세 ${plan.planFile.path} (시작할 때의 내용, sha256 ${plan.planFile.sha256.slice(0, 12)})`);
    if (plan.planFile.contracts.length > 0) ctx.out(`  강제함  어느 작업도 고치지 못하는 계약 파일: ${plan.planFile.contracts.map((contract) => contract.path).join(', ')}`);
  }
  if (plan.error) ctx.out(`까닭: ${clean(plan.error)}`);
  for (const lane of plan.lanes) {
    const waiting = laneWaiting(plan, lane);
    // 레인은 작업을 차례로 돈다. 기다리는 것은 아직 끝나지 않은 첫 작업이다
    const current = lane.tasks.find((task) => task.status !== 'done');
    for (const task of lane.tasks) {
      ctx.out(`${taskLine(task, plan.source === 'file')}${lane.sessionId ? `  (세션 ${lane.sessionId})` : ''}`);
      if (waiting && task === current) for (const line of waiting.human ? humanLines(lane, waiting.note) : [`    기다림       ${clean(waiting.note)}`]) ctx.out(line);
      if (task.status === 'waiting_approval') ctx.out(`    허락: jangseung plan approve ${plan.id} ${task.id}`);
      if (task.summary && (task.status === 'failed' || task.status === 'skipped')) ctx.out(`    까닭         ${clean(task.summary)}`);
      if (task.feedback && task.status !== 'done') ctx.out(`    확인 못 함   ${clean(task.feedback)}`);
      if (plan.source === 'file') for (const line of termLines(task)) ctx.out(line);
    }
  }
  if (plan.integration) ctx.out(`통합  ${stepStatus(plan.integration.status).label}${plan.integration.checkpoint ? `  체크포인트 ${plan.integration.checkpoint.shortSha}` : ''}${plan.integration.error ? `  ${clean(plan.integration.error)}` : ''}`);
  return EXIT.ok;
}

export async function planAnswer(ctx: Ctx, ref: string, task: string | undefined, answer: { approve: boolean; reason?: string }): Promise<number> {
  const { id } = await findPlan(ctx, ref);
  if (task !== undefined) await ctx.client.answerPlanTask(id, task, answer.approve, answer.reason);
  else if (answer.approve) await ctx.client.approvePlan(id, false);
  else await ctx.client.rejectPlan(id);
  const what = task === undefined ? `계획 ${id}` : `작업 ${task}`;
  if (ctx.json) ctx.out(JSON.stringify({ ok: true, id, ...(task === undefined ? {} : { task }), approved: answer.approve }));
  else ctx.out(answer.approve ? `${what}을(를) 시작하게 했습니다` : `${what}을(를) 거절했습니다`);
  return EXIT.ok;
}

function taskLine(task: DeskPlanTask, fromFile: boolean): string {
  const attempts = task.attempts ? `  확인 실패 ${task.attempts}${task.maxAttempts ? `/${task.maxAttempts}` : ''}번` : '';
  return `${task.id}  ${planTaskStatus(task, fromFile).label}${task.needsHuman ? ' (사람이 봐야 함)' : ''}${attempts}  ${clean(task.title)}`;
}

/** 계획 id 전체나 겹치지 않는 앞부분 */
async function findPlan(ctx: Ctx, ref: string): Promise<DeskPlan> {
  const plans = await ctx.client.plans();
  const found = plans.filter((plan) => plan.id === ref);
  const matches = found.length > 0 ? found : plans.filter((plan) => ref !== '' && plan.id.startsWith(ref));
  if (matches.length === 1) return matches[0]!;
  throw new CtlError(matches.length === 0 ? `계획 ${ref}을(를) 찾을 수 없습니다` : `계획 id 접두사 ${ref}가 ${matches.length}개에 맞습니다. 더 길게 쓰세요`, EXIT.notFound);
}
