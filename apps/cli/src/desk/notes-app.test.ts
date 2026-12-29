/** desk에서 앞글쇠 b로 남기는 메모(#1982): 키, 담는 것, 가림. 저장은 가짜 저장소로 받는다 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir, userInfo } from 'node:os';
import path from 'node:path';
import { DeskApp, type DeskAppOptions, type DeskClient, type DeskIo } from './desk';
import type { DeskNote, NewDeskNote } from './notes';
import { stripAnsi } from './screen';
import type { DeskItem, DeskTerminalMessage } from './types';

const HOME = '/Users/tester-home';
/** 모양으로 아는 토큰. 앞부분(ghp_)을 뺀 몸통의 어느 조각도 남으면 안 된다 */
const BODY = 'Qz7Lm2Nx9Rt4Vb8Kc1Hd6Fs3Gj5Wp0Ye';
const TOKEN = `ghp_${BODY}`;
/** 모양이 없는 값. 환경 변수 이름으로만 비밀인 줄 안다 */
const KNOWN = 'Mv3xTq8nZr5kLw2pBd7sHf4jCy9g';

const item = (id: string, patch: Partial<DeskItem> = {}): DeskItem => ({ kind: 'session', id, title: `요청 ${id}`, projectName: 'shop', state: 'idle', backend: 'claude-code', lastActivityAt: new Date().toISOString(), ...patch });

function setup(items: DeskItem[] = [item('a')], size = { cols: 120, rows: 30 }, options: DeskAppOptions = {}) {
  const sent: Array<[string, string]> = [];
  const emits = new Map<string, (id: string, message: DeskTerminalMessage) => void>();
  const client = {
    agents: async () => ({ items }),
    projects: async () => [{ id: 'p1', name: 'shop' }],
    requirements: () => new Promise(() => {}),
    accounts: async () => [],
    rules: async () => ({ allowed: ['claude-code'], defaultBackend: 'claude-code' }),
    preview: async () => ({ backend: 'claude-code', rule: 'default' as const, matched: '' }),
    open: async () => {},
    resize: async () => {},
    input: async (id: string, data: string) => void sent.push([id, data]),
    stream: (ids: readonly string[], onMessage: (id: string, message: DeskTerminalMessage) => void, signal: AbortSignal) => {
      for (const id of ids) {
        emits.set(id, onMessage);
        onMessage(id, { kind: 'status', state: 'open' });
      }
      return new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()));
    },
  } as unknown as DeskClient;
  let input: (chunk: string) => void = () => {};
  const out: string[] = [];
  const io: DeskIo = {
    write: (data) => void out.push(data),
    size: () => size,
    onInput: (listener) => void (input = listener),
    onResize: () => {},
    setRaw: () => {},
  };
  const saved: NewDeskNote[] = [];
  const shellTmp = mkdtempSync(path.join(tmpdir(), 'desk-notes-'));
  dirs.push(shellTmp);
  const settings = { client, loadConfig: () => ({}), saveConfig: () => {}, spriteFiles: () => [], readSprite: () => undefined, openUrl: () => {} } as unknown as NonNullable<DeskAppOptions['settings']>;
  const app = new DeskApp(client, items, io, {
    shellTmp,
    settings,
    animate: false,
    notes: { store: { save: (note) => (saved.push(note), 'note-1') }, version: '9.9.9', env: { HOME, SERVICE_API_TOKEN: KNOWN } },
    ...options,
  });
  const done = app.run();
  const type = async (chunk: string) => {
    input(chunk);
    await vi.advanceTimersByTimeAsync(60);
  };
  return {
    app,
    done,
    sent,
    saved,
    type,
    screen: () => stripAnsi(out.join('')),
    async open() {
      await type('\x02\r');
    },
    async data(text: string, id = 'a') {
      emits.get(id)!(id, { kind: 'data', data: Buffer.from(text).toString('base64') });
      await vi.advanceTimersByTimeAsync(60);
    },
    async note(text = '이상함') {
      await type('\x02');
      await type('b');
      await type(text);
      await type('\r');
      expect(saved).toHaveLength(1);
      return saved[0] as DeskNote;
    },
  };
}
const dirs: string[] = [];

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** 몸통의 6글자 조각이 하나라도 남아 있는가 */
function leaks(text: string, secret: string): string | undefined {
  for (let at = 0; at + 6 <= secret.length; at++) if (text.includes(secret.slice(at, at + 6))) return secret.slice(at, at + 6);
  return undefined;
}

