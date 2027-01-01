import { createHash } from 'node:crypto';
import path from 'node:path';
import { encodeLoneSurrogates, native } from '@jangseung/sandbox';
import { LineCounter, parseDocument } from 'yaml';
import { z } from 'zod';
import { decodeLoneSurrogates } from './lone-surrogates';
import { DEFAULT_PLAN_LIMITS, isInScope, MAX_PLAN_TASKS_CAP, type PlanBackend, type PlanLimits } from './task-plan';
import { readProjectFileBytesSync, readProjectFileSync } from './workspace';

/**
 * 작업 명세 파일(이슈 #2047). 사람이 저장소에 두는 YAML 파일 하나에 작업들과 기다림, 고쳐도 되는 경로, 나와야 하는 파일, 완료 명령을 적고 그대로 돌린다.
 *
 * 키는 둘로 갈린다. 실행기가 **강제하는** 것(기다림·경로·계약 파일·나와야 하는 파일·완료 명령·시도 상한·시작 전 승인)과
 * 모델에게 **전하기만 하는** 것(`title`·`body`·`tell`)이다. 강제하지 못하는 것은 `tell` 아래에 모아, 적은 사람이 지켜진다고 읽지 않게 한다.
 * 형식(모르는 키, 글 길이)은 zod가, 작업들 사이의 판정(순환, 겹치는 경로 등)은 Rust(`task_plan.rs`의 `plan_problems`)가 한다. 문제는 모두 모아 돌려준다.
 */
export const PLAN_FILE_VERSION = 1;
/** 명세 파일 하나의 크기 상한 */
export const MAX_PLAN_FILE_BYTES = 64 * 1024;
/** 계약 파일 하나의 크기 상한. 턴이 끝날 때마다 checksum을 다시 재므로 상한을 둔다 */
export const MAX_CONTRACT_BYTES = 4 * 1024 * 1024;
export const DEFAULT_MAX_ATTEMPTS = 3;
export const MAX_ATTEMPTS_CAP = 10;

const BACKSLASH_SEP = path.sep === '\\';
const ID = /^[a-z][a-z0-9-]{0,39}$/;
const ID_MESSAGE = '소문자로 시작하고 소문자·숫자·하이픈만 쓰는 40자까지의 이름이어야 합니다';

const text = (max: number) =>
  z
    .string()
    .max(max, `${max}자까지입니다`)
    .refine((value) => value.trim() !== '', '비어 있습니다');

