import { chmodSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { planShell } from './shell-integration';
import { ShellExec } from './shell-exec';

// 진짜 zsh·bash를 PTY로 띄워 셸 통합 표지가 나오고 exec가 출력·종료 코드를 자르는지 본다(임시 HOME, 사용자 rc는 읽지 않는다)
const SHELLS = [
  { name: 'zsh', file: '/bin/zsh' },
  { name: 'bash', file: existsSync('/opt/homebrew/bin/bash') ? '/opt/homebrew/bin/bash' : '/usr/local/bin/bash' },
].filter((shell) => existsSync(shell.file));

interface Pty {
  write(data: string): void;
  kill(): void;
  onData(listener: (data: string) => void): unknown;
  onExit(listener: () => void): unknown;
}

let home: string;
const cleanups: Array<() => void | Promise<void>> = [];
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), 'jgs-real-'));
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

async function start(file: string, rc: Record<string, string> = {}, extraEnv: Record<string, string> = {}) {
  for (const [name, text] of Object.entries(rc)) writeFileSync(path.join(home, name), text);
  const pty = await import('@lydell/node-pty');
  const plan = planShell(file, { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, TERM: 'xterm-256color', ...extraEnv });
  const proc = pty.spawn(plan.file, plan.args, { name: 'xterm-256color', cols: 100, rows: 30, cwd: home, env: plan.env }) as unknown as Pty;
  const asks: Array<{ q: string; jobs: number; cwd: string; scripted: boolean }> = [];
  const exec = new ShellExec(plan.nonce, (data) => proc.write(data), (ask) => asks.push(ask));
  let seen = '';
  proc.onData((data) => {
    seen += data;
    exec.feed(data);
  });
  const exited = new Promise<void>((resolve) => proc.onExit(() => resolve()));
  cleanups.push(async () => {
    proc.kill();
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 3000))]);
    plan.cleanup();
  });
  const ready = async (): Promise<void> => {
    for (let i = 0; i < 100 && exec.phase !== 'input'; i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
  };
  const until = async (test: () => boolean): Promise<void> => {
    for (let i = 0; i < 200 && !test(); i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
    if (!test()) throw new Error(`기다리던 일이 없었습니다:\n${seen}`);
  };
  return { exec, plan, ready, asks, until, seen: () => seen, proc };
}

const request = (argv: string[], extra: Partial<{ timeoutMs: number; maxBytes: number }> = {}) => ({ argv, timeoutMs: 15_000, maxBytes: 1 << 20, ...extra });

for (const shell of SHELLS) {
  describe(`${shell.name} 셸 칸에 exec`, () => {
    it('띄우면 입력 대기(B)까지 가고, 출력과 종료 코드 0을 자른다', async () => {
      const h = await start(shell.file);
      await h.ready();
      expect(h.exec.phase).toBe('input');
      const out = await h.exec.run(request(['echo', 'hello  world']));
      expect(out).toMatchObject({ status: 'done', exitCode: 0, output: 'hello  world\n', truncated: false });
    });

    it('0이 아닌 종료 코드와 stderr 출력을 낸다', async () => {
      const h = await start(shell.file);
      await h.ready();
      const out = await h.exec.run(request(['sh', '-c', 'echo err >&2; exit 7']));
      expect(out).toMatchObject({ status: 'done', exitCode: 7, output: 'err\n' });
    });

    it('여러 번 연달아 돌고 앞 명령의 종료 코드가 뒤로 새지 않는다', async () => {
      const h = await start(shell.file);
      await h.ready();
      expect(await h.exec.run(request(['false']))).toMatchObject({ status: 'done', exitCode: 1 });
      expect(await h.exec.run(request(['true']))).toMatchObject({ status: 'done', exitCode: 0 });
      expect(await h.exec.run(request(['printf', '%s\\n', 'a', 'b']))).toMatchObject({ status: 'done', exitCode: 0, output: 'a\nb\n' });
    });

    it('인용이 필요한 인자(따옴표·달러·세미콜론·느낌표)를 그대로 넘긴다', async () => {
      const h = await start(shell.file);
      await h.ready();
      const tricky = `it's $HOME; echo pwned! "q" \`id\` * ~`;
      const out = await h.exec.run(request(['printf', '%s', tricky]));
      expect(out).toMatchObject({ status: 'done', exitCode: 0, output: tricky });
    });

    it('앞 명령이 도는 중이면 아무것도 넣지 않고 거절한다', async () => {
      const h = await start(shell.file);
      await h.ready();
      const long = h.exec.run(request(['sleep', '2']));
      await new Promise((resolve) => setTimeout(resolve, 400));
      const refused = await h.exec.run(request(['echo', 'x']));
      expect(refused).toMatchObject({ status: 'refused' });
      expect(['in-flight', 'busy']).toContain((refused as { reason: string }).reason);
      expect(await long).toMatchObject({ status: 'done', exitCode: 0 });
      expect(h.seen()).not.toContain('echo x');
    });

    it('시간이 지나면 timeout으로 끝나고 명령은 셸에서 계속 돈다(그 뒤 새 exec는 바쁨으로 거절)', async () => {
      const h = await start(shell.file);
      await h.ready();
      const out = await h.exec.run(request(['sleep', '3'], { timeoutMs: 1000 }));
      expect(out).toMatchObject({ status: 'timeout' });
      expect(await h.exec.run(request(['echo', 'x']))).toMatchObject({ status: 'refused', reason: 'busy' });
      for (let i = 0; i < 100 && h.exec.phase !== 'input'; i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
      expect(await h.exec.run(request(['echo', 'later']))).toMatchObject({ status: 'done', exitCode: 0, output: 'later\n' });
    });

    it('출력이 상한을 넘으면 잘리고 잘렸다고 알린다', async () => {
      const h = await start(shell.file);
      await h.ready();
      const out = await h.exec.run(request(['sh', '-c', 'yes abcdefghij | head -c 50000'], { maxBytes: 1000 }));
      expect(out).toMatchObject({ status: 'done', exitCode: 0, truncated: true });
      expect(out.status === 'done' && out.output.length).toBeLessThanOrEqual(1000);
      expect(out.status === 'done' && out.outputBytes).toBeGreaterThan(40000);
    });

    it('입력줄에 사람이 친 글이 있으면 거절한다', async () => {
      const h = await start(shell.file);
      await h.ready();
      h.proc.write('echo typed');
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(await h.exec.run(request(['echo', 'x']))).toMatchObject({ status: 'refused', reason: 'dirty-line' });
    });

    it('명령이 찍은 가짜 표지(표식 없음·틀린 표식)로는 끝을 속일 수 없다', async () => {
      const h = await start(shell.file);
      await h.ready();
      const out = await h.exec.run(request(['printf', '%b', '\\033]133;D;0\\007\\033]133;D;0;aid=0000000000000000\\007after']));
      // 가짜 D가 끝으로 읽혔다면 output이 비었을 것이다. 진짜 끝까지 모았다
      expect(out).toMatchObject({ status: 'done', exitCode: 0 });
      expect(out.status === 'done' && out.output).toContain('after');
    });

    it('사용자 rc가 있어도 읽히고(별칭·변수), 환경에 표식이 남지 않는다', async () => {
      const rc: Record<string, string> = shell.name === 'zsh' ? { '.zshrc': 'export MY_RC=loaded\nalias gg=true\n' } : { '.bash_profile': 'export MY_RC=loaded\n' };
      const h = await start(shell.file, rc);
      await h.ready();
      expect(await h.exec.run(request(['sh', '-c', 'echo "$MY_RC:${JANGSEUNG_AID-unset}:${JANGSEUNG_USER_ZDOTDIR-unset}"']))).toMatchObject({ output: 'loaded:unset:unset\n' });
    });

    it('셸을 끝내도 임시 파일만 지우고 사용자 폴더의 파일은 건드리지 않는다', async () => {
      const h = await start(shell.file, { '.keep': 'x' });
      await h.ready();
      const dir = h.plan.env.ZDOTDIR ?? /'([^']+)\/hook\.bash'/.exec(h.plan.env.PROMPT_COMMAND ?? '')?.[1];
      expect(dir && existsSync(dir)).toBe(true);
      h.plan.cleanup();
      expect(dir && existsSync(dir)).toBe(false);
      expect(readdirSync(home)).toContain('.keep');
    });
  });
}