describe('desk 메모(#1982)', () => {
  it('앞글쇠 b 뒤에 적은 글과 Enter는 메모가 되고 세션 CLI에는 아무것도 가지 않는다', async () => {
    const ctx = setup();
    await ctx.open();
    await ctx.type('\x02');
    await ctx.type('b');
    await ctx.type('칸 머리가 겹친다');
    await ctx.type('\r');
    expect(ctx.sent).toEqual([]);
    expect(ctx.saved.map((note) => note.text)).toEqual(['칸 머리가 겹친다']);
    // 남긴 뒤의 글자는 다시 CLI로 간다
    await ctx.type('x');
    expect(ctx.sent).toEqual([['a', 'x']]);
  });

  it('붙여 넣은 글과 마우스도 CLI로 가지 않고, Esc는 남기지 않고 닫는다', async () => {
    const ctx = setup();
    await ctx.open();
    await ctx.type('\x02b');
    await ctx.type('\x1b[200~첫 줄\n둘째\x1b[201~');
    await ctx.type('\x1b[<0;60;5M\x1b[<64;60;5M');
    expect(ctx.screen()).toContain('첫 줄 둘째');
    await ctx.type('\x1b');
    expect(ctx.saved).toEqual([]);
    expect(ctx.sent).toEqual([]);
  });

  it('빈 글은 남기지 않고 입력을 둔다', async () => {
    const ctx = setup();
    await ctx.open();
    await ctx.type('\x02b');
    await ctx.type('\r');
    expect(ctx.saved).toEqual([]);
    await ctx.type('x\r');
    expect(ctx.saved).toHaveLength(1);
    expect(ctx.sent).toEqual([]);
  });

  it('시각·판·터미널 크기·화면 종류·고른 세션의 상태와 게이트·화면 글을 담는다', async () => {
    vi.setSystemTime(new Date('2026-12-30T01:02:03Z'));
    const ctx = setup([item('a', { gate: { state: 'failed', checkpoints: 2 }, attention: 'gate_failed' })]);
    await ctx.open();
    await ctx.data('hello from cli\r\n');
    const note = await ctx.note();
    expect(note).toMatchObject({
      version: 1,
      jangseung: '9.9.9',
      terminal: { cols: 120, rows: 30 },
      screen: '칸 화면(1칸)',
      session: { id: 'a', title: '요청 a', project: 'shop', state: 'idle', gate: { state: 'failed', checkpoints: 2, label: '실패' } },
    });
    expect(note.createdAt.startsWith('2026-12-30T01:02:0')).toBe(true);
    expect(note.session!.status).toBeTruthy();
    const screen = note.screenText.join('\n');
    expect(screen).toContain('jangseung desk');
    expect(screen).toContain('hello from cli');
    // 입력 줄은 화면 글이 아니다
    expect(screen).not.toContain('메모(Enter');
  });

  it('앞글쇠를 누르면 지워지는 아래 줄 알림도 담는다', async () => {
    const ctx = setup();
    await ctx.open();
    ctx.app.announce('동기화에 실패했습니다');
    await vi.advanceTimersByTimeAsync(60);
    const note = await ctx.note();
    expect(note.screenText.at(-1)).toContain('동기화에 실패했습니다');
  });

  it.each([
    ['설정', '\x02g', '설정'],
    ['세션 자세히', '\x02i', '세션 자세히'],
    ['기록', '\x02h', '기록'],
    ['요구사항', '\x02e', '요구사항·문서'],
    ['도움말', '\x02?', '도움말'],
    ['카드', '\x02w', '카드 화면'],
    ['사용량', '\x02u', '사용량'],
    ['새 요청', '\x02n', '새 요청'],
    ['이름 바꾸기', '\x02,', '이름 바꾸기'],
    ['확인', '\x02p', '확인 창'],
  ])('%s 화면을 닫지 않고 남긴다', async (_label, keys, kind) => {
    const ctx = setup();
    await ctx.open();
    await ctx.type(keys);
    const note = await ctx.note();
    expect(note.screen).toBe(kind);
    expect(ctx.sent).toEqual([]);
  });

  it('입력 화면에서 앞글쇠 다음 b가 아니면 전처럼 그 화면이 키를 받는다', async () => {
    const ctx = setup();
    await ctx.open();
    await ctx.type('\x02?');
    await ctx.type('\x02');
    await ctx.type('z');
    // 앞글쇠가 도움말을 닫고 z는 CLI로 갔다(전과 같다)
    expect(ctx.sent).toEqual([['a', 'z']]);
    expect(ctx.saved).toEqual([]);
  });

  describe('가림은 자르기 전에', () => {
    it('칸 폭에서 다음 줄로 넘어간 토큰', async () => {
      const ctx = setup();
      await ctx.open();
      // 토큰이 칸의 오른쪽 끝에 걸쳐 두 줄로 나뉜다
      for (const pad of [60, 70, 80, 85]) await ctx.data(`${'.'.repeat(pad)} ${TOKEN}\r\n`);
      const text = (await ctx.note()).screenText.join('\n');
      expect(leaks(text, BODY)).toBeUndefined();
      expect(text).toContain('***');
    });

    it('CLI가 스스로 줄을 나눈(이어짐 표시가 없는) 토큰', async () => {
      const ctx = setup([item('a')], { cols: 60, rows: 20 }, {});
      await ctx.open();
      await ctx.type('\x02s');
      // 오른쪽 끝까지 채운 뒤 직접 줄을 바꿔 잇는다
      const cols = 60;
      const first = `${'-'.repeat(cols - 14)} ${TOKEN.slice(0, 13)}`;
      await ctx.data(`${first}\r\n${TOKEN.slice(13)} end\r\n`);
      const text = (await ctx.note()).screenText.join('\n');
      expect(leaks(text, BODY)).toBeUndefined();
    });

    it('사이드바·카드·아래 줄에서 잘리는 토큰과 이름으로만 아는 비밀 값', async () => {
      const long = (secret: string) => `주문 화면의 오류 ${secret} 확인`;
      const items = [item('a', { title: long(TOKEN), reason: long(KNOWN), lastMessage: long(KNOWN), attention: 'gate_failed', gate: { state: 'failed', checkpoints: 1 } }), item('b', { title: long(KNOWN) })];
      for (const cols of [50, 64, 78, 92, 120]) {
        const ctx = setup(items, { cols, rows: 24 });
        await ctx.type('\x02w');
        await ctx.type('\x02w');
        ctx.app.announce(`알림 ${'가'.repeat(Math.max(0, cols / 2 - 12))} ${KNOWN}`);
        await vi.advanceTimersByTimeAsync(60);
        const note = await ctx.note();
        const all = JSON.stringify(note);
        expect(leaks(all, BODY), `${cols}칸`).toBeUndefined();
        expect(leaks(all, KNOWN), `${cols}칸`).toBeUndefined();
      }
    });

    it('홈 경로', async () => {
      const ctx = setup([item('a', { title: `${HOME}/work/secret-project/src/index.ts 고침` })]);
      await ctx.open();
      await ctx.data(`cwd: ${HOME}/work\r\n~/.claude/projects/-Users-tester-home-work\r\n${'.'.repeat(80)} ${HOME}/x\r\n`);
      const note = await ctx.note();
      const all = JSON.stringify(note);
      expect(all).not.toContain('tester-ho');
      expect(note.screenText.join('\n')).toContain('~/work');
    });

    it('셸 프롬프트의 사용자@컴퓨터 이름', async () => {
      const ctx = setup();
      await ctx.open();
      await ctx.data(`${userInfo().username}@${hostname().split('.')[0]} shop % \r\n`);
      const screen = (await ctx.note()).screenText.join('\n');
      expect(screen).toContain('[사용자]@[컴퓨터] shop %');
    });

    it('적은 글의 비밀값과 홈 경로도 가린다', async () => {
      const ctx = setup();
      await ctx.open();
      const note = await ctx.note(`토큰 ${TOKEN} 값 ${KNOWN} 자리 ${HOME}/a API_KEY=abcdef123456`);
      expect(leaks(note.text, BODY)).toBeUndefined();
      expect(leaks(note.text, KNOWN)).toBeUndefined();
      expect(note.text).not.toContain('tester-home');
      expect(note.text).not.toContain('abcdef123456');
      expect(note.text).toContain('~/a');
    });

    it('앞이 올라가 끝 표시만 남은 개인 키가 보이면 그 칸의 글은 남기지 않는다', async () => {
      const ctx = setup();
      await ctx.open();
      await ctx.data('MIIEvQIBADANBgkqhkiG9w0BAQEF\r\n-----END PRIVATE KEY-----\r\n');
      const note = await ctx.note();
      expect(note.screenText.join('\n')).not.toContain('MIIEvQIBADAN');
    });
  });
});