/** 프로젝트 안의 상대 경로. 와일드카드를 받지 않는다: 글자 그대로 견주므로 받으면 아무것도 허락하지 않거나 겹침 검사를 피해 간다 */
const relativePath = z
  .string()
  .transform((value) => value.trim().replaceAll('\\', '/').replace(/^(\.\/)+/, ''))
  .refine((value) => value !== '' && value !== '.', '프로젝트 전체는 적을 수 없습니다. 폴더나 파일 경로를 적으세요')
  .refine((value) => !/^([a-zA-Z]:)?\//.test(value) && !value.split('/').includes('..'), '프로젝트 안의 상대 경로여야 합니다')
  .refine((value) => !/[*?]/.test(value) && !value.startsWith('!'), '와일드카드는 쓰지 못합니다. 폴더 경로를 적으면 그 아래가 모두 들어갑니다');
const scopePath = relativePath.transform((value) => value.replace(/\/+$/, ''));
const filePath = relativePath.refine((value) => !value.endsWith('/'), '폴더가 아니라 파일 경로여야 합니다');

const TaskSchema = z.strictObject({
  id: z.string().regex(ID, ID_MESSAGE),
  title: text(80),
  body: text(4_000),
  blocked_by: z.array(z.string()).default([]),
  allowed_paths: z.array(scopePath).min(1, '하나는 적어야 합니다').max(8, '8개까지입니다'),
  expected_files: z.array(filePath).max(16, '16개까지입니다').default([]),
  done_command: text(500).refine((value) => !/[\r\n]/.test(value), '한 줄이어야 합니다').optional(),
  done_service: text(120).optional(),
  max_attempts: z.number().int('정수여야 합니다').min(1, '1 이상이어야 합니다').max(MAX_ATTEMPTS_CAP, `${MAX_ATTEMPTS_CAP}까지입니다`).default(DEFAULT_MAX_ATTEMPTS),
  needs_approval: z.boolean().default(false),
  backend: z.enum(['claude-code', 'codex', 'commandcode', 'opencode', 'gemini']).optional(),
  model: text(120).optional(),
  tell: z
    .strictObject({
      context: z.array(filePath).max(16, '16개까지입니다').default([]),
      steps: z.array(text(300)).max(20, '20개까지입니다').default([]),
      avoid: z.array(text(300)).max(20, '20개까지입니다').default([]),
    })
    .default({ context: [], steps: [], avoid: [] }),
});

const FileSchema = z.strictObject({
  version: z.literal(PLAN_FILE_VERSION, `${PLAN_FILE_VERSION}이어야 합니다`),
  id: z.string().regex(ID, ID_MESSAGE),
  contracts: z.array(z.strictObject({ path: filePath })).max(16, '16개까지입니다').default([]),
  tasks: z.array(TaskSchema).min(1, '작업이 하나는 있어야 합니다').max(MAX_PLAN_TASKS_CAP, `${MAX_PLAN_TASKS_CAP}개까지입니다`),
});

/** 모델에게 글로 전하기만 하는 것. 실행기가 지키게 하지 못한다 */
export interface PlanFileTell {
  /** 먼저 읽을 파일 */
  context: string[];
  /** 어떤 차례로 할지 */
  steps: string[];
  /** 하지 않기를 바라는 것 */
  avoid: string[];
}

export interface PlanFileTask {
  id: string;
  title: string;
  body: string;
  blockedBy: string[];
  allowedPaths: string[];
  expectedFiles: string[];
  doneCommand?: string;
  doneService?: string;
  maxAttempts: number;
  needsApproval: boolean;
  backend?: PlanBackend;
  model?: string;
  tell: PlanFileTell;
}

export interface PlanFile {
  id: string;
  /** 아무 작업도 고치지 못하는 파일 */
  contracts: string[];
  tasks: PlanFileTask[];
}

export type PlanFileResult = { ok: true; plan: PlanFile } | { ok: false; problems: string[] };

/**
 * 명세 파일의 글을 읽고 검사한다. 문제가 있으면 찾은 것을 모두 줄 번호와 함께 돌려준다(첫 문제에서 멈추지 않는다).
 * YAML로 읽지 못하면 나머지를 볼 수 없어 그것만 돌려준다. `self`는 명세 파일의 프로젝트 안 경로다: 어느 작업도 자기 명세를 고치지 못하게 한다
 */
export function parsePlanFile(source: string, options: { limits?: PlanLimits; self?: string } = {}): PlanFileResult {
  return readPlan(source, options);
}

/** 글만 보고 알 수 없는 것까지 볼 때의 프로젝트: 가리키는 파일이 있는 폴더와 서비스 이름. 계약 파일의 checksum을 여기에 모은다 */
interface PlanProject {
  root: string;
  services: readonly string[];
  contracts: PlanContract[];
}

function readPlan(source: string, options: { limits?: PlanLimits; self?: string; project?: PlanProject }): PlanFileResult {
  const limits = options.limits ?? DEFAULT_PLAN_LIMITS;
  const lines = new LineCounter();
  const document = parseDocument(source, { lineCounter: lines, prettyErrors: false });
  if (document.errors.length > 0) {
    return { ok: false, problems: document.errors.map((error) => `${lines.linePos(error.pos[0]).line}줄: YAML로 읽지 못했습니다: ${error.message}`) };
  }
  let raw: unknown;
  try {
    raw = document.toJS();
  } catch (error) {
    return { ok: false, problems: [`YAML로 읽지 못했습니다: ${error instanceof Error ? error.message : String(error)}`] };
  }
  if (raw === null || raw === undefined) return { ok: false, problems: ['파일이 비어 있습니다'] };

  const found: Array<{ line: number; text: string }> = [];
  /** 그 자리(없으면 가장 가까운 위쪽)의 줄 번호를 붙인다 */
  const report = (at: ReadonlyArray<string | number>, message: string): void => {
    let line = 1;
    for (let depth = at.length; depth >= 0; depth--) {
      const node = depth === 0 ? document.contents : (document.getIn(at.slice(0, depth), true) as { range?: [number, number, number] | null } | undefined);
      if (node?.range) {
        line = lines.linePos(node.range[0]).line;
        break;
      }
    }
    found.push({ line, text: `${describeAt(raw, at)}${message}` });
  };

  const parsed = FileSchema.safeParse(raw);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const at = issue.path.map((key) => (typeof key === 'symbol' ? String(key) : key));
      if (issue.code === 'unrecognized_keys') for (const key of issue.keys) report([...at, key], '모르는 키입니다');
      else report(at, issueMessage(issue, valueAt(raw, at)));
    }
  }
  // 형식이 틀린 곳이 있어도 읽을 수 있는 것에서 찾은 문제는 함께 보인다
  const tasks = looseTasks(raw);
  const contracts = looseContracts(raw);
  for (const problem of planProblems(tasks, [...contracts.map((contract) => contract.path), ...(options.self === undefined ? [] : [options.self])], limits)) {
    report(problem.task === null ? ['tasks'] : ['tasks', tasks[problem.task]!.at], problem.message);
  }
  for (const { at, task } of wellFormedTasks(raw)) {
    if (task.expected_files.length === 0 && task.done_command === undefined) {
      report(['tasks', at], 'expected_files와 done_command 중 하나는 있어야 합니다. 없으면 끝났는지 확인할 것이 없습니다');
    }
    if (task.done_service !== undefined && task.done_command === undefined) report(['tasks', at, 'done_service'], 'done_command가 없어 쓰이지 않습니다');
    for (const [index, file] of task.expected_files.entries()) {
      if (!isInScope(file, task.allowed_paths)) report(['tasks', at, 'expected_files', index], `'${file}'은 이 작업의 allowed_paths 밖이라 나올 수 없습니다`);
    }
    if (!options.project) continue;
    const { root, services } = options.project;
    for (const [index, file] of task.tell.context.entries()) {
      if (readProjectFileBytesSync(root, file, Number.POSITIVE_INFINITY).kind !== 'bytes') report(['tasks', at, 'tell', 'context', index], `'${file}'이 없습니다`);
    }
    if (task.done_command === undefined) continue;
    const service = task.done_service ?? services[0];
    if (service === undefined) report(['tasks', at, 'done_command'], '돌릴 서비스가 없습니다(studio.yaml에 관리형 서비스가 없습니다)');
    else if (!services.includes(service)) report(['tasks', at, 'done_service'], `'${service}'가 studio.yaml에 없습니다(있는 것: ${services.join(', ') || '없음'})`);
  }
  for (const contract of options.project ? contracts : []) {
    const sha256 = projectFileSha256(options.project!.root, contract.path);
    if (sha256 === undefined) report(['contracts', contract.at, 'path'], `'${contract.path}'을 읽지 못했습니다(없거나, 일반 파일이 아니거나, 너무 큽니다)`);
    else if (!options.project!.contracts.some((known) => known.path === contract.path)) options.project!.contracts.push({ path: contract.path, sha256 });
  }
  if (found.length > 0 || !parsed.success) {
    found.sort((a, b) => a.line - b.line);
    return { ok: false, problems: found.map((problem) => `${problem.line}줄: ${problem.text}`) };
  }
  return {
    ok: true,
    plan: {
      id: parsed.data.id,
      contracts: [...new Set(parsed.data.contracts.map((contract) => contract.path))],
      tasks: parsed.data.tasks.map((task) => ({
        id: task.id,
        title: task.title,
        body: task.body,
        blockedBy: [...new Set(task.blocked_by)],
        allowedPaths: [...new Set(task.allowed_paths)],
        expectedFiles: [...new Set(task.expected_files)],
        ...(task.done_command === undefined ? {} : { doneCommand: task.done_command }),
        ...(task.done_service === undefined ? {} : { doneService: task.done_service }),
        maxAttempts: task.max_attempts,
        needsApproval: task.needs_approval,
        ...(task.backend === undefined ? {} : { backend: task.backend }),
        ...(task.model === undefined ? {} : { model: task.model }),
        tell: task.tell,
      })),
    },
  };
}

