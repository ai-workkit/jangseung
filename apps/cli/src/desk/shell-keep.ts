/**
 * desk를 나가도 셸 칸이 계속 돌게, 셸의 가상 터미널은 desk와 떼어 띄운 프로세스(shell-keeper.ts)가 든다. 이 파일은 둘 사이의 통로와 desk 쪽 손님이다.
 *
 * 통로는 유닉스 도메인 소켓 하나(`shells.sock`)다. `jangseung exec`의 소켓과 같은 폴더(desk-exec)에 둔다: 샌드박스 안의 에이전트가
 * 그 폴더의 소켓에 붙지 못하게 이미 막혀 있다(`DESK_EXEC_DENY_RELATIVE_DIRS`). 이 소켓에 붙으면 셸에 글을 넣을 수 있으므로 자리를 옮기면 안 된다.
 * 폴더 0700·소켓 0600이고, 붙기 전에 둘의 종류·소유자·권한을 본다.
 *
 * 한 줄에 JSON 하나다. 붙으면 든 쪽이 먼저 hello를 보낸다. hello의 모양과 stop은 판(SHELL_PROTOCOL)이 바뀌어도 그대로 둔다:
 * 말이 통하지 않는 판끼리도 셸이 몇 개 도는지 알고 끝낼 수 있어야 한다
 */
import { spawn } from 'node:child_process';
import { lstatSync, mkdirSync, rmdirSync, unlinkSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ShellPty } from './desk';
import { ensureExecDir } from './exec-socket';
import type { ClaudeAsk } from './osc133';

export const SHELL_PROTOCOL = 1;
const SOCKET = 'shells.sock';
const LOCK = 'shells.lock';
/** 한 줄의 상한(글자). 화면 한 벌(지난 줄 포함)이나 큰 붙여넣기 하나가 들어간다 */
const MAX_LINE = 64 * 1024 * 1024;
const HELLO_MS = 5_000;
/** 띄운 프로세스가 소켓을 열 때까지 기다리는 시간. 바쁜 컴퓨터에서는 몇 초가 걸린다 */
const START_MS = 15_000;
/** 소켓을 치우거나 여는 동안만 쥐는 잠금이다. 이보다 오래됐으면 쥔 쪽이 죽은 것이다 */
const LOCK_STALE_MS = 10_000;

export interface Size {
  cols: number;
  rows: number;
}

/** 셸이 놓인 자리. desk가 알려 주고 든 쪽이 메모리에만 둔다 */
export interface ShellPlace {
  /** 칸 id(shell:1 …) */
  pane: string;
  tab: string;
  slot: number;
}

export interface ShellRecord extends Partial<ShellPlace> {
  key: string;
  dir: string;
  /** 셸 통합 표지에 실린 표식. 통합이 없는 셸이면 없다 */
  nonce?: string;
}

/** 지난 줄까지 담은 화면 한 벌. data는 터미널 초기화로 시작한다 */
export interface ShellScreen extends Size {
  data: string;
}

export type ToKeeper =
  | { t: 'list'; id: number }
  | ({ t: 'open'; id: number; dir: string; env: Record<string, string> } & Size)
  | ({ t: 'attach'; key: string } & Size)
  /** script: 사람이 친 것이 아니라 jangseung exec가 넣은 줄이다 */
  | { t: 'input'; key: string; data: string; script?: true }
  /** claude 물음의 답(ADR-379). 답 파일은 셸을 든 쪽이 쓴다 */
  | { t: 'answer'; key: string; q: string; kind: 'plain' | 'refuse'; text: string }
  | ({ t: 'resize'; key: string } & Size)
  | { t: 'flow'; key: string; paused: boolean }
  | { t: 'kill'; key: string }
  | { t: 'place'; at: Array<ShellPlace & { key: string }> }
  | { t: 'stop' };

export interface Reply {
  t: 'reply';
  id: number;
  error?: string;
  /** limit: 셸 수 상한 */
  code?: 'limit';
  shells?: ShellRecord[];
  key?: string;
  nonce?: string;
}