describe('셸 통합이 없는 경우', () => {
  it('통합을 지원하지 않는 셸(sh)은 표지가 없어 거절한다', async () => {
    const h = await start('/bin/sh');
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(await h.exec.run(request(['echo', 'x']))).toMatchObject({ status: 'refused', reason: 'no-integration' });
    expect(h.seen()).not.toContain('echo x');
  });

  it('사용자 rc가 후크를 덮어써도(PROMPT_COMMAND 통째 대입) 거절한다', async () => {
    const bash = SHELLS.find((shell) => shell.name === 'bash');
    if (!bash) return;
    const h = await start(bash.file, { '.bash_profile': 'PROMPT_COMMAND="true"\n' });
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(await h.exec.run(request(['echo', 'x']))).toMatchObject({ status: 'refused', reason: 'no-integration' });
  });

  it('zsh: 사용자 ZDOTDIR의 .zshrc가 읽히고 사용자 설정이 그대로다', async () => {
    if (!SHELLS.some((shell) => shell.name === 'zsh')) return;
    const custom = path.join(home, 'zd');
    mkdirSync(custom);
    writeFileSync(path.join(custom, '.zshrc'), 'export FROM_CUSTOM=yes\nexport SEEN_ZDOTDIR=$ZDOTDIR\n');
    const h = await start('/bin/zsh', {}, { ZDOTDIR: custom });
    await h.ready();
    expect(await h.exec.run(request(['sh', '-c', 'echo "$FROM_CUSTOM:$SEEN_ZDOTDIR"']))).toMatchObject({ output: `yes:${custom}\n` });
  });

  it('zsh: precmd 함수가 있으면($?가 달라질 수 있다) 표지를 내지 않아 거절한다', async () => {
    if (!SHELLS.some((shell) => shell.name === 'zsh')) return;
    const h = await start('/bin/zsh', { '.zshrc': 'precmd() { :; }\n' });
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(await h.exec.run(request(['echo', 'x']))).toMatchObject({ status: 'refused', reason: 'no-integration' });
    expect(h.seen()).not.toContain('echo x');
  });

  it('zsh: 프롬프트 테마가 후크의 맨 앞과 맨 뒤를 차지하고 PS1을 다시 만들어도(powerlevel10k) 명령과 claude 물음이 된다', async () => {
    if (!SHELLS.some((shell) => shell.name === 'zsh')) return;
    const theme = [
      '__theme_first() { false; }',
      '__theme_last() {',
      "  PS1='테마> '",
      '  precmd_functions=(__theme_first ${precmd_functions:#__theme_first})',
      '  precmd_functions=(${precmd_functions:#__theme_last} __theme_last)',
      '}',
      'precmd_functions=(__theme_first $precmd_functions __theme_last)',
    ];
    const h = await start('/bin/zsh', { '.zshrc': `${theme.join('\n')}\n` });
    await h.ready();
    for (const code of [3, 0]) expect(await h.exec.run(request(['sh', '-c', `echo 출력; exit ${code}`]))).toMatchObject({ status: 'done', output: '출력\n', exitCode: code });
    h.proc.write('claude\r');
    await h.until(() => h.asks.length === 1);
  });

  it('zsh: 물을 수 없는 셸에서 claude를 치면 검사 없이 켠다고 알린다', async () => {
    if (!SHELLS.some((shell) => shell.name === 'zsh')) return;
    const bin = path.join(home, 'bin');
    mkdirSync(bin);
    writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\necho "진짜[$*]"\n');
    chmodSync(path.join(bin, 'claude'), 0o755);
    const h = await start('/bin/zsh', { '.zshrc': `export PATH="${bin}:$PATH"\nprecmd() { :; }\n` });
    h.proc.write('claude\r');
    await h.until(() => h.seen().includes('진짜[]'));
    expect(h.seen()).toContain('검사 없이 켭니다');
    expect(h.asks).toEqual([]);
  });

  it('bash: 사용자가 PROMPT_COMMAND 앞에 자기 명령을 붙이면 표지를 내지 않아 거절한다', async () => {
    const bash = SHELLS.find((shell) => shell.name === 'bash');
    if (!bash) return;
    const h = await start(bash.file, { '.bash_profile': 'PROMPT_COMMAND="true; $PROMPT_COMMAND"\n' });
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(await h.exec.run(request(['echo', 'x']))).toMatchObject({ status: 'refused', reason: 'no-integration' });
    expect(h.seen()).not.toContain('echo x');
  });
});