/** 계약 파일과 그 내용의 checksum. 시작할 때 붙잡아 두고 작업이 끝날 때마다 견준다 */
export interface PlanContract {
  path: string;
  sha256: string;
}

export type PlanFileLoad = { ok: true; plan: PlanFile; sha256: string; contracts: PlanContract[] } | { ok: false; problems: string[] };

/**
 * 프로젝트 폴더의 명세 파일을 한 번 읽어 검사하고, 글이 가리키는 파일(계약, 먼저 읽을 파일)과 서비스까지 확인한다.
 * 돌려준 값이 시작할 때의 내용이다. 부르는 쪽은 파일을 다시 읽지 않는다.
 * 링크를 따라가지 않고 프로젝트 밖은 읽지 않는다(`readProjectFileSync`)
 */
export function loadPlanFile(root: string, file: string, options: { limits?: PlanLimits; services: readonly string[] }): PlanFileLoad {
  const read = readProjectFileSync(root, file, MAX_PLAN_FILE_BYTES);
  if (read.kind === 'missing') return { ok: false, problems: [`명세 파일이 없습니다: ${file}`] };
  if (read.kind === 'irregular') return { ok: false, problems: [`명세 파일을 읽지 못했습니다: ${file} (${read.reason})`] };
  const contracts: PlanContract[] = [];
  const parsed = readPlan(read.content, { ...(options.limits ? { limits: options.limits } : {}), self: file, project: { root, services: options.services, contracts } });
  return parsed.ok ? { ok: true, plan: parsed.plan, sha256: contentSha256(read.content), contracts } : parsed;
}

/** 프로젝트 안 파일의 sha256. 읽을 수 없거나(없음, 링크, 상한 초과) 읽는 사이 바뀌었으면 undefined */
export function projectFileSha256(root: string, file: string): string | undefined {
  const read = readProjectFileBytesSync(root, file, MAX_CONTRACT_BYTES);
  return read.kind === 'bytes' && read.complete ? contentSha256(read.content) : undefined;
}