export type FromKeeper =
  | { t: 'hello'; v: number; version: string; shells: number }
  | Reply
  | { t: 'data'; key: string; data: string }
  | ({ t: 'screen'; key: string } & ShellScreen)
  /** other: 다른 desk가 마지막에 입력해 그 desk의 크기를 따른다 */
  | ({ t: 'size'; key: string; other: boolean } & Size)
  /** 셸에서 claude를 쳤다. 마지막에 입력한 desk 하나에만 보낸다: 둘이 받으면 세션도 둘이 된다 */
  | ({ t: 'claude'; key: string; scripted: boolean } & ClaudeAsk)
  | { t: 'exit'; key: string; code: number };

/** 소켓에서 한 줄씩 읽는다. 상한을 넘거나 JSON이 아니면 연결을 끊는다 */
export function readLines(socket: net.Socket, onMessage: (message: unknown) => void): void {
  let parts: string[] = [];
  let size = 0;
  socket.setEncoding('utf8');
  socket.on('data', (chunk: string) => {
    let rest = chunk;
    for (let end = rest.indexOf('\n'); end >= 0; end = rest.indexOf('\n')) {
      const line = parts.join('') + rest.slice(0, end);
      parts = [];
      size = 0;
      rest = rest.slice(end + 1);
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        socket.destroy();
        return;
      }
      onMessage(message);
    }
    size += rest.length;
    if (size > MAX_LINE) socket.destroy();
    else if (rest) parts.push(rest);
  });
}

export function shellSocket(dir: string): string {
  return path.join(dir, SOCKET);
}

const mine = (uid: number): boolean => typeof process.getuid !== 'function' || uid === process.getuid();

/** 소켓 자리에 무엇이 있는가. 내 소유의 좁은 폴더에 있는 내 소켓이 아니면 그 까닭을 낸다 */
export function inspectSocket(dir: string): 'none' | 'socket' | { unsafe: string } {
  try {
    const folder = lstatSync(dir);
    if (!folder.isDirectory() || !mine(folder.uid) || (folder.mode & 0o077) !== 0) return { unsafe: `${dir}가 본인만 쓰는 폴더가 아닙니다` };
    const entry = lstatSync(shellSocket(dir));
    if (!entry.isSocket() || !mine(entry.uid) || (entry.mode & 0o077) !== 0) return { unsafe: `${shellSocket(dir)}에 jangseung이 만들지 않은 것이 있습니다` };
    return 'socket';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'none' : { unsafe: messageOf(error) };
  }
}