const WITHHELD = '[가리지 못해 남기지 않았습니다]';

/** 앞뒤 어느 조각이든(4글자 이상) 남아 있지 않은가. 줄바꿈 자리의 짧은 뒷조각까지 본다 */
function remains(text: string, ...pieces: string[]): string[] {
  return pieces.filter((piece) => text.includes(piece));
}

describe('CLI가 여백·테두리 안에서 나눈 값(#1982)', () => {
  // 모양이 있는 토큰을 셋으로 나눈다. 첫 조각은 접두만 걸리고 뒷조각은 모양이 없다
  const pieces = [TOKEN.slice(0, 14), TOKEN.slice(14, 26), TOKEN.slice(26)] as const;
  const knownPieces = [KNOWN.slice(0, 11), KNOWN.slice(11, 20), KNOWN.slice(20)] as const;
  const all = [BODY.slice(10, 22), BODY.slice(22), pieces[1], pieces[2], ...knownPieces];

  async function capture(data: string, size = { cols: 120, rows: 30 }) {
    const ctx = setup([item('a')], size);
    await ctx.open();
    await ctx.data(data);
    return (await ctx.note()).screenText.join('\n');
  }

  it('오른쪽 여백과 들여쓰기', async () => {
    const screen = await capture(
      `  Here is the token ${pieces[0]}\r\n     ${pieces[1]}\r\n     ${pieces[2]} done\r\n\r\n  value ${knownPieces[0]}\r\n     ${knownPieces[1]}\r\n     ${knownPieces[2]}\r\n`,
    );
    expect(remains(screen, ...all)).toEqual([]);
    expect(screen).toContain(WITHHELD);
  });

  it('테두리 상자', async () => {
    const row = (text: string) => `│ ${text.padEnd(40)} │\r\n`;
    const screen = await capture(`╭${'─'.repeat(42)}╮\r\n${row(`토큰은 ${pieces[0]}`)}${row(pieces[1])}${row(pieces[2])}${row(`비밀 ${knownPieces[0]}`)}${row(knownPieces[1])}${row(knownPieces[2])}╰${'─'.repeat(42)}╯\r\n`);
    expect(remains(screen, ...all)).toEqual([]);
    expect(screen).toContain(WITHHELD);
  });

  it('2분할: 옆 칸 경계와 같은 줄에 놓여도 조각이 남지 않는다', async () => {
    const ctx = setup([item('a'), item('b')], { cols: 120, rows: 30 });
    await ctx.open();
    await ctx.type('\x02l');
    await ctx.type('\x022');
    await ctx.type('\x02\x1b[B');
    await ctx.type('\r');
    const row = (text: string) => `│ ${text.padEnd(30)} │\r\n`;
    const boxed = `${row(pieces[0])}${row(pieces[1])}${row(pieces[2])}`;
    await ctx.data(boxed, 'a');
    await ctx.data(`  ${knownPieces[0]}\r\n  ${knownPieces[1]}\r\n  ${knownPieces[2]}\r\n`, 'b');
    const note = await ctx.note();
    const screen = note.screenText.join('\n');
    expect(note.screen).toBe('칸 화면(2칸)');
    // 두 칸 글은 각각 버리고, 화면의 나머지는 남는다
    expect(screen.split(WITHHELD).length - 1).toBe(2);
    expect(screen).toContain('jangseung desk');
    expect(remains(screen, ...all)).toEqual([]);
  });

  it('홈 경로가 여백 안에서 나뉘어도 남지 않는다', async () => {
    const screen = await capture(`  cwd /Users/test\r\n  er-home/project\r\n`);
    expect(remains(screen, 'er-home', '/Users/test')).toEqual([]);
  });

  it('평범한 글은 그대로 남는다', async () => {
    const lines = [
      '  주문 화면을 고쳤습니다. 다음으로 테스트를 돌립니다',
      '  apps/cli/src/desk/notes.ts 를 읽었습니다',
      '  the task-management and risk-assessment modules',
      '  were updated in this change without problems',
      '│ 파일            │ 줄 수 │',
      '│ desk.ts         │  3773 │',
      '  const total = items.reduce((sum, item) => sum + item.price, 0);',
      '  a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0',
      '  ok 12 passed',
    ];
    const screen = await capture(`${lines.join('\r\n')}\r\n`);
    for (const line of lines) expect(screen).toContain(line.trim());
    expect(screen).not.toContain('***');
    expect(screen).not.toContain(WITHHELD);
  });

  it('Claude Code 꼴 화면과 2분할의 평범한 글은 버리지 않는다', async () => {
    const lines = ['⏺ Bash(pnpm test)', '  ⎿  Tests  45 passed (45)', '  token: 123', '  Total tokens: 12.5k', '✻ Thinking… (↓ 1.2k tokens · esc to interrupt)', '  ? for shortcuts            Context left: 45%', '  Authorization: Bearer abcdefgh12345678'];
    const ctx = setup([item('a'), item('b')], { cols: 120, rows: 30 });
    await ctx.open();
    await ctx.type('\x02l');
    await ctx.type('\x022');
    await ctx.type('\x02\x1b[B');
    await ctx.type('\r');
    await ctx.data(`${lines.join('\r\n')}\r\n`, 'a');
    await ctx.data('  두 번째 칸의 설명\r\n', 'b');
    const screen = (await ctx.note()).screenText.join('\n');
    expect(screen).not.toContain(WITHHELD);
    expect(screen).toContain('Total tokens: ***');
    expect(screen).toContain('두 번째 칸의 설명');
    expect(screen).not.toContain('abcdefgh12345678');
  });
});