export function contentSha256(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

interface LooseTask {
  at: number;
  id: string;
  blockedBy: string[];
  paths: string[];
  backend?: string;
  model?: string;
}

/** 형식이 모두 맞지 않아도 작업 사이 판정에 쓸 수 있는 것만 꺼낸다. id가 글이 아닌 작업은 뺀다 */
function looseTasks(raw: unknown): LooseTask[] {
  const tasks = (raw as { tasks?: unknown }).tasks;
  if (!Array.isArray(tasks)) return [];
  return tasks.flatMap((task: unknown, at) => {
    if (typeof task !== 'object' || task === null) return [];
    const { id, blocked_by, allowed_paths, backend, model } = task as Record<string, unknown>;
    if (typeof id !== 'string') return [];
    return [
      {
        at,
        id,
        blockedBy: strings(blocked_by),
        paths: strings(allowed_paths).flatMap((value) => {
          const parsed = scopePath.safeParse(value);
          return parsed.success ? [parsed.data] : [];
        }),
        ...(typeof backend === 'string' ? { backend } : {}),
        ...(typeof model === 'string' ? { model } : {}),
      },
    ];
  });
}

/** 형식이 맞는 작업들. 모르는 키는 이미 알렸으므로 그것 때문에 나머지 검사를 건너뛰지 않는다 */
function wellFormedTasks(raw: unknown): Array<{ at: number; task: z.infer<typeof TaskSchema> }> {
  const tasks = (raw as { tasks?: unknown }).tasks;
  return (Array.isArray(tasks) ? tasks : []).flatMap((value: unknown, at) => {
    const parsed = TaskSchema.strip().safeParse(value);
    return parsed.success ? [{ at, task: parsed.data }] : [];
  });
}

function looseContracts(raw: unknown): Array<{ at: number; path: string }> {
  const contracts = (raw as { contracts?: unknown }).contracts;
  if (!Array.isArray(contracts)) return [];
  return contracts.flatMap((contract: unknown, at) => {
    const parsed = filePath.safeParse((contract as { path?: unknown } | null)?.path);
    return parsed.success ? [{ at, path: parsed.data }] : [];
  });
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function planProblems(tasks: readonly LooseTask[], reserved: readonly string[], limits: PlanLimits): Array<{ task: number | null; message: string }> {
  const found = JSON.parse(
    native.taskPlanProblems(
      JSON.stringify(
        tasks.map((task) => ({
          id: encodeLoneSurrogates(task.id),
          dependsOn: [...new Set(task.blockedBy)].map(encodeLoneSurrogates),
          backend: task.backend === undefined ? undefined : encodeLoneSurrogates(task.backend),
          model: task.model === undefined ? undefined : encodeLoneSurrogates(task.model),
          paths: [...new Set(task.paths)].map(encodeLoneSurrogates),
        })),
      ),
      [...new Set(reserved)].map(encodeLoneSurrogates),
      limits.maxTasks,
      limits.maxLanes,
      BACKSLASH_SEP,
    ),
  ) as Array<{ task: number | null; message: string }>;
  return found.map((problem) => ({ task: problem.task, message: decodeLoneSurrogates(problem.message) }));
}

function valueAt(raw: unknown, at: ReadonlyArray<string | number>): unknown {
  return at.reduce<unknown>((value, key) => (typeof value === 'object' && value !== null ? (value as Record<string | number, unknown>)[key] : undefined), raw);
}

/** `tasks[1]`만으로는 어느 작업인지 세어 봐야 안다. id가 있으면 함께 적는다 */
function describeAt(raw: unknown, at: ReadonlyArray<string | number>): string {
  if (at.length === 0) return '';
  let shown = '';
  for (const [depth, key] of at.entries()) {
    if (typeof key === 'string') {
      shown += `${shown ? '.' : ''}${key}`;
      continue;
    }
    const id = depth === 1 && at[0] === 'tasks' ? valueAt(raw, ['tasks', key, 'id']) : undefined;
    shown = typeof id === 'string' ? `tasks ${id}` : `${shown}[${key}]`;
  }
  return `${shown}: `;
}

const TYPE_NAMES: Record<string, string> = { string: '글', number: '숫자', int: '정수', boolean: 'true나 false', array: '목록', object: '키와 값' };

function issueMessage(issue: z.core.$ZodIssue, value: unknown): string {
  if (issue.code === 'invalid_type') {
    if (value === undefined) return '꼭 있어야 합니다';
    return `${TYPE_NAMES[issue.expected] ?? issue.expected}이어야 합니다`;
  }
  if (issue.code === 'invalid_value' && issue.values.length > 1) return `쓸 수 있는 값: ${issue.values.join(', ')}`;
  return issue.message;
}