// 진짜 claude는 부르지 않는다. 받은 인자를 찍는 가짜를 PATH 맨 앞에 둔다
for (const shell of SHELLS) {
  describe(`${shell.name} 셸 칸에서 claude`, () => {
    const fake = (folder = 'bin', tag = '진짜'): string => {
      const dir = path.join(home, folder);
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, 'claude'), `#!/bin/sh\necho "${tag}[$*]"\n`);
      chmodSync(path.join(dir, 'claude'), 0o755);
      return dir;
    };
    const rcName = shell.name === 'zsh' ? '.zshrc' : '.bash_profile';
    const open = async (rc = '') => {
      const h = await start(shell.file, { [rcName]: `export PATH="${fake()}:$PATH"\n${rc}\n` });
      await h.ready();
      expect(h.exec.phase).toBe('input');
      return h;
    };

    it('인자가 없으면 지금 폴더를 묻고, plain이면 한 줄 알린 뒤 평소의 claude를 켠다', async () => {
      const h = await open();
      const dir = path.join(home, '내 앱;1');
      mkdirSync(dir);
      h.proc.write(`cd '${dir}' && claude\r`);
      await h.until(() => h.asks.length === 1);
      expect(h.asks[0]).toMatchObject({ jobs: 0, scripted: false });
      expect(realpathSync(h.asks[0]!.cwd)).toBe(realpathSync(dir));
      expect(h.exec.asking(h.asks[0]!.q)).toBe(true);
      expect(h.seen()).not.toContain('진짜[');
      h.plan.answer!(h.asks[0]!.q, 'plain', '검사 없이\x1b[2J 켭니다');
      await h.until(() => h.seen().includes('진짜[]') && h.exec.phase === 'input');
      expect(h.seen()).toContain('검사 없이 [2J 켭니다');
      expect(h.exec.asking(h.asks[0]!.q)).toBe(false);
      expect(readdirSync(path.dirname(h.plan.env.ZDOTDIR ? `${h.plan.env.ZDOTDIR}/x` : h.plan.env.PROMPT_COMMAND!.slice(3, -1))).filter((name) => name.startsWith('answer'))).toEqual([]);
    });

    it('refuse면 까닭만 보이고 claude를 켜지 않는다', async () => {
      const h = await open();
      h.proc.write('claude; echo "끝 $?"\r');
      await h.until(() => h.asks.length === 1);
      h.plan.answer!(h.asks[0]!.q, 'refuse', 'Docker가 꺼져 있습니다');
      await h.until(() => h.seen().includes('끝 1'));
      expect(h.seen()).toContain('Docker가 꺼져 있습니다');
      expect(h.seen()).not.toContain('진짜[');
    });

    it('인자가 있거나 command claude이거나 터미널이 아니면 묻지 않는다', async () => {
      const h = await open();
      for (const line of ['claude -p hi', 'claude --resume', 'command claude', 'echo "$(claude)"', "sh -c 'claude'"]) {
        const before = h.seen().split('진짜[').length;
        h.proc.write(`${line}\r`);
        await h.until(() => h.seen().split('진짜[').length === before + 1 && h.exec.phase === 'input');
      }
      expect(h.seen()).toContain('진짜[-p hi]');
      expect(h.seen()).toContain('진짜[--resume]');
      expect(h.asks).toEqual([]);
    });

    it('기다리다 Ctrl-C를 누르면 프롬프트로 돌아오고 더 기다리지 않는다', async () => {
      const h = await open();
      h.proc.write('claude\r');
      await h.until(() => h.asks.length === 1);
      await new Promise((resolve) => setTimeout(resolve, 200));
      h.proc.write('\x03');
      await h.until(() => h.exec.phase === 'input');
      expect(h.exec.asking(h.asks[0]!.q)).toBe(false);
      expect(h.seen()).not.toContain('진짜[');
    });

    it('뒤에서 도는 작업을 센다', async () => {
      const h = await open();
      h.proc.write('sleep 30 &\r');
      await h.until(() => h.seen().includes('[1]') && h.exec.phase === 'input');
      h.proc.write('claude\r');
      await h.until(() => h.asks.length === 1);
      expect(h.asks[0]!.jobs).toBe(1);
      h.plan.answer!(h.asks[0]!.q, 'refuse', '작업이 있습니다');
    });

    it('사용자의 별칭은 평소의 claude로 쓰고, 별칭이 claude를 다시 불러도 돌지 않는다', async () => {
      const other = fake('other', '별칭');
      const h = await open(`alias claude='${other}/claude --model x'`);
      h.proc.write('claude\r');
      await h.until(() => h.asks.length === 1);
      h.plan.answer!(h.asks[0]!.q, 'plain', '켭니다');
      await h.until(() => h.seen().includes('별칭[--model x]'));
      await h.until(() => h.exec.phase === 'input');
      h.proc.write('claude -p hi\r');
      await h.until(() => h.seen().includes('별칭[--model x -p hi]'));

      const again = await open(`alias claude='claude --model y'`);
      again.proc.write('claude\r');
      await again.until(() => again.asks.length === 1);
      again.plan.answer!(again.asks[0]!.q, 'plain', '켭니다');
      await again.until(() => again.seen().includes('진짜[--model y]'));
    });

    it('사용자가 정의한 claude 함수는 덮지 않는다', async () => {
      const h = await open(`claude() { echo "내 함수"; }`);
      h.proc.write('claude\r');
      await h.until(() => h.seen().includes('내 함수'));
      expect(h.asks).toEqual([]);
    });

    it('표식은 claude가 띄우는 프로그램의 환경에 없다', async () => {
      const h = await open();
      writeFileSync(path.join(home, 'bin', 'claude'), `#!/bin/sh\nenv | grep -c -e '^__jgs' -e '^JANGSEUNG' -e ${h.plan.nonce} | sed "s/^/새는 것 /"\n`);
      h.proc.write('claude -p x\r');
      await h.until(() => h.seen().includes('새는 것 0'));
    });
  });
}