describe('시크릿 파일의 값(#1982)', () => {
  const FILE_VALUE = 'Rk9wTq3LmZv7Xc2NbYd5Hs8Jf';
  const SHORT = 'abc123';
  const dir = () => {
    const made = mkdtempSync(path.join(tmpdir(), 'desk-secrets-'));
    dirs.push(made);
    return made;
  };

  async function run(env: Record<string, string>, appRoot?: string) {
    const saved: NewDeskNote[] = [];
    const custom = setup([item('a', { title: `주문 ${FILE_VALUE}` })], { cols: 120, rows: 30 }, {
      notes: { store: { save: (note) => (saved.push(note), 'note-1') }, env: { HOME, ...env }, ...(appRoot ? { appRoot } : {}) },
    });
    await custom.open();
    await custom.data(`key ${FILE_VALUE} ${SHORT}\r\n`);
    await custom.type('\x02b');
    await custom.type(`값 ${FILE_VALUE}`);
    await custom.type('\r');
    return { saved, screen: custom.screen(), sent: custom.sent };
  }

  it.each(['JANGSEUNG_SECRETS_FILE', 'B_STUDIO_SECRETS_FILE'])('%s의 값을 가린다(짧은 값은 서버처럼 값으로 치지 않는다)', async (name) => {
    const file = path.join(dir(), 'secrets.env');
    writeFileSync(file, `# 주석\nexport PAYMENT_KEY="${FILE_VALUE}"\nPIN=${SHORT}\n`);
    const { saved } = await run({ [name]: file });
    expect(saved).toHaveLength(1);
    expect(leaks(JSON.stringify(saved[0]), FILE_VALUE)).toBeUndefined();
    expect(saved[0]!.screenText.join('\n')).toContain(SHORT);
  });

  it('상대 경로는 서버처럼 jangseung 폴더(launch) 또는 apps/studio(직접 띄움) 기준이다', async () => {
    for (const under of ['', 'apps/studio']) {
      const root = dir();
      mkdirSync(path.join(root, under), { recursive: true });
      writeFileSync(path.join(root, under, 'my-secrets.env'), `K=${FILE_VALUE}\n`);
      const { saved } = await run({ JANGSEUNG_SECRETS_FILE: 'my-secrets.env' }, root);
      expect(saved, under).toHaveLength(1);
      expect(leaks(JSON.stringify(saved[0]), FILE_VALUE), under).toBeUndefined();
    }
  });

  it.each([
    ['없는 파일', () => path.join(dir(), 'none.env')],
    ['폴더', () => dir()],
    [
      '상한을 넘는 파일',
      () => {
        const file = path.join(dir(), 'big.env');
        writeFileSync(file, `K=${'x'.repeat(1024 * 1024 + 1)}\n`);
        return file;
      },
    ],
  ])('설정돼 있는데 읽지 못하면(%s) 아무것도 저장하지 않고 알린다', async (_label, make) => {
    const { saved, screen, sent } = await run({ JANGSEUNG_SECRETS_FILE: make() });
    expect(saved).toEqual([]);
    expect(screen).toContain('JANGSEUNG_SECRETS_FILE을 읽지 못해');
    expect(sent).toEqual([]);
  });
});

