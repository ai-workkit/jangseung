/** 메모 저장소와 `jangseung notes`(#1982) */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { notes } from '../commands/notes';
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
    const columns = redact(`  ${KNOWN.slice(0, 12)}    왼쪽 옆의 설명\n  ${KNOWN.slice(12)}    다음 설명`)!;
    expect(columns).not.toContain(KNOWN.slice(12));
    expect(columns).toContain('왼쪽 옆의 설명');
    const full = redact(`value ${KNOWN.slice(0, 12)}     ${KNOWN.slice(12)} end`)!;
    expect(full).not.toContain(KNOWN.slice(12));
  });

  it('나뉜 비밀 이름의 대입과 Authorization 값', () => {
    const out = redact(`│ password = Zk4pQw9 │\n│ rT2mVx7LbN       │\n│ Authorization: Basic dXNlcjpw │\n│ YXNzd29yZHZhbHVl │`)!;
    for (const piece of ['Zk4pQw9', 'rT2mVx7LbN', 'dXNlcjpw', 'YXNzd29yZHZhbHVl']) expect(out).not.toContain(piece);
  });

  it('위치를 되돌릴 수 없는 인코딩 조각이 보이면 그 글을 남기지 않는다', () => {
    const encoded = Buffer.from(`user:${KNOWN}`).toString('base64');
    expect(redact(`  ${encoded.slice(0, 16)}\n     ${encoded.slice(16)}`)).toBeUndefined();
  });
});
