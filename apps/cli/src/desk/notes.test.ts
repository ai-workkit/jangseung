/** 메모 저장소와 `jangseung notes`(#1982) */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { notes } from '../commands/notes';
import { redactCredentialShapes } from '@jangseung/sandbox/credential-shapes';
import { createNoteRedactor, createNoteStore, listNotes, MAX_NOTE_BYTES, noteIssueText, readNote, type NewDeskNote } from './notes';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function temp(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'desk-notes-store-'));
  dirs.push(dir);
  return dir;
}

const note = (patch: Partial<NewDeskNote> = {}): NewDeskNote => ({
  version: 1,
  createdAt: '2026-12-30T01:02:03.000Z',
  text: '칸 머리가 겹친다',
  jangseung: '0.6.0',
  terminal: { cols: 120, rows: 30 },
  screen: '칸 화면(1칸)',
  session: { id: 'a', title: '@someone 주문 `고침`', project: 'shop', state: 'idle', status: 'CLI 대기', gate: { state: 'failed', checkpoints: 2, label: '실패' } },
  screenText: ['jangseung desk', '```', 'code'],
  ...patch,
});

function run(args: string[], config: string) {
  const out: string[] = [];
  const err: string[] = [];
  const code = notes(args, { env: { HOME: config, XDG_CONFIG_HOME: config }, out: (line) => out.push(line), err: (line) => err.push(line) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

describe('메모 저장소', () => {
  it('폴더는 0700, 파일은 0600으로 남기고 다시 읽는다', () => {
    const config = path.join(temp(), 'jangseung');
    const store = createNoteStore(config);
    const before = process.umask(0);
    let id: string;
    try {
      id = store.save(note());
    } finally {
      process.umask(before);
    }
    const dir = path.join(config, 'desk-notes');
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(path.join(dir, `${id}.json`)).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir)).toEqual([`${id}.json`]);
    expect(readNote(config, id)).toMatchObject({ id, text: '칸 머리가 겹친다' });
  });

  it('넓게 열린 폴더는 다시 0700으로 좁히고, 폴더가 링크면 쓰지 않는다', () => {
    const config = temp();
    mkdirSync(path.join(config, 'desk-notes'), { mode: 0o755 });
    createNoteStore(config).save(note());
    expect(statSync(path.join(config, 'desk-notes')).mode & 0o777).toBe(0o700);

    const linked = temp();
    const elsewhere = temp();
    symlinkSync(elsewhere, path.join(linked, 'desk-notes'));
    expect(() => createNoteStore(linked).save(note())).toThrow();
    expect(readdirSync(elsewhere)).toEqual([]);
  });

  it('권한이 넓은 파일, 링크, 상한을 넘는 파일은 읽지 않는다', () => {
    const config = temp();
    const id = createNoteStore(config).save(note());
    const file = path.join(config, 'desk-notes', `${id}.json`);
    chmodSync(file, 0o644);
    expect(() => readNote(config, id)).toThrow('권한');
    chmodSync(file, 0o600);
    const linkId = '20261230-000000-aaaaaa';
    symlinkSync(file, path.join(config, 'desk-notes', `${linkId}.json`));
    expect(() => readNote(config, linkId)).toThrow();
    const bigId = '20261230-000000-bbbbbb';
    // 읽어서 JSON으로 풀기 전에 크기로 거른다(내용은 JSON이 아니다)
    writeFileSync(path.join(config, 'desk-notes', `${bigId}.json`), 'x'.repeat(MAX_NOTE_BYTES + 1), { mode: 0o600 });
    expect(() => readNote(config, bigId)).toThrow('너무 큽니다');
    expect(listNotes(config)).toMatchObject({ notes: [{ id }], unreadable: 2 });
  });

  it('id 꼴이 아니면 폴더 밖을 열지 않는다', () => {
    const config = temp();
    writeFileSync(path.join(config, 'secret.json'), '{}', { mode: 0o600 });
    expect(readNote(config, '../secret')).toBeUndefined();
  });
});

describe('jangseung notes', () => {
  it('없으면 남기는 법을 알리고, 읽기만 해서 폴더를 만들지 않는다', () => {
    const config = temp();
    expect(run([], config)).toMatchObject({ code: 0, out: '' });
    expect(run([], config).err).toContain('다음 b');
    expect(existsSync(path.join(config, 'jangseung'))).toBe(false);
  });

  it('새것부터 목록을 보이고 show는 이슈에 붙일 글을 낸다', () => {
    const config = temp();
    const store = createNoteStore(path.join(config, 'jangseung'));
    const old = store.save(note({ createdAt: '2026-12-29T01:00:00.000Z', text: '앞 메모' }));
    const recent = store.save(note());
    const list = run([], config).out.split('\n');
    expect(list.map((line) => line.split('  ')[0])).toEqual([recent, old]);
    expect(list[0]).toContain('칸 머리가 겹친다');

    const shown = run(['show', recent], config);
    expect(shown.code).toBe(0);
    expect(shown.out).toContain('### 본 것\n\n칸 머리가 겹친다');
    expect(shown.out).toContain("`@someone 주문 '고침'`");
    expect(shown.out).toContain('`실패 · 체크포인트 2개`');
    // 화면 글 안의 ```가 코드 울타리를 닫지 못한다
    expect(shown.out).toContain('````text\njangseung desk\n```\ncode\n````');
    expect(shown.err).toContain('올리지 않았습니다');
  });

  it('없는 id는 1, 모르는 인자는 2', () => {
    const config = temp();
    expect(run(['show', '20261230-000000-abcdef'], config).code).toBe(1);
    expect(run(['show'], config).code).toBe(2);
    expect(run(['upload'], config).code).toBe(2);
  });

  it('손댄 파일의 제어 문자는 터미널에 찍지 않는다', () => {
    const config = temp();
    const id = createNoteStore(path.join(config, 'jangseung')).save(note({ text: '\x1b]52;c;QQ==\x07글', screenText: ['\x1b[2J지움'] }));
    expect(run([], config).out + run(['show', id], config).out).not.toMatch(/\x1b|\x07/);
    expect(readFileSync(path.join(config, 'jangseung', 'desk-notes', `${id}.json`), 'utf8')).toContain('글');
    expect(noteIssueText(readNote(path.join(config, 'jangseung'), id)!)).toContain('지움');
  });
});

describe('나뉜 값의 정규화 판본(#1982)', () => {
  const KNOWN = 'Mv3xTq8nZr5kLw2pBd7sHf4jCy9g';
  const redact = createNoteRedactor({ SERVICE_API_TOKEN: KNOWN });

  it('테두리 없는 두 단과 가득 찬 줄 뒤의 들여쓰기', () => {
    expect(redact(`  ${KNOWN.slice(0, 12)}    왼쪽 옆의 설명\n  ${KNOWN.slice(12)}    다음 설명`)).toBeUndefined();
    expect(redact(`value ${KNOWN.slice(0, 12)}     ${KNOWN.slice(12)} end`)).toBeUndefined();
  });

  it('나뉜 비밀 이름의 대입', () => {
    expect(redact(`│ password = Zk4pQw9 │\n│ rT2mVx7LbN       │`)).toBeUndefined();
    expect(redact(`│ password:        │\n│ rT2mVx7LbN       │`)).toBeUndefined();
  });

  it('나뉜 인코딩 조각이 보이면 그 글을 남기지 않는다', () => {
    const encoded = Buffer.from(`user:${KNOWN}`).toString('base64');
    expect(redact(`  ${encoded.slice(0, 16)}\n     ${encoded.slice(16)}`)).toBeUndefined();
  });
});

describe('의심되면 남기지 않는다: 보안 검토 재현(#1982)', () => {
  /** 남기지 않았거나, 남겼어도 조각이 없다 */
  const gone = (out: string | undefined, ...pieces: string[]) => expect(pieces.filter((piece) => out?.includes(piece))).toEqual([]);

  it('1. 값에 , ; & )가 있어도 다른 가림이 읽을 원문을 망가뜨리지 않는다', () => {
    for (const mark of [',', ';', '&', ')']) {
      const value = `Qw8rTy2u${mark}Zx5cVb7nMm3`;
      const redact = createNoteRedactor({ SERVICE_API_TOKEN: value });
      for (const gap of [' ', '  ', '\n']) gone(redact(`password:${gap}${value}`), 'Zx5cVb7n');
    }
  });

  it('2. 빈 줄이 있고 END가 없는 개인 키는 본문이 남지 않는다', () => {
    const redact = createNoteRedactor({});
    const body = 'MIIEowIBAAKCAQEAsyntheticBodyLineOne';
    const text = `-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,00112233\n\n${body}\nsecondSyntheticBodyLineTwo`;
    gone(redact(text), body, 'secondSynthetic');
    gone(redact(text.split('\n').map((line) => `│ ${line.padEnd(50)} │`).join('\n')), body, 'secondSynthetic');
    gone(redact(`-----BEGIN RSA PRIVATE\n KEY-----\n${body}\n-----END RSA PRIVATE KEY-----`.replace('-----END RSA PRIVATE KEY-----', '')), body);
  });

  it('3. Authorization 값은 방식과 상관없이 뒷줄이 남지 않는다', () => {
    const redact = createNoteRedactor({});
    for (const head of ['Digest username=a, response=9f8e7d', 'AWS4-HMAC-SHA256 Credential=abc/2026,', 'ApiKey q1w2e3', 'Custom']) {
      gone(redact(`Authorization: ${head}\n     Zk4pQw9rT2mVx7Lb`), 'Zk4pQw9rT2mVx7Lb');
      gone(redact(`│ Authorization: ${head.padEnd(45)} │\n│ ${'Zk4pQw9rT2mVx7Lb'.padEnd(60)} │`), 'Zk4pQw9rT2mVx7Lb');
    }
  });

  it('4. 조각 경계에서 끝나고 다음 글자와 붙는 토큰', () => {
    const redact = createNoteRedactor({});
    gone(redact('  AKIAIOSFOD\n  NN7EXAMPLE\n  next'), 'NN7EXAMPLE');
    gone(redact('key AKIAIOSFODNN7EXAMPLEnext'), 'IOSFODNN7EXAMPLE');
  });
});

describe('평범한 화면 글은 버리지 않는다(#1982)', () => {
  const redact = createNoteRedactor({ HOME: '/Users/tester-home', SERVICE_API_TOKEN: 'Mv3xTq8nZr5kLw2pBd7sHf4jCy9g' });
  const screens: Record<string, string[]> = {
    '한국어 설명': ['  주문 화면을 고쳤습니다. 다음으로 테스트를 돌립니다', '  결제 모듈의 risk-assessment 와 task-management 를 봤습니다', '  were updated without problems'],
    '표와 상자': ['╭──────────────────┬───────╮', '│ 파일             │ 줄 수 │', '│ desk.ts          │  3773 │', '╰──────────────────┴───────╯', '│ > 요청을 적으세요        │'],
    '긴 경로': ['  ⎿  Read apps/studio/lib/server/session-terminal-scrollback.ts', '     ~/Developer/project/packages/sandbox/src/credential-shapes.ts', '     a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0'],
    'Claude Code 꼴': ['⏺ Bash(pnpm test)', '  ⎿  Tests  45 passed (45)', '  token: 123', '  Total tokens: 12.5k', '  Next step', '✻ Thinking… (12s · ↓ 1.2k tokens · esc to interrupt)', '  ? for shortcuts            Context left: 45%', '  Auth: 로그인 방식을 확인했습니다', '  다음 줄'],
    '가려진 값 뒤의 글': ['  Authorization: ***', '  password: ***', '  API_TOKEN=[API_TOKEN 가림]', '  done'],
    '코드': ['  const total = items.reduce((sum, item) => sum + item.price, 0);', '  tokens: number;', '  }'],
  };
  it.each(Object.entries(screens))('%s', (_name, lines) => {
    expect(redact(lines.join('\n'))).not.toBeUndefined();
  });
});

describe('의심되면 남기지 않는다: 두 번째 보안 검토 재현(#1982)', () => {
  const redact = createNoteRedactor({});
  const boxed = (...rows: string[]) => rows.map((row) => `│ ${row.padEnd(48)} │`).join('\n');
  /** 버렸거나, 남겼어도 조각이 없다 */
  const gone = (text: string, ...pieces: string[]) => {
    const out = redact(text);
    expect(pieces.filter((piece) => out?.includes(piece)), JSON.stringify(text)).toEqual([]);
  };

  it('1. 따옴표로 둘러싼 여러 낱말 값이 나뉘어도 뒷부분이 남지 않는다', () => {
    for (const quote of ['"', "'"]) {
      gone(`password: ${quote}correct horse\n  battery staple${quote}`, 'battery staple');
      gone(boxed(`password: ${quote}correct horse`, `battery staple${quote}`), 'battery staple');
      gone(`password: ${quote}correct horse\n  battery staple`, 'battery staple');
    }
    gone('"token": "첫째 낱말\n  둘째낱말"', '둘째낱말');
    gone('password: Zk4p한글\n  rT2mVx', 'rT2mVx');
  });

  it('2. 이름이나 키워드 중간에서 잘리면 구분자와 상관없이 버린다', () => {
    const cases: Array<[string, string, string]> = [
      ['pass', 'word: Zk4pQw9rT2', 'Zk4pQw9rT2'],
      ['API_KE', 'Y=Zk4pQw9rT2', 'Zk4pQw9rT2'],
      ['Autho', 'rization: Digest Zk4pQw9rT2', 'Zk4pQw9rT2'],
      ['x-api-', 'key: Zk4pQw9rT2', 'Zk4pQw9rT2'],
      ['Bear', 'er Zk4pQw9rT2mVx7Lb', 'Zk4pQw9rT2mVx7Lb'],
    ];
    for (const [first, second, secret] of cases) {
      gone(`${first}\n${second}`, secret);
      gone(`${first}\n     ${second}`, secret);
      gone(boxed(first, second), secret);
    }
  });

  it('3. 가림 표시와 사용량 수의 예외는 조각 전체와 사용량 이름에만', () => {
    gone('password: ***Zk4p\n  rT2mVx7', 'Zk4p', 'rT2mVx7');
    gone('password: [X 가림]Zk4p\n  rT2mVx7', 'rT2mVx7');
    gone('password: 12345678\n  abcdEFGH', 'abcdEFGH');
    gone('API_TOKEN: 1234\n  5678abcd', '5678abcd');
    gone('client_secret: 1234\n  Zk4pQw', 'Zk4pQw');
    gone('token: 123456\n  7890abcdef', '7890abcdef');
    gone('client_secret: 1234\n  qwertyui', 'qwertyui');
    gone('API_TOKEN: 1234\n  qwertyui', 'qwertyui');
    gone('max_tokens: 4096\n  Zk4pQw9rT2', 'Zk4pQw9rT2');
  });

  it('주소 속 계정 정보가 나뉘어도 뒷부분이 남지 않는다', () => {
    gone('postgres://admin:Zk4pQw9r\n  T2mVx7Lb@db:5432/shop', 'T2mVx7Lb');
    gone('postgres://ad\n  min:Zk4pQw9rT2mVx7Lb@db:5432/shop', 'Zk4pQw9rT2mVx7Lb');
    gone(boxed('https://ci:Zk4pQw9r', 'T2mVx7Lb@example.com/repo.git'), 'T2mVx7Lb');
  });

  it('마지막 검토: 토큰만 있는 계정 정보·특수문자·:// 앞 끊김', () => {
    gone('https://Zk4pQw9r\n  T2mVx7Lb@example.com/repo.git', 'T2mVx7Lb');
    gone('postgres://admin:Zk4p^{Qw9r}\n  T2m#Vx7Lb@db/shop', 'T2m#Vx7Lb');
    gone('postgres\n  ://Zk4pQw9rT2mVx7Lb@db/shop', 'Zk4pQw9rT2mVx7Lb');
    gone(boxed('postgres', '://admin:Zk4pQw9rT2mVx7Lb@db/shop'), 'Zk4pQw9rT2mVx7Lb');
  });

  it('마지막 검토: 이스케이프와 이어 붙은 따옴표 값', () => {
    gone('password: "ab\\"cd efgh\n  Zk4pQw9r"', 'Zk4pQw9r');
    gone("password: 'ab'\\''cd\n  Zk4pQw9r'", 'Zk4pQw9r');
    gone('password: ab"cd"Zk4p\n  Qw9rT2mV', 'Qw9rT2mV');
    gone('password: "ab""cd\n  Zk4pQw9r"', 'Zk4pQw9r');
    // 나뉘지 않은 한 줄의 이스케이프
    gone('password: "ab\\"Zk4pQw9r"', 'Zk4pQw9r');
    gone('password: "abcZk4pQw9r\\"', 'Zk4pQw9r');
  });

  it('마지막 검토: 잘린 이름은 사용량으로 보지 않고, 남은 조각을 모두 본다', () => {
    gone('API_\n  TOKEN: 1234\n  qwertyui', 'qwertyui');
    gone('max_\n  tokens: 1234\n  qwertyui', 'qwertyui');
    gone('token: 1234\n  ab\n  Zk4pQw9r', 'Zk4pQw9r');
    gone(boxed('token: 1234', 'ab', 'cd', 'Zk4pQw9r'), 'Zk4pQw9r');
  });

  it('닫힌 따옴표 값 뒤에 줄이 있으면 이어 붙은 값일 수 있어 버린다(감수하는 과잉)', () => {
    expect(redact('  password: "example value"\n  done')).toBeUndefined();
    expect(redact('  password: "example value"')).not.toBeUndefined();
  });

  it.each([
    ['Claude Code 사용량', '  token: 123\n  Total tokens: 12.5k\n  Next step'],
    ['사용량 줄', '  input tokens: 1,234\n  output tokens: 56\n  done'],
    ['max_tokens 코드', '  max_tokens: 4096,\n  stream: true,'],
    ['가려진 값 뒤의 글', '  password: ***\n  Authorization: ***'],
    ['주소만 있는 줄', '  http://localhost:3000/api\n  team@example.com\n  https://example.com:8443\n  다음 줄'],
  ])('남는다: %s', (_name, text) => {
    expect(redact(text)).not.toBeUndefined();
  });
});

describe('독립 검토의 한 줄 규칙(#1982)', () => {
  const redact = createNoteRedactor({});

  it('역슬래시로 끝나는 따옴표 값 뒤의 값도 가리고, 이스케이프한 따옴표 뒤도 가린다', () => {
    for (const text of ['password="C:\\" token="SECRETVAL9"', "password='C:\\' token='SECRETVAL9'", 'password="C:\\" token=" SECRETVAL9"']) {
      expect(redactCredentialShapes(text), text).not.toContain('SECRETVAL9');
      expect(redact(text) ?? '', text).not.toContain('SECRETVAL9');
    }
    expect(redactCredentialShapes('password="a\\"bSECRET"')).not.toContain('SECRET');
  });

  it('://로 시작하는 글의 계정 정보가 나뉘어도 뒷부분이 남지 않는다', () => {
    for (const text of ['://admin:Zk4pQw9r\n  T2mVx7Lb@db/shop', '주소:\n://Zk4pQw9r\n  T2mVx7Lb@db/shop']) {
      expect(redact(text) ?? '', text).not.toContain('T2mVx7Lb');
    }
  });

  it('npm_·glpat- 토큰', () => {
    for (const token of [`npm_${'Qz7Lm2Nx9Rt4Vb8Kc1Hd6Fs3Gj5Wp0YeAb12'}`, `glpat-${'Qz7Lm2Nx9Rt4Vb8Kc1Hd'}`]) {
      expect(redactCredentialShapes(`값 ${token} 끝`)).toBe('값 *** 끝');
      expect(redact(`${token.slice(0, 14)}\n  ${token.slice(14)}`)).toBeUndefined();
    }
  });
});

describe('겹치는 여러 줄 값과 잘린 토큰', () => {
  it('짧은 값이 긴 값의 앞부분이거나 끝이 겹쳐도 남는 조각이 없다', () => {
    const short = 'Kq2wMn8vLp\nHt5rBd3yXc';
    const long = `${short}\nJf7sGa1zEu`;
    const overlap = 'Ht5rBd3yXc\nVn4tPe6kRo';
    for (const env of [{ A_TOKEN: short, B_TOKEN: long }, { A_TOKEN: short, B_TOKEN: overlap }]) {
      const text = createNoteRedactor(env)(`앞\n${short}\n${env.B_TOKEN === long ? 'Jf7sGa1zEu' : 'Vn4tPe6kRo'}\n뒤`) ?? '';
      expect(text).not.toContain('Jf7sGa1zEu');
      expect(text).not.toContain('Vn4tPe6kRo');
      expect(text).not.toContain('Kq2wMn8vLp');
    }
  });

  it('잘려 앞부분만 남은 npm_·glpat- 토큰은 가리고, npm_ 환경 변수 이름은 남긴다', () => {
    const redact = createNoteRedactor({});
    for (const cut of [`npm_${'Qz7Lm2Nx9Rt4'}`, `glpat-${'Qz7Lm2Nx'}`]) expect(redact(`값 ${cut}…`)).toBe('값 ***…');
    for (const plain of ['npm_config_registry', 'npm_package_version', 'npm_lifecycle_event']) expect(redact(plain)).toBe(plain);
  });
});

describe('값 모양 가림의 규칙 범위', () => {
  /** 시험 값은 실행할 때 조각을 이어 만든다 */
  const body = 'aB3'.repeat(16);
  const values = [['gh', 'p_', body], ['s', 'k-', body], ['np', 'm_', body], ['glp', 'at-', body], ['gh', 'p_', body.slice(0, 9)]].map((parts) => parts.join(''));

  it('메모 글에도 같은 범위를 쓴다', () => {
    const redact = createNoteRedactor({});
    for (const value of values) {
      for (const before of ['', 'abc', '_', '7']) expect(redact(`${before}${value} end`), before).toBe(`${before}*** end`);
    }
  });
});
