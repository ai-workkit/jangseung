/**
 * 셸 칸의 가상 터미널을 드는 쪽. desk와 떼어 띄운 프로세스(shell-keeper-main.ts)에서 돈다. 통로와 규약은 shell-keep.ts에 있다.
 *
 * 셸마다 해석기를 하나 두고 화면과 지난 줄을 메모리에 든다(디스크에는 쓰지 않는다). desk가 붙으면 그때의 화면 한 벌을 보내고 그 뒤의 출력을 잇는다.
 * 셸이 하나도 없으면 스스로 끝난다
 */
import { lstatSync } from 'node:fs';
import net from 'node:net';
import { spawn as spawnPty, type IPty } from '@lydell/node-pty';
import { ensureExecDir } from './exec-socket';
import { PaneTerminal } from './pane';
import { planShell } from './shell-integration';
import { inspectSocket, readLines, removeDeadSocket, SHELL_PROTOCOL, shellSocket, withSocketLock, type FromKeeper, type Reply, type ShellPlace, type Size, type ToKeeper } from './shell-keep';

const MAX_SHELLS = 16;
/** 든 쪽의 해석이 이만큼 밀리면 셸을 멈췄다가, 이만큼 줄면 다시 돌린다(desk의 셸 칸과 같다) */
const PARSE_HIGH = 4 * 1024 * 1024;
const PARSE_LOW = 1024 * 1024;
/** desk 하나에 보내지 못하고 쌓아 두는 양 */
const SEND_HIGH = 4 * 1024 * 1024;
const MAX_CELLS = 1_000;

export interface KeeperOptions {
  dir: string;
  version: string;
  /** 셸이 없는 채로 이만큼 지나면 끝난다 */
  idleMs?: number;
  /** 따라오지 못하는 desk를 기다려 셸을 멈추는 시간. 넘으면 그 desk에는 나중에 화면 한 벌로 맞춰 준다 */
  stallMs?: number;
  /** 소켓 파일이 지워졌는지 보는 간격 */
  watchMs?: number;
  onEnd: () => void;
}

/** 셸 하나에 붙은 desk */
interface Viewer {
  size: Size;
  /** desk가 멈춰 달라고 했다 */
  paused: boolean;
  /** 화면 한 벌을 보내기 전까지 모아 두는 출력. undefined면 바로 보낸다 */
  held: FromKeeper[] | undefined;
  /** 밀려서 보내기를 그만뒀다. 따라오면 화면 한 벌부터 다시 보낸다 */
  stale: boolean;
}

interface Shell {
  key: string;
  dir: string;
  nonce?: string;
  pty: IPty;
  term: PaneTerminal;
  size: Size;
  viewers: Map<Client, Viewer>;
  /** 마지막에 입력한 desk. 셸의 크기는 이 desk의 칸을 따른다 */
  lead: Client | undefined;
  place?: ShellPlace;
  cleanup: () => void;
  ptyPaused: boolean;
  stall?: NodeJS.Timeout;
}

type Client = net.Socket;

export class ShellKeeper {
  readonly #options: KeeperOptions;
  readonly #shells = new Map<string, Shell>();
  readonly #clients = new Set<Client>();
  #server: net.Server | undefined;
  /** 내가 연 소켓 파일. 그 자리에 남의 소켓이 있으면 서버를 닫지 않는다: 닫으면 Node가 그 자리의 파일을 지운다 */
  #inode: number | undefined;
  #seq = 0;
  #idle: NodeJS.Timeout | undefined;
  #watch: NodeJS.Timeout | undefined;
  #ending = false;

  constructor(options: KeeperOptions) {
    this.#options = options;
  }