describe('지난 기록과 보이는 화면(#1982, 독립 검토)', () => {
  const clean = Array.from({ length: 60 }, (_, at) => `평범한 출력 ${at}`);
  const code = ['const auth = useAuth();', 'const token = useToken();'];

  async function capture(lines: string[]) {
    const ctx = setup([item('a')], { cols: 120, rows: 30 });
    await ctx.open();
    await ctx.data(`${lines.join('\r\n')}\r\n`);
    const note = await ctx.note();
    return { screen: note.screenText.join('\n'), message: ctx.screen() };
  }

  it('화면 밖으로 올라간 코드 때문에 평범한 화면이 빠지지 않는다', async () => {
    const { screen, message } = await capture([...code, '', ...clean]);
    expect(screen).toContain('평범한 출력 59');
    expect(screen).not.toContain(WITHHELD);
    expect(message).not.toContain('화면 글');
  });

  it('빈 줄 없는 긴 기록에서도 멀리 올라간 줄은 보지 않는다', async () => {
    const { screen } = await capture([...code, ...Array.from({ length: 400 }, (_, at) => `출력 줄 ${at}`)]);
    expect(screen).toContain('출력 줄 399');
    expect(screen).not.toContain(WITHHELD);
  });

  it('화면 경계에 걸친 나뉜 값은 버린다', async () => {
    // 뒤 줄 수를 바꿔 화면 윗 경계가 두 조각 사이를 지나가게 한다
    for (let after = 18; after <= 34; after++) {
      const { screen } = await capture([...clean, '', `값 ${KNOWN.slice(0, 14)}`, `  ${KNOWN.slice(14)}`, ...Array.from({ length: after }, (_, at) => `뒤 ${at}`)]);
      expect(screen, String(after)).not.toContain(KNOWN.slice(14));
    }
    for (let after = 18; after <= 34; after++) {
      const { screen } = await capture([...clean, 'password: Zk4pQw9r', '  T2mVx7Lb', ...clean.slice(0, after)]);
      expect(screen, String(after)).not.toContain('T2mVx7Lb');
    }
  });

  it('위에서 시작한 개인 키 블록은 화면 안 본문이 남지 않는다', async () => {
    const body = Array.from({ length: 80 }, (_, at) => `MIIEsyntheticKeyBody${at}`);
    for (const lines of [
      ['-----BEGIN RSA PRIVATE KEY-----', '', ...body, '-----END RSA PRIVATE KEY-----', '끝'],
      ['-----BEGIN RSA PRIVATE KEY-----', '', ...body],
      ['-----BEGIN RSA PRIVATE', '  KEY-----', '', ...body],
    ]) {
      expect((await capture(lines)).screen).not.toContain('syntheticKeyBody');
    }
  });

  it('개인 키 블록이 줄어 위의 줄이 화면에 올라와도 그 줄을 검사한다', async () => {
    const key = ['-----BEGIN RSA PRIVATE KEY-----', ...Array.from({ length: 100 }, (_, at) => `MIIEsyntheticKeyBody${at}`), '-----END RSA PRIVATE KEY-----'];
    const { screen } = await capture(['password: Zk4pQw9r', '  T2mVx7Lb', '', ...key, '끝']);
    expect(screen).not.toContain('T2mVx7Lb');
    expect(screen).not.toContain('syntheticKeyBody');
  });

  it('화면 글을 버렸으면 저장 알림에 적는다', async () => {
    const { screen, message } = await capture([...clean, 'password: Zk4pQw9r', '  T2mVx7Lb']);
    expect(screen).toContain(WITHHELD);
    expect(message).toContain('화면 글 일부 빠짐');
  });
});

