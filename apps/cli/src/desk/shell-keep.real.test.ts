import { spawn } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PaneTerminal } from './pane';
import { LOST, runningShells, ShellKeep, ShellLimitError, shellSocket, type KeptPty, type Size } from './shell-keep';
import { ShellKeeper, type KeeperOptions } from './shell-keeper';

// 진짜 zsh·bash를 진짜로 떼어 띄운 프로세스에 맡긴다. HOME과 소켓 폴더는 시험마다 임시 폴더다
const SHELLS = ['/bin/zsh', existsSync('/opt/homebrew/bin/bash') ? '/opt/homebrew/bin/bash' : '/bin/bash'].filter((file) => existsSync(file));
/** macOS의 /bin/bash는 3.2라 셸 통합을 켜지 않는다 */
const integrated = (file: string) => file !== '/bin/bash' || process.platform !== 'darwin';
const SIZE = { cols: 100, rows: 30 };

// 진짜 프로세스를 띄운다. 바쁜 컴퓨터에서는 셸 하나가 뜨는 데도 몇 초가 걸린다
vi.setConfig({ testTimeout: 90_000, hookTimeout: 60_000 });

let home: string;
let dir: string;
const keeps: ShellKeep[] = [];
const keepers: ShellKeeper[] = [];

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), 'jgs-keep-'));
  dir = path.join(home, 'x');
});
afterEach(async () => {
  for (const keep of keeps.splice(0)) keep.close();
  await (await runningShells(dir))?.stop();
  for (const keeper of keepers.splice(0)) await keeper.stop();
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const env = (shell: string): Record<string, string> => ({ PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, SHELL: shell, TERM: 'xterm-256color', LANG: 'en_US.UTF-8', TMPDIR: home, PS1: '$ ' });

async function until(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
  for (let i = 0; i < 1_600; i++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`기다리다 지쳤다: ${what}`);
}

async function desk(): Promise<ShellKeep> {
  const keep = await ShellKeep.start(dir);
  keeps.push(keep);
  return keep;
}

/** desk의 셸 칸이 하는 일: 화면 한 벌이 오면 새로 그리고, 출력은 이어 그린다 */
function watch(pty: KeptPty, size: Size = SIZE) {
  let pane = new PaneTerminal(size.cols, size.rows);
  const seen = { screens: 0, size: undefined as (Size & { other: boolean }) | undefined, code: undefined as number | undefined };
  pty.onData((data) => void pane.write(data));
  pty.onScreen((screen) => {
    seen.screens += 1;
    pane = new PaneTerminal(screen.cols, screen.rows);
    void pane.write(screen.data);
  });
  pty.onSize((next) => {
    seen.size = next;
    pane.resize(next.cols, next.rows);
  });
  pty.onExit(({ exitCode }) => (seen.code = exitCode));
  const text = () => pane.plainText().lines.join('\n');
  return { seen, text, shows: (want: string | RegExp) => until(() => (typeof want === 'string' ? text().includes(want) : want.test(text())), `${want}\n${text().slice(-500)}`) };
}

async function open(keep: ShellKeep, shell = '/bin/sh') {
  const kept = await keep.open({ dir: home, env: env(shell), ...SIZE });
  return { ...kept, view: watch(kept.pty) };
}

async function again(): Promise<{ keep: ShellKeep; pty: KeptPty; view: ReturnType<typeof watch> }> {
  const keep = await desk();
  const [shell] = keep.shells;
  const view = watch(shell!.pty);
  shell!.pty.attach(SIZE);
  return { keep, pty: shell!.pty, view };
}

const gone = (pid: number) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
};

/** 셸의 부모가 든 프로세스다 */
async function keeperPid(pty: KeptPty, view: ReturnType<typeof watch>): Promise<number> {
  pty.write('echo "parent=$PPID;"\r');
  await view.shows(/parent=\d+;/);
  return Number(/parent=(\d+);/.exec(view.text())![1]);
}

describe.each(SHELLS)('떼어 든 셸(%s)', (file) => {
  it('나갔다 다시 붙으면 같은 셸이고, 지난 화면과 끊긴 동안의 출력이 보인다', async () => {
    const first = await desk();
    const { pty, key, view } = await open(first, file);
    pty.write('me=$$; echo "안녕 $me"\r');
    await view.shows(/안녕 \d+/);
    const pid = /안녕 (\d+)/.exec(view.text())![1]!;
    first.place([{ key, pane: 'shell:3', tab: 't1', slot: 2 }]);
    pty.write(`sleep 1; echo "끊긴 동안 $((40+2))"; touch ${home}/done\r`);
    first.close();
    await until(() => existsSync(path.join(home, 'done')), '끊긴 동안 도는 명령');

    const second = await desk();
    expect(second.notice).toBeUndefined();
    expect(second.shells).toMatchObject([{ dir: home, pane: 'shell:3', tab: 't1', slot: 2 }]);
    const back = watch(second.shells[0]!.pty);
    second.shells[0]!.pty.attach(SIZE);
    await back.shows('끊긴 동안 42');
    expect(back.text()).toContain(`안녕 ${pid}`);
    second.shells[0]!.pty.write('echo "지금 $$"\r');
    await back.shows(`지금 ${pid}`);
    if (integrated(file)) expect(second.shells[0]!.nonce).toMatch(/^[0-9a-f]{32}$/);
  });

  it('출력이 많은 명령이 도는 동안 나가도 끝까지 돌고, 지난 줄은 상한까지만 남는다', async () => {
    const first = await desk();
    const { pty } = await open(first, file);
    pty.write(`i=0; while [ $i -lt 50000 ]; do echo "line $i"; i=$((i+1)); done; touch ${home}/done\r`);
    await new Promise((resolve) => setTimeout(resolve, 200));
    first.close();
    await until(() => existsSync(path.join(home, 'done')), '출력이 많은 명령');
    const { view } = await again();
    await view.shows('line 49999');
    const lines = view.text().split('\n');
    expect(lines.length).toBeGreaterThan(4_000);
    expect(lines.length).toBeLessThan(5_100);
    expect(lines).not.toContain('line 100');
  });

  it('exit하면 종료 코드가 오고, 마지막 셸이 끝나면 든 프로세스와 소켓도 없어진다', async () => {
    const keep = await desk();
    const { pty, view } = await open(keep, file);
    const pid = await keeperPid(pty, view);
    expect(gone(pid)).toBe(false);
    pty.write('exit 7\r');
    await until(() => view.seen.code !== undefined, '종료');
    expect(view.seen.code).toBe(7);
    await until(() => gone(pid), '든 프로세스의 끝');
    expect(existsSync(shellSocket(dir))).toBe(false);
  });
});

describe('떼어 든 셸', () => {
  it('desk가 강제로 죽어도 셸은 돌고 다시 붙는다', async () => {
    const script = path.join(home, 'desk.mts');
    writeFileSync(
      script,
      `import { ShellKeep } from ${JSON.stringify(pathToFileURL(path.join(import.meta.dirname, 'shell-keep.ts')).href)};
const keep = await ShellKeep.start(${JSON.stringify(dir)});
const shell = await keep.open({ dir: ${JSON.stringify(home)}, env: ${JSON.stringify(env('/bin/sh'))}, cols: 100, rows: 30 });
shell.pty.onExit(() => {});
shell.pty.write('echo 살아있다\\r');
setTimeout(() => console.log('ready'), 500);
setInterval(() => {}, 1000);`,
    );
    const root = path.resolve(import.meta.dirname, '../../../..');
    const child = spawn(process.execPath, ['--import', pathToFileURL(path.join(root, 'node_modules/tsx/dist/loader.mjs')).href, script], { stdio: ['ignore', 'pipe', 'inherit'] });
    await new Promise<void>((resolve) => child.stdout.once('data', () => resolve()));
    child.kill('SIGKILL');
    await new Promise((resolve) => child.once('exit', resolve));
    const { view } = await again();
    // 셸이 뜨기 전에 친 줄이라 dash에서는 프롬프트 바로 뒤에 출력이 온다
    await view.shows(/^(?:\$ )?살아있다/m);
  });

  it('터미널 창이 닫힐 때의 SIGHUP에는 끝나지 않고, SIGTERM에는 셸을 끝내고 소켓을 지운다', async () => {
    const keep = await desk();
    const { pty, view } = await open(keep);
    const pid = await keeperPid(pty, view);
    process.kill(pid, 'SIGHUP');
    pty.write('echo after-hup\r');
    await view.shows(/^after-hup/m);
    process.kill(pid, 'SIGTERM');
    await until(() => gone(pid), 'SIGTERM');
    expect(existsSync(shellSocket(dir))).toBe(false);
    expect(view.seen.code).toBeDefined();
  });

  it('든 프로세스가 죽으면 셸이 끝났다고 알리고, 다음 desk는 새 셸이라고 알린다', async () => {
    const first = await desk();
    const { pty, view } = await open(first);
    const pid = await keeperPid(pty, view);
    process.kill(pid, 'SIGKILL');
    await until(() => view.seen.code === LOST, '끊김');
    first.close();
    const second = await desk();
    expect(second.shells).toEqual([]);
    expect(second.notice).toContain('새 셸');
    await open(second);
    // 한 번 알렸으면 다시 알리지 않는다
    expect((await desk()).notice).toBeUndefined();
  });

  it('셸의 크기는 마지막에 입력한 desk를 따르고, 그 desk가 떠나면 남은 desk를 따른다', async () => {
    const one = await desk();
    const a = await open(one);
    const two = await desk();
    const pty = two.shells[0]!.pty;
    const b = watch(pty);
    pty.attach({ cols: 60, rows: 20 });
    await until(() => b.seen.size !== undefined, '크기');
    expect(b.seen.size).toMatchObject({ ...SIZE, other: true });
    pty.write('stty size\r');
    await b.shows('20 60');
    await a.view.shows('20 60');
    expect(a.view.seen.size).toMatchObject({ cols: 60, rows: 20, other: true });
    // 입력하지 않은 desk가 창을 바꿔도 셸은 그대로다
    a.pty.resize(90, 25);
    a.pty.write('stty size\r');
    await b.shows('25 90');
    one.close();
    await until(() => b.seen.size?.cols === 60 && !b.seen.size.other, '남은 desk의 크기');
  });

  it('desk 둘이 커서 위치를 물어보는 프로그램을 함께 봐도 답은 하나다', async () => {
    const a = await open(await desk());
    const two = await desk();
    watch(two.shells[0]!.pty);
    two.shells[0]!.pty.attach(SIZE);
    a.pty.write(`stty raw -echo; printf '\\033[6n'; sleep 1; dd bs=100 count=1 2>/dev/null | od -c > ${home}/answer; stty sane; touch ${home}/done\r`);
    await until(() => existsSync(path.join(home, 'done')), '답');
    a.pty.write(`grep -o R ${home}/answer | wc -l | tr -d ' ' | sed 's/^/answers=/'\r`);
    await a.view.shows(/answers=\d/);
    expect(a.view.text()).toContain('answers=1');
  });

  it('셸의 환경에는 desk가 준 것만 있고, 소켓은 본인만 쓴다', async () => {
    const { pty, view } = await open(await desk());
    pty.write('env | grep -c "^TSX\\|^JANGSEUNG" | sed "s/^/own=/"\r');
    await view.shows(/own=\d/);
    expect(view.text()).toContain('own=0');
    expect(lstatSync(dir).mode & 0o777).toBe(0o700);
    expect(lstatSync(shellSocket(dir)).mode & 0o777).toBe(0o600);
  });

  it('동시에 연 desk 둘이 든 프로세스 하나를 쓴다', async () => {
    const [one, two] = [await desk(), await desk()];
    const [a, b] = await Promise.all([open(one), open(two)]);
    expect(await keeperPid(a.pty, a.view)).toBe(await keeperPid(b.pty, b.view));
  });

  it('runningShells는 도는 셸을 세고 모두 끝낸다', async () => {
    expect(await runningShells(dir)).toBeUndefined();
    const { view } = await open(await desk());
    const running = await runningShells(dir);
    expect(running?.count).toBe(1);
    expect(await running!.stop()).toBe(true);
    expect(view.seen.code).toBeDefined();
    expect(existsSync(shellSocket(dir))).toBe(false);
  });
});

// 진짜 claude는 부르지 않는다. 가짜를 PATH 맨 앞에 둔다
describe.each(SHELLS.filter(integrated))('떼어 든 셸에서 claude(%s)', (file) => {
  beforeEach(() => {
    mkdirSync(path.join(home, 'bin'));
    writeFileSync(path.join(home, 'bin', 'claude'), '#!/bin/sh\necho "fake[$*]"\n', { mode: 0o755 });
    writeFileSync(path.join(home, file.endsWith('zsh') ? '.zshrc' : '.bash_profile'), `export PATH="${home}/bin:$PATH"\nPS1='ready> '\n`);
  });
  type Ask = Parameters<Parameters<KeptPty['onClaude']>[0]>[0];
  const asksOf = (pty: KeptPty) => {
    const asks: Ask[] = [];
    pty.onClaude((ask) => asks.push(ask));
    return asks;
  };
  const claude = async (keep: ShellKeep) => {
    const shell = await open(keep, file);
    const asks = asksOf(shell.pty);
    await shell.view.shows('ready>');
    shell.pty.write('claude; echo "back=$?."\r');
    return { ...shell, asks };
  };

  it('답은 든 쪽이 쓴다: plain이면 평소의 claude를 켜고, 지금 기다리는 번호가 아니면 쓰지 않는다', async () => {
    const { pty, view, asks } = await claude(await desk());
    await until(() => asks.length === 1, '물음');
    expect(asks[0]).toMatchObject({ jobs: 0, scripted: false });
    expect(asks[0]!.cwd).toContain(path.basename(home));
    for (const q of ['0'.repeat(24), '../../escaped', `${asks[0]!.q}/../x`]) pty.answer(q, 'plain', '틀린 번호');
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(view.text()).not.toContain('fake[');
    pty.answer(asks[0]!.q, 'plain', '검사 없이 켭니다');
    await view.shows(/검사 없이 켭니다\nfake\[\]\nback=0\./);
  });

  it('묻고 있는 desk가 닫히면 셸은 바로 프롬프트로 돌아오고, 다시 붙은 desk에서 또 칠 수 있다', async () => {
    const first = await desk();
    const { asks } = await claude(first);
    await until(() => asks.length === 1, '물음');
    first.close();
    const back = await again();
    const more = asksOf(back.pty);
    await back.view.shows('back=1.');
    expect(back.view.text()).toContain('물어볼 desk가 없어');
    expect(back.view.text()).not.toContain('fake[');
    back.pty.write('claude\r');
    await until(() => more.length === 1, '다시 붙은 desk의 물음');
    back.pty.answer(more[0]!.q, 'plain', '검사 없이 켭니다');
    await back.view.shows('fake[]');
  });

  it('미리 친 claude가 desk가 없을 때 돌면 기다리지 않는다', async () => {
    const first = await desk();
    const { pty, view } = await open(first, file);
    await view.shows('ready>');
    pty.write(`sleep 1; touch ${home}/slept\r`);
    await new Promise((resolve) => setTimeout(resolve, 200));
    pty.write(`claude; touch ${home}/done\r`);
    first.close();
    await until(() => existsSync(path.join(home, 'done')), 'claude가 돌아옴');
    await (await again()).view.shows('물어볼 desk가 없어');
  });

  it('desk 둘이 보고 있으면 친 쪽에만 묻고, 다른 쪽의 답은 받지 않는다', async () => {
    const one = await desk();
    const first = await open(one, file);
    const asked = asksOf(first.pty);
    await first.view.shows('ready>');
    const two = await again();
    const other = asksOf(two.pty);
    await two.view.shows('ready>');
    two.pty.write('claude\r');
    await until(() => other.length === 1, '친 쪽의 물음');
    first.pty.answer(other[0]!.q, 'plain', '가로챔');
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(asked).toEqual([]);
    expect(two.view.text()).not.toContain('가로챔');
    two.pty.answer(other[0]!.q, 'refuse', '열지 않습니다');
    await first.view.shows('열지 않습니다');
  });

  it('exec가 넣은 줄은 그렇다고 알리고, 다음 줄은 사람이 친 것으로 본다', async () => {
    const { pty, view } = await open(await desk(), file);
    const asks = asksOf(pty);
    await view.shows('ready>');
    for (const script of [true, false]) {
      pty.write('claude\r', script);
      const want = script ? 1 : 2;
      await until(() => asks.length === want, '물음');
      pty.answer(asks.at(-1)!.q, 'refuse', `답 ${want}`);
      await view.shows(new RegExp(`답 ${want}\\n+ready>`));
    }
    expect(asks.map((ask) => ask.scripted)).toEqual([true, false]);
  });

  it('물음을 받아 간 desk가 출력을 놓쳤으면 셸을 프롬프트로 돌려보낸다', async () => {
    keepers.push(new ShellKeeper({ dir, version: '시험', stallMs: 200, onEnd: () => {} }));
    expect(await keepers[0]!.start()).toBe('ok');
    const { pty, view, asks } = await claude(await desk());
    await until(() => asks.length === 1, '물음');
    pty.pause();
    await new Promise((resolve) => setTimeout(resolve, 500));
    pty.resume();
    await view.shows('back=1.');
    expect(view.text()).not.toContain('fake[');
  });

  it('따라오지 못하는 desk에는 묻지 않고 돌려보낸다', async () => {
    keepers.push(new ShellKeeper({ dir, version: '시험', stallMs: 200, onEnd: () => {} }));
    expect(await keepers[0]!.start()).toBe('ok');
    const { pty, view } = await open(await desk(), file);
    const asks = asksOf(pty);
    await view.shows('ready>');
    pty.pause();
    await new Promise((resolve) => setTimeout(resolve, 500));
    pty.write(`claude; touch ${home}/done\r`);
    await until(() => existsSync(path.join(home, 'done')), 'claude가 돌아옴');
    expect(asks).toEqual([]);
  });
});

describe('붙을 수 없는 자리', () => {
  it.each([
    ['일반 파일', () => writeFileSync(shellSocket(dir), 'x', { mode: 0o600 })],
    ['링크', () => symlinkSync(path.join(home, 'elsewhere'), shellSocket(dir))],
  ])('소켓 자리의 %s: 지우지 않고 거절한다', async (_, put) => {
    mkdirSync(dir, { mode: 0o700 });
    put();
    const keep = await desk();
    expect(keep.notice).toContain('만들지 않은 것');
    await expect(open(keep)).rejects.toThrow('만들지 않은 것');
    expect(lstatSync(shellSocket(dir)).isSocket()).toBe(false);
  });

  it('남도 쓸 수 있는 소켓과 링크로 된 폴더에는 붙지 않는다', async () => {
    mkdirSync(dir, { mode: 0o700 });
    const server = net.createServer().listen(shellSocket(dir));
    await new Promise((resolve) => server.once('listening', resolve));
    chmodSync(shellSocket(dir), 0o666);
    expect((await desk()).notice).toContain('만들지 않은 것');
    chmodSync(shellSocket(dir), 0o600);
    const link = path.join(home, 'l');
    // macOS의 링크에는 권한이 있다. 좁은 권한의 링크라도 링크라서 거절한다
    const umask = process.umask(0o077);
    symlinkSync(dir, link);
    process.umask(umask);
    const keep = await ShellKeep.start(link);
    expect(keep.notice).toContain('본인만 쓰는 폴더가 아닙니다');
    server.close();
  });

  it('말이 통하지 않는 판이면 셸을 두고 까닭을 알리며, 수를 세고 끝내는 것은 된다', async () => {
    mkdirSync(dir, { mode: 0o700 });
    const got: string[] = [];
    const server = net.createServer((socket) => {
      socket.on('error', () => {});
      socket.write(`${JSON.stringify({ t: 'hello', v: 999, version: '9.9.9', shells: 3, more: 1 })}\n`);
      socket.on('data', (data) => {
        got.push(String(data));
        socket.end();
        server.close();
      });
    });
    const umask = process.umask(0o077);
    server.listen(shellSocket(dir));
    process.umask(umask);
    await new Promise((resolve) => server.once('listening', resolve));
    const keep = await desk();
    expect(keep.notice).toMatch(/9\.9\.9.*3개/);
    await expect(open(keep)).rejects.toThrow('통하지 않습니다');
    expect(got).toEqual([]);
    const running = await runningShells(dir);
    expect(running?.count).toBe(3);
    expect(await running!.stop()).toBe(true);
    expect(got).toEqual(['{"t":"stop"}\n']);
  });
});

describe('셸을 드는 쪽', () => {
  async function keeper(options: Partial<KeeperOptions> = {}) {
    let ended = false;
    const made = new ShellKeeper({ dir, version: '시험', onEnd: () => (ended = true), ...options });
    keepers.push(made);
    expect(await made.start()).toBe('ok');
    return { made, ended: () => ended };
  }

  it('셸이 없으면 스스로 끝나고, 둘째는 자리를 빼앗지 않는다', async () => {
    const first = await keeper({ idleMs: 300 });
    expect(await new ShellKeeper({ dir, version: '둘째', onEnd: () => {} }).start()).toBe('taken');
    await until(first.ended, '스스로 끝남');
    expect(existsSync(shellSocket(dir))).toBe(false);
  });

  it('소켓 파일이 지워지면 다시 열어 도는 셸에 붙을 수 있다', async () => {
    await keeper({ watchMs: 50 });
    await open(await desk());
    unlinkSync(shellSocket(dir));
    await until(() => existsSync(shellSocket(dir)), '다시 열기');
    expect((await desk()).shells).toHaveLength(1);
  });

  it('멈춰 세운 desk가 셸을 오래 세우지 않고, 따라오면 화면 한 벌로 맞춘다', async () => {
    await keeper({ stallMs: 200 });
    const { pty, view } = await open(await desk());
    pty.pause();
    pty.write(`i=0; while [ $i -lt 20000 ]; do echo "line $i"; i=$((i+1)); done; touch ${home}/done\r`);
    await until(() => existsSync(path.join(home, 'done')), '멈춘 desk를 둔 명령');
    expect(view.text()).not.toContain('line 19999');
    expect(view.seen.screens).toBe(0);
    pty.resume();
    await view.shows('line 19999');
    expect(view.seen.screens).toBe(1);
    pty.write('echo caught-up\r');
    await view.shows(/^caught-up/m);
  });

  it('모르는 말을 하는 손님은 끊고 셸은 계속 돈다', async () => {
    await keeper();
    const { pty, view } = await open(await desk());
    for (const line of ['null\n', 'not json\n', '{"t":"place"}\n']) {
      const socket = net.connect(shellSocket(dir));
      socket.on('error', () => {});
      socket.resume();
      await new Promise((resolve) => (socket.once('close', resolve), socket.write(line)));
    }
    pty.write('echo still-here\r');
    // 셸이 뜨기 전에 친 줄이라 dash에서는 프롬프트 바로 뒤에 출력이 온다
    await view.shows(/^(?:\$ )?still-here/m);
  });

  it('셸은 모든 desk를 합쳐 16개까지다', async () => {
    await keeper();
    const keep = await desk();
    for (let at = 0; at < 16; at++) await open(keep);
    await expect(open(keep)).rejects.toThrow(ShellLimitError);
  });
});