  /** 소켓을 연다. 이미 다른 프로세스가 들고 있으면 taken, 그 자리를 쓸 수 없으면 unsafe */
  async start(): Promise<'ok' | 'taken' | 'unsafe'> {
    const opened = await this.#listen();
    if (opened !== 'ok') return opened;
    this.#armIdle();
    // 소켓 파일만 지워지면(캐시 폴더 비우기 등) 도는 셸에 다시 붙을 길이 없어진다
    this.#watch = setInterval(() => {
      if (inspectSocket(this.#options.dir) === 'none') this.#listen().catch(() => {}); // 못 열면 다음번에 다시 본다
    }, this.#options.watchMs ?? 30_000);
    return 'ok';
  }

  async #listen(): Promise<'ok' | 'taken' | 'unsafe'> {
    const { dir } = this.#options;
    if (!ensureExecDir(dir)) return 'unsafe';
    return withSocketLock(dir, async () => {
      const found = inspectSocket(dir);
      if (typeof found === 'object') return 'unsafe';
      if (found === 'socket' && !(await removeDeadSocket(dir))) return 'taken';
      // 앞서 연 서버는 먼저 닫는다: 뒤에 닫으면 새 소켓 파일을 지운다
      this.#server?.close();
      const server = net.createServer((socket) => this.#serve(socket));
      const ok = await new Promise<boolean>((resolve) => {
        server.once('error', () => resolve(false));
        // 만들어지는 순간부터 본인만 쓴다
        const umask = process.umask(0o177);
        server.listen(shellSocket(dir), () => resolve(true));
        process.umask(umask);
      });
      if (!ok) return 'unsafe';
      server.on('error', () => {});
      this.#server = server;
      this.#inode = lstatSync(shellSocket(dir)).ino;
      return 'ok';
    });
  }

  #serve(client: Client): void {
    this.#clients.add(client);
    client.on('error', () => {});
    client.on('drain', () => {
      for (const shell of this.#shells.values()) this.#flow(shell);
    });
    client.on('close', () => {
      this.#clients.delete(client);
      for (const shell of this.#shells.values()) this.#leave(shell, client);
    });
    this.#send(client, { t: 'hello', v: SHELL_PROTOCOL, version: this.#options.version, shells: this.#shells.size });
    readLines(client, (message) => {
      if (this.#ending) return;
      try {
        this.#take(client, message as ToKeeper);
      } catch {
        // 모르는 말을 하는 손님 하나 때문에 모든 셸이 끝나지 않게 그 연결만 끊는다
        client.destroy();
      }
    });
  }

  #send(client: Client, message: FromKeeper): void {
    if (!client.destroyed) client.write(`${JSON.stringify(message)}\n`);
  }

  #take(client: Client, message: ToKeeper): void {
    const reply = (rest: Omit<Reply, 't' | 'id'>) => 'id' in message && this.#send(client, { t: 'reply', id: message.id, ...rest });
    if (message.t === 'list') {
      reply({ shells: [...this.#shells.values()].map(({ key, dir, nonce, place }) => ({ key, dir, ...(nonce ? { nonce } : {}), ...place })) });
      return;
    }
    if (message.t === 'stop') {
      void this.stop();
      return;
    }
    if (message.t === 'place') {
      for (const { key, pane, tab, slot } of message.at) {
        const shell = this.#shells.get(key);
        if (shell) shell.place = { pane, tab, slot };
      }
      return;
    }
    const size = 'cols' in message ? cells(message) : undefined;
    if (message.t === 'open') {
      if (this.#shells.size >= MAX_SHELLS) return void reply({ code: 'limit', error: `셸은 모든 desk를 합쳐 ${MAX_SHELLS}개까지입니다. 쓰지 않는 셸을 끝낸 뒤 다시 엽니다` });
      try {
        const shell = this.#open(client, message.dir, message.env, size!);
        reply({ key: shell.key, ...(shell.nonce ? { nonce: shell.nonce } : {}) });
      } catch (error) {
        reply({ error: error instanceof Error ? error.message : String(error) });
      }
      return;
    }
    const shell = this.#shells.get(message.key);
    // 방금 끝난 셸이다. 끝났다는 알림은 이미 보냈다
    if (!shell) return;
    const viewer = shell.viewers.get(client);
    switch (message.t) {
      case 'attach':
        shell.viewers.set(client, { size: size!, paused: false, held: [], stale: false });
        shell.lead ??= client;
        this.#fit(shell);
        this.#show(shell, client);
        return;
      case 'input':
        if (shell.lead !== client && viewer) {
          shell.lead = client;
          this.#fit(shell);
        }
        shell.pty.write(message.data);
        return;
      case 'resize':
        if (!viewer) return;
        viewer.size = size!;
        this.#fit(shell);
        return;
      case 'flow':
        if (!viewer) return;
        viewer.paused = message.paused;
        this.#flow(shell);
        return;
      case 'kill':
        shell.pty.kill();
    }
  }

  #open(client: Client, dir: string, env: Record<string, string>, size: Size): Shell {
    const plan = planShell(env.SHELL || '/bin/sh', env);
    let pty: IPty;
    try {
      pty = spawnPty(plan.file, plan.args, { name: 'xterm-256color', ...size, cwd: dir, env: plan.env });
    } catch (error) {
      plan.cleanup();
      throw error;
    }
    const term = new PaneTerminal(size.cols, size.rows);
    const shell: Shell = { key: String(++this.#seq), dir, ...(plan.nonce ? { nonce: plan.nonce } : {}), pty, term, size, viewers: new Map(), lead: client, cleanup: plan.cleanup, ptyPaused: false };
    shell.viewers.set(client, { size, paused: false, held: undefined, stale: false });
    this.#shells.set(shell.key, shell);
    clearTimeout(this.#idle);
    // 커서 위치 같은 질의에는 여기서만 답한다. desk가 둘 붙으면 답도 둘이 되고, 하나도 없으면 답이 없게 된다
    term.onResponse((data) => {
      if (this.#shells.has(shell.key)) pty.write(data);
    });
    pty.onData((data) => {
      const parsed = () => this.#flow(shell);
      term.write(data).then(parsed, parsed);
      this.#cast(shell, { t: 'data', key: shell.key, data });
      this.#flow(shell);
    });
    pty.onExit(({ exitCode }) => this.#ended(shell, exitCode));
    return shell;
  }

  #ended(shell: Shell, code: number): void {
    clearTimeout(shell.stall);
    this.#shells.delete(shell.key);
    shell.cleanup();
    // 붙지 않은 desk도 그 칸을 들고 있을 수 있다
    for (const client of this.#clients) {
      const viewer = shell.viewers.get(client);
      const exit: FromKeeper = { t: 'exit', key: shell.key, code };
      if (viewer?.held) viewer.held.push(exit);
      else this.#send(client, exit);
    }
    // 보내기로 한 화면을 다 뜬 뒤에 버린다
    shell.term.capture(() => shell.term.dispose());
    if (this.#shells.size === 0) this.#armIdle();
  }

  #armIdle(): void {
    clearTimeout(this.#idle);
    this.#idle = setTimeout(() => void this.stop(), this.#options.idleMs ?? 5_000);
  }

  #cast(shell: Shell, message: FromKeeper): void {
    for (const [client, viewer] of shell.viewers) {
      if (viewer.held) viewer.held.push(message);
      else if (!viewer.stale) this.#send(client, message);
    }
  }

  /** 지금까지의 화면 한 벌을 보내고, 그사이 나온 출력을 잇는다 */
  #show(shell: Shell, client: Client): void {
    const viewer = shell.viewers.get(client)!;
    viewer.stale = false;
    viewer.held = [];
    const { held } = viewer;
    shell.term.capture((data) => {
      if (viewer.held !== held) return;
      viewer.held = undefined;
      this.#send(client, { t: 'screen', key: shell.key, ...shell.size, data });
      this.#send(client, { t: 'size', key: shell.key, ...shell.size, other: shell.lead !== client });
      for (const message of held) this.#send(client, message);
    });
  }

  /** 마지막에 입력한 desk의 칸 크기로 맞춘다 */
  #fit(shell: Shell): void {
    const want = shell.lead && shell.viewers.get(shell.lead)?.size;
    if (want && (want.cols !== shell.size.cols || want.rows !== shell.size.rows)) {
      shell.size = want;
      try {
        shell.pty.resize(want.cols, want.rows);
      } catch {
        // 방금 끝난 셸이다. 끝났다는 알림이 뒤따라 온다
      }
      shell.term.resize(want.cols, want.rows);
    }
    for (const [client, viewer] of shell.viewers) {
      const message: FromKeeper = { t: 'size', key: shell.key, ...shell.size, other: shell.lead !== client };
      if (viewer.held) viewer.held.push(message);
      else if (!viewer.stale) this.#send(client, message);
    }
  }

  #leave(shell: Shell, client: Client): void {
    if (!shell.viewers.delete(client)) return;
    if (shell.lead === client) {
      shell.lead = [...shell.viewers.keys()].at(-1);
      this.#fit(shell);
    }
    this.#flow(shell);
  }

  /**
   * 밀리면 셸을 잠시 멈춘다. 내 해석이 밀린 것은 줄 때까지, desk가 밀린 것은 stallMs까지만 기다린다:
   * 멈춰 세운 desk 하나가 셸에서 도는 빌드까지 세우지 않게
   */
  #flow(shell: Shell): void {
    if (!this.#shells.has(shell.key)) return;
    const behind = (client: Client, viewer: Viewer) => viewer.paused || client.writableLength > SEND_HIGH;
    const slow = [...shell.viewers].filter(([client, viewer]) => !viewer.stale && behind(client, viewer));
    for (const [client, viewer] of shell.viewers) if (viewer.stale && !behind(client, viewer)) this.#show(shell, client);
    if (slow.length === 0) {
      clearTimeout(shell.stall);
      shell.stall = undefined;
    } else
      shell.stall ??= setTimeout(() => {
        shell.stall = undefined;
        for (const [client, viewer] of shell.viewers) {
          if (!behind(client, viewer)) continue;
          viewer.stale = true;
          viewer.held = undefined;
        }
        this.#flow(shell);
      }, this.#options.stallMs ?? 5_000);
    const full = shell.term.pending > (shell.ptyPaused ? PARSE_LOW : PARSE_HIGH);
    const pause = full || slow.length > 0;
    if (pause === shell.ptyPaused) return;
    shell.ptyPaused = pause;
    if (pause) shell.pty.pause();
    else shell.pty.resume();
  }

  /** 셸을 모두 끝내고 소켓을 지운다. 이미 셸이 없으면 바로 끝난다 */
  async stop(): Promise<void> {
    if (this.#ending) return;
    this.#ending = true;
    clearTimeout(this.#idle);
    clearInterval(this.#watch);
    for (const shell of this.#shells.values()) {
      // 멈춰 둔 가상 터미널은 끝난 것도 알리지 않는다
      shell.pty.resume();
      shell.pty.kill();
    }
    for (let waited = 0; this.#shells.size > 0; waited += 50) {
      // SIGHUP을 듣지 않는 셸
      if (waited === 3_000) for (const shell of this.#shells.values()) shell.pty.kill('SIGKILL');
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    clearTimeout(this.#idle);
    await withSocketLock(this.#options.dir, async () => {
      const ours = inspectSocket(this.#options.dir) === 'socket' && lstatSync(shellSocket(this.#options.dir)).ino === this.#inode;
      if (ours) this.#server?.close();
    }).catch(() => {}); // 폴더가 지워졌다. 치울 소켓도 없다
    for (const client of this.#clients) client.end();
    // 멈춰 세운 desk는 연결을 닫지 않는다. 오래 기다리지 않는다
    for (let waited = 0; this.#clients.size > 0 && waited < 1_000; waited += 20) await new Promise((resolve) => setTimeout(resolve, 20));
    for (const client of this.#clients) client.destroy();
    this.#options.onEnd();
  }
}

function cells(size: Size): Size {
  const clamp = (value: number) => Math.min(MAX_CELLS, Math.max(1, Math.trunc(Number(value)) || 1));
  return { cols: clamp(size.cols), rows: clamp(size.rows) };
}