describe('칸 글: 검사하지 않은 줄은 보이지 않는다(#1982)', () => {
  /** CLI가 width 글자마다 나눈 줄 */
  const wrapped = (value: string, width: number) => Array.from({ length: Math.ceil(value.length / width) }, (_, at) => `  ${value.slice(at * width, (at + 1) * width)}`);
  const filler = (count: number) => Array.from({ length: count }, (_, at) => `평범한 줄 ${at}`);
  /** 서로 다른 토막으로 된 긴 값 */
  const long = Array.from({ length: 300 }, (_, at) => `q${String(at).padStart(3, '0')}Zx`).join('');

  async function capture(lines: string[], env: Record<string, string> = {}) {
    const saved: NewDeskNote[] = [];
    const ctx = setup([item('a')], { cols: 120, rows: 30 }, { notes: { store: { save: (note) => (saved.push(note), 'note-1') }, env: { HOME, ...env } } });
    await ctx.open();
    await ctx.data(`${lines.join('\r\n')}\r\n`);
    await ctx.type('\x02b');
    await ctx.type('메모');
    await ctx.type('\r');
    return saved[0]!.screenText.join('\n');
  }

  it('여러 줄짜리 아는 값이 줄어도 위의 줄이 검사 없이 올라오지 않는다', async () => {
    const multi = Array.from({ length: 100 }, (_, at) => `synthetic multiline ${at}`);
    const screen = await capture(['password: Zk4pQw9r', '  T2mVx7Lb', '', ...multi, '끝'], { SERVICE_API_TOKEN: multi.join('\n') });
    expect(screen).not.toContain('T2mVx7Lb');
    expect(screen).not.toContain('synthetic multiline');
  });

  it('50줄보다 긴 아는 값이 나뉘어 화면까지 이어지면 남기지 않는다', async () => {
    const screen = await capture([...filler(5), '', ...wrapped(long, 12)], { SERVICE_API_TOKEN: long });
    expect(screen).not.toContain('q299Zx');
  });

  it.each([
    ['비밀 이름 대입', `password: ${long}`],
    ['자격 증명 모양', `eyJhbGciOiJIUzI1NiJ9.${long}.c2lnbmF0dXJl`],
  ])('50줄보다 긴 값(%s)이 나뉘어 화면까지 이어지면 남기지 않는다', async (_name, value) => {
    const lines = wrapped(value, 12);
    expect(await capture([...filler(5), '', ...lines])).not.toContain(lines.at(-2)!.trim());
  });

  it('멀리서 열린 따옴표가 삼킨 글 때문에는 버리지 않는다', async () => {
    const screen = await capture(['const API_KEY: "열어 둔 따옴표', ...filler(300)]);
    expect(screen).toContain('평범한 줄 299');
    expect(screen).not.toContain(WITHHELD);
  });

  it('Bearer 가림이 줄을 줄여 올라온 줄도 검사한다', async () => {
    const bearer = Array.from({ length: 10 }, () => ['Bearer', 'abcdefgh12345678', '']).flat();
    const screen = await capture([...filler(40), '', 'password: Zk4pQw9r', '  T2mVx7Lb', '', ...bearer.slice(0, -1)]);
    expect(screen).not.toContain('T2mVx7Lb');
  });

  it('화면 위의 인증 헤더에서 이어진 줄이 화면에 있으면 남기지 않는다', async () => {
    // 뒤 줄 수를 바꿔 화면 윗 경계가 헤더와 이어진 줄 사이를 지나가게 한다
    for (let after = 18; after <= 34; after++) {
      const screen = await capture([...filler(40), 'Authorization: Digest abc,', '  Zk4pQw9rT2mVx7Lb', ...filler(after)]);
      expect(screen, String(after)).not.toContain('Zk4pQw9rT2mVx7Lb');
    }
  });

  /** 화면 윗 경계가 lines의 어디든 지나가도록 뒤 줄 수를 바꿔 가며, 남으면 안 되는 조각을 본다 */
  async function straddle(lines: string[], piece: string, env: Record<string, string> = {}) {
    for (let after = 0; after <= 34; after++) {
      expect(await capture([...filler(5), '', ...lines, ...filler(after)], env), String(after)).not.toContain(piece);
    }
  }

  it('긴 값 뒤에 따옴표가 든 글이 있어도 값이 화면에 닿으면 남기지 않는다', async () => {
    const lines = wrapped(`password: ${long}`, 12).map((line) => line.trim());
    await straddle([...lines, "it's done now"], lines.at(-2)!.trim());
  });

  it('50줄보다 긴 인증 헤더 값(방식 낱말 뒤)도 화면까지 이어지면 남기지 않는다', async () => {
    const lines = wrapped(long, 12);
    await straddle(['Authorization: Digest abc,', ...lines], lines.at(-2)!.trim());
  });

  it('비ASCII 아는 값의 URI 인코딩이 화면 경계에 걸쳐도 남기지 않는다', async () => {
    const value = '가나다라마바사아자차카타파하거너더러머버서어저처커터퍼허고노도';
    const lines = wrapped(encodeURIComponent(value), 12);
    await straddle(lines, lines.at(-2)!.trim(), { SERVICE_API_TOKEN: value });
  });

  it('아는 값이 토큰의 앞부분이어도 뒷조각이 남지 않는다(검사는 가리지 않은 원문에)', async () => {
    const screen = await capture([`값 ${TOKEN.slice(0, 24)}`, TOKEN.slice(24)], { SERVICE_API_TOKEN: TOKEN.slice(0, 24) });
    expect(screen).not.toContain(TOKEN.slice(24));
  });

  it.each([
    ['개인 키', ['-----BEGIN RSA PRIVATE KEY-----', ...filler(200), '-----END RSA PRIVATE KEY-----'], {}],
    ['여러 줄 아는 값', Array.from({ length: 200 }, (_, at) => `synthetic multiline ${at}`), { SERVICE_API_TOKEN: Array.from({ length: 200 }, (_, at) => `synthetic multiline ${at}`).join('\n') }],
  ])('긴 %s 아래의 화면 위 코드 때문에는 버리지 않는다(줄 자리가 원문과 같다)', async (_name, block, env) => {
    const screen = await capture([...block, '', 'const auth = useAuth();', 'const token = useToken();', '', ...filler(60)], env as Record<string, string>);
    expect(screen).toContain('평범한 줄 59');
    expect(screen).not.toContain(WITHHELD);
  });

  it.each([
    ['아는 값', [`값 ${KNOWN.slice(0, 14)}`, `  ${KNOWN.slice(14)}`]],
    ['코드', ['const auth = useAuth();', 'const token = useToken();']],
    ['비밀 이름 대입', ['password: Zk4pQw9r', '  T2mVx7Lb']],
  ])('화면 위에만 있는 나뉜 %s 때문에는 버리지 않는다', async (_name, head) => {
    // 빈 줄이 있든 없든 닿지 않으면 남는다
    for (const gap of [[''], []]) {
      const screen = await capture([...head, ...gap, ...filler(400)], { SERVICE_API_TOKEN: KNOWN });
      expect(screen).toContain('평범한 줄 399');
      expect(screen).not.toContain(WITHHELD);
    }
  });
});