/** 소켓을 치우고 여는 일을 한 번에 하나만 한다. 둘이 함께 하면 한쪽이 방금 연 소켓을 다른 쪽이 지운다 */
export async function withSocketLock<T>(dir: string, work: () => Promise<T>): Promise<T> {
  const lock = path.join(dir, LOCK);
  for (;;) {
    try {
      mkdirSync(lock, { mode: 0o700 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      try {
        if (Date.now() - lstatSync(lock).mtimeMs > LOCK_STALE_MS) rmdirSync(lock);
      } catch {
        // 그사이 놓았다
      }
      await sleep(20);
    }
  }
  try {
    return await work();
  } finally {
    try {
      rmdirSync(lock);
    } catch {
      // 너무 오래 쥐어 다른 쪽이 깼다
    }
  }
}

/** 아무도 열고 있지 않은 소켓 파일이면 지운다. 누가 열고 있으면 false */
export async function removeDeadSocket(dir: string): Promise<boolean> {
  const file = shellSocket(dir);
  const alive = await new Promise<boolean>((resolve) => {
    const probe = net.connect(file);
    probe.once('connect', () => (probe.destroy(), resolve(true)));
    probe.once('error', () => resolve(false));
  });
  if (alive) return false;
  try {
    unlinkSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return true;
}

// ─── desk 쪽 ───

/** 든 쪽과 이어진 연결 하나 */
class KeeperLink {
  readonly socket: net.Socket;
  readonly #waiting = new Map<number, (reply: Reply | undefined) => void>();
  readonly ptys = new Map<string, KeptPty>();
  #seq = 0;
  closed = false;

  constructor(socket: net.Socket) {
    this.socket = socket;
  }

  receive(message: FromKeeper): void {
    if (message.t === 'reply') {
      const done = this.#waiting.get(message.id);
      this.#waiting.delete(message.id);
      // 새 셸의 첫 출력은 이 답 바로 뒤에 온다. 받을 자리를 지금 만들어 둔다
      if (message.key !== undefined) this.pty(message.key);
      done?.(message);
      return;
    }
    if (message.t !== 'hello') this.ptys.get(message.key)?.receive(message);
  }

  pty(key: string): KeptPty {
    let pty = this.ptys.get(key);
    if (!pty) this.ptys.set(key, (pty = new KeptPty(this, key)));
    return pty;
  }

  /** 연결이 끊기면 남은 셸은 든 쪽과 함께 끝난 것이다 */
  lost(): void {
    if (this.closed) return;
    this.closed = true;
    for (const done of this.#waiting.values()) done(undefined);
    this.#waiting.clear();
    for (const pty of this.ptys.values()) pty.receive({ t: 'exit', key: pty.key, code: LOST });
  }

  send(message: ToKeeper): void {
    if (!this.closed) this.socket.write(`${JSON.stringify(message)}\n`);
  }

  /** 답을 기다린다. 연결이 끊기면 undefined */
  ask(build: (id: number) => ToKeeper): Promise<Reply | undefined> {
    if (this.closed) return Promise.resolve(undefined);
    const id = ++this.#seq;
    return new Promise((resolve) => {
      this.#waiting.set(id, resolve);
      this.send(build(id));
    });
  }

  /** 셸은 두고 연결만 끊는다 */
  detach(): void {
    this.ptys.clear();
    this.lost();
    this.socket.end();
  }
}

/** 셸이 아니라 셸을 든 프로세스가 끝났다는 종료 코드 */
export const LOST = -1;

/** 든 쪽의 셸 하나. node-pty와 같은 꼴이고, attach를 불러야 출력이 온다 */
export class KeptPty implements ShellPty {
  readonly key: string;
  readonly #link: KeeperLink;
  #onData: ((data: string) => void) | undefined;
  #onExit: ((event: { exitCode: number }) => void) | undefined;
  #onScreen: ((screen: ShellScreen) => void) | undefined;
  #onSize: ((size: Size & { other: boolean }) => void) | undefined;
  #onClaude: ((ask: ClaudeAsk & { scripted: boolean }) => void) | undefined;
  /** 듣는 자리가 붙기 전에 온 것 */
  #early: FromKeeper[] = [];

  constructor(link: KeeperLink, key: string) {
    this.#link = link;
    this.key = key;
  }

  receive(message: FromKeeper): void {
    if (!this.#onExit) {
      this.#early.push(message);
      return;
    }
    if (message.t === 'data') this.#onData?.(message.data);
    else if (message.t === 'screen') this.#onScreen?.(message);
    else if (message.t === 'size') this.#onSize?.(message);
    else if (message.t === 'claude') this.#onClaude?.(message);
    else if (message.t === 'exit') {
      this.#link.ptys.delete(this.key);
      this.#onExit({ exitCode: message.code });
    }
  }

  /** 이 크기로 붙는다. 지금 화면은 onScreen으로 온다 */
  attach(size: Size): void {
    this.#link.send({ t: 'attach', key: this.key, ...size });
  }

  write(data: string, script = false): void {
    this.#link.send({ t: 'input', key: this.key, data, ...(script ? { script } : {}) });
  }

  answer(q: string, kind: 'plain' | 'refuse', text: string): void {
    this.#link.send({ t: 'answer', key: this.key, q, kind, text });
  }

  resize(cols: number, rows: number): void {
    this.#link.send({ t: 'resize', key: this.key, cols, rows });
  }

  kill(): void {
    this.#link.send({ t: 'kill', key: this.key });
  }

  pause(): void {
    this.#link.send({ t: 'flow', key: this.key, paused: true });
  }

  resume(): void {
    this.#link.send({ t: 'flow', key: this.key, paused: false });
  }

  onData(listener: (data: string) => void): void {
    this.#onData = listener;
  }

  /** 화면 한 벌이 새로 왔다. 앞서 그린 것을 지우고 이것부터 이어 그린다 */
  onScreen(listener: (screen: ShellScreen) => void): void {
    this.#onScreen = listener;
  }

  onSize(listener: (size: Size & { other: boolean }) => void): void {
    this.#onSize = listener;
  }

  onClaude(listener: (ask: ClaudeAsk & { scripted: boolean }) => void): void {
    this.#onClaude = listener;
  }

  /** 마지막에 붙인다: 그때까지 온 것이 차례로 나온다 */
  onExit(listener: (event: { exitCode: number }) => void): void {
    this.#onExit = listener;
    for (const message of this.#early.splice(0)) this.receive(message);
  }
}

type Connected = { kind: 'ok'; link: KeeperLink; shells: number } | { kind: 'none' } | { kind: 'dead' } | { kind: 'unsafe'; why: string } | { kind: 'other'; version: string; shells: number; socket: net.Socket };

async function connect(dir: string): Promise<Connected> {
  const found = inspectSocket(dir);
  if (found === 'none') return { kind: 'none' };
  if (found !== 'socket') return { kind: 'unsafe', why: found.unsafe };
  const socket = net.connect(shellSocket(dir));
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      socket.destroy();
      resolve({ kind: 'unsafe', why: '셸을 든 프로세스가 답하지 않습니다' });
    }, HELLO_MS);
    let link: KeeperLink | undefined;
    socket.on('error', () => {});
    socket.on('close', () => {
      clearTimeout(timer);
      if (link) link.lost();
      else resolve({ kind: 'dead' });
    });
    readLines(socket, (message) => {
      const from = message as FromKeeper;
      if (link) return link.receive(from);
      if (from.t !== 'hello') return;
      clearTimeout(timer);
      if (from.v !== SHELL_PROTOCOL) return resolve({ kind: 'other', version: String(from.version), shells: Number(from.shells), socket });
      link = new KeeperLink(socket);
      resolve({ kind: 'ok', link, shells: from.shells });
    });
  });
}

export interface Launched {
  failed: () => boolean;
}

/** 셸을 들 프로세스를 desk와 떼어 띄운다: 새 프로세스 그룹이라 터미널 창이 닫혀도 신호를 받지 않는다 */
export function launchKeeper(dir: string, env: Record<string, string>): Launched {
  const root = path.resolve(import.meta.dirname, '../../../..');
  const loader = pathToFileURL(path.join(root, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href;
  const entry = path.join(import.meta.dirname, 'shell-keeper-main.ts');
  let failed = false;
  const child = spawn(process.execPath, ['--import', loader, entry, dir], { cwd: '/', detached: true, stdio: 'ignore', env: { ...env, TSX_TSCONFIG_PATH: path.join(root, 'apps', 'cli', 'tsconfig.json') } });
  child.once('error', () => (failed = true));
  child.once('exit', (code) => (failed = code !== 0));
  child.unref();
  return { failed: () => failed };
}

export interface KeptShell extends ShellRecord {
  pty: KeptPty;
}

/** 셸 수 상한에 걸렸다. desk가 대신 들지 않는다 */
export class ShellLimitError extends Error {}

/** desk가 쓰는 자리. 든 프로세스는 첫 셸을 열 때 띄운다 */
export class ShellKeep {
  readonly #dir: string;
  readonly #launch: typeof launchKeeper;
  #link: KeeperLink | undefined;
  #starting: Promise<KeeperLink> | undefined;
  #closed = false;
  /** 시작할 때 돌고 있던 셸 */
  shells: KeptShell[] = [];
  /** 시작할 때 사람에게 알릴 것 */
  notice: string | undefined;

  private constructor(dir: string, launch: typeof launchKeeper) {
    this.#dir = dir;
    this.#launch = launch;
  }

  static async start(dir: string, launch: typeof launchKeeper = launchKeeper): Promise<ShellKeep> {
    const keep = new ShellKeep(dir, launch);
    // 느슨한 폴더면 여기서 본인만 쓰게 좁힌다. 남의 것이거나 링크면 아래 connect가 까닭을 낸다
    ensureExecDir(dir);
    const found = await connect(dir);
    if (found.kind === 'ok') {
      keep.#link = found.link;
      const { link } = found;
      const records = (await link.ask((id) => ({ t: 'list', id })))?.shells ?? [];
      keep.shells = records.map((record) => ({ ...record, pty: link.pty(record.key) }));
    } else if (found.kind === 'dead') {
      // 셸이 모두 끝나면 소켓도 지운다. 남아 있으면 셸을 든 채 죽었다는 뜻이다(컴퓨터를 껐다 켠 것 포함)
      keep.notice = '지난번에 돌던 셸은 끝났습니다(컴퓨터를 다시 켰거나 셸을 들던 프로세스가 죽었습니다). 이제 여는 셸은 새 셸입니다';
      // 지우지 못해도 desk는 켠다. 셸을 열 때 까닭이 나온다
      await withSocketLock(dir, () => removeDeadSocket(dir)).catch(() => {});
    } else if (found.kind !== 'none') keep.notice = why(found);
    return keep;
  }

  /** 새 셸을 연다. 연 desk는 바로 붙은 것이다 */
  async open(options: { dir: string; env: Record<string, string> } & Size): Promise<KeptShell> {
    // 마지막 셸이 끝나 스스로 끝나는 중인 프로세스에 부탁했을 수 있다. 그때는 새로 띄운다
    for (let tries = 0; tries < 3; tries++) {
      const link = await this.#ready(options.env);
      const reply = await link.ask((id) => ({ t: 'open', id, ...options }));
      if (!reply) continue;
      if (reply.code === 'limit') throw new ShellLimitError(reply.error);
      if (reply.key === undefined) throw new Error(reply.error ?? '셸을 열지 못했습니다');
      return { key: reply.key, dir: options.dir, pty: link.pty(reply.key), ...(reply.nonce ? { nonce: reply.nonce } : {}) };
    }
    throw new Error('셸을 드는 프로세스가 바로 끝납니다');
  }

  #ready(env: Record<string, string>): Promise<KeeperLink> {
    if (this.#link && !this.#link.closed) return Promise.resolve(this.#link);
    // 셸 둘을 잇달아 열어도 하나만 띄우고 한 연결을 쓴다
    return (this.#starting ??= this.#start(env).finally(() => (this.#starting = undefined)));
  }

  async #start(env: Record<string, string>): Promise<KeeperLink> {
    const until = Date.now() + START_MS;
    let started: Launched | undefined;
    for (;;) {
      if (this.#closed) throw new Error('desk가 끝나는 중입니다');
      const found = await connect(this.#dir);
      if (found.kind === 'ok') {
        if (this.#closed) found.link.detach();
        return (this.#link = found.link);
      }
      if (found.kind === 'unsafe' || found.kind === 'other') throw new Error(why(found));
      started ??= this.#launch(this.#dir, env);
      if (started.failed() || Date.now() > until) throw new Error('셸을 드는 프로세스를 띄우지 못했습니다');
      await sleep(50);
    }
  }

  place(at: Array<ShellPlace & { key: string }>): void {
    this.#link?.send({ t: 'place', at });
  }

  /** 셸은 그대로 두고 떠난다 */
  close(): void {
    this.#closed = true;
    this.#link?.detach();
  }
}

function why(found: Extract<Connected, { kind: 'unsafe' | 'other' }>): string {
  if (found.kind === 'unsafe') return found.why;
  found.socket.destroy();
  return `다른 판(${found.version})의 jangseung이 든 셸 ${found.shells}개가 돌고 있는데 이 판과는 말이 통하지 않습니다. 셸은 그대로 두었습니다. 그 판으로 다시 붙거나, 끝내려면 jangseung stop을 씁니다`;
}

export interface RunningShells {
  count: number;
  /** 모두 끝낸다. 답이 없으면 false */
  stop: () => Promise<boolean>;
  /** 셸은 두고 연결만 닫는다 */
  close: () => void;
}

/** 도는 셸의 수와 모두 끝내는 법. 프로세스 번호가 아니라 소켓으로만 말한다. 판이 달라도 된다 */
export async function runningShells(dir: string): Promise<RunningShells | undefined> {
  const found = await connect(dir);
  if (found.kind !== 'ok' && found.kind !== 'other') return undefined;
  const socket = found.kind === 'ok' ? found.link.socket : found.socket;
  return { count: found.shells, stop: () => stopAll(socket), close: () => socket.destroy() };
}

/** 셸이 다 끝나면 든 쪽이 연결을 끊는다 */
function stopAll(socket: net.Socket): Promise<boolean> {
  return new Promise((resolve) => {
    if (socket.destroyed) return resolve(true);
    const timer = setTimeout(() => resolve(false), START_MS);
    socket.once('close', () => (clearTimeout(timer), resolve(true)));
    socket.write(`${JSON.stringify({ t: 'stop' } satisfies ToKeeper)}\n`);
  });
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
