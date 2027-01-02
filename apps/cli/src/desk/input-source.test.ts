/**
 * 앞글쇠 동안 입력 소스를 영문으로 바꾸는 설정. 입력 소스는 모두 가짜다: 시험이 사람의 입력 소스를 바꾸지 않는다
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadDeskConfig, saveDeskConfig, type DeskConfig } from './config';
import { DeskApp, type DeskAppOptions, type DeskClient, type DeskIo, type SettingsHost } from './desk';
import { PrefixInputSource, systemInputSources, type InputSources } from './input-source';
import type { DeskItem } from './types';

const HANGUL = 'com.apple.inputmethod.Korean.2SetKorean';
const ABC = 'com.apple.keylayout.ABC';

class FakeSources implements InputSources {
  now = HANGUL;
  /** 고른 차례. 읽기는 적지 않는다 */
  picked: string[] = [];
  failing?: 'current' | 'select';
  /** 바꿔도 읽는 값이 따라오지 않는다 */
  stale = false;
  current() {
    if (this.failing === 'current') throw new Error('읽지 못함');
    return this.now;
  }
  ascii() {
    return this.now === HANGUL || this.now === 'jp' ? ABC : this.now;
  }
  select(id: string) {
    if (this.failing === 'select') throw new Error('바꾸지 못함');
    this.picked.push(id);
    if (!this.stale) this.now = id;
  }
}

describe('앞글쇠 동안의 입력 소스', () => {
  let sources: FakeSources;
  let source: PrefixInputSource;
  beforeEach(() => {
    sources = new FakeSources();
    source = new PrefixInputSource(sources);
  });

  it('기다리기 시작하면 영문, 끝나면 되돌린다. 같은 상태로 여러 번 불러도 한 번만 한다', () => {
    source.sync(false);
    source.sync(true);
    source.sync(true);
    expect(sources.picked).toEqual([ABC]);
    source.sync(false);
    source.sync(false);
    expect(sources.picked).toEqual([ABC, HANGUL]);
  });

  it('이미 영문을 칠 수 있는 입력 소스면 건드리지 않는다', () => {
    sources.now = 'com.apple.keylayout.Dvorak';
    source.sync(true);
    source.sync(false);
    expect(sources.picked).toEqual([]);
  });

  it('그사이 사람이 다른 입력 소스를 골랐으면 덮지 않고, 다음 앞글쇠는 그것에서 시작한다', () => {
    source.sync(true);
    sources.now = 'jp';
    source.sync(false);
    expect(sources.now).toBe('jp');
    source.sync(true);
    source.sync(false);
    expect(sources.picked).toEqual([ABC, ABC, 'jp']);
  });

  it('기다리는 동안 사람이 바꾼 것을 다음 글쇠에서 다시 영문으로 돌리지 않는다', () => {
    source.sync(true);
    sources.now = 'jp';
    source.sync(true);
    expect(sources.picked).toEqual([ABC]);
  });

  it('바꾼 것이 아직 읽히지 않아도 되돌린다(영문에 갇히지 않는다)', () => {
    sources.stale = true;
    source.sync(true);
    source.sync(false);
    expect(sources.picked).toEqual([ABC, HANGUL]);
  });

  it('바꾸지 못했으면 되돌릴 것도 없다', () => {
    sources.failing = 'select';
    expect(() => source.sync(true)).toThrow('바꾸지 못함');
    sources.failing = undefined;
    source.sync(false);
    expect(sources.picked).toEqual([]);
  });
});

describe('이 컴퓨터의 입력 소스', () => {
  it('macOS가 아니거나 SSH 너머면 까닭을 적어 던진다', async () => {
    await expect(systemInputSources({}, 'linux')).rejects.toThrow('macOS에서만');
    await expect(systemInputSources({ SSH_CONNECTION: '10.0.0.1 1 10.0.0.2 22' }, 'darwin')).rejects.toThrow('SSH');
  });
});

class FakeIo implements DeskIo {
  out: string[] = [];
  #input: (chunk: string) => void = () => {};
  restore: () => void = () => {};
  stop: (code: number) => void = () => {};
  write(data: string) {
    this.out.push(data);
  }
  size() {
    return { cols: 120, rows: 30 };
  }
  onInput(listener: (chunk: string) => void) {
    this.#input = listener;
  }
  onResize() {}
  setRaw() {}
  guard(restore: () => void, stop: (code: number) => void) {
    this.restore = restore;
    this.stop = stop;
  }
  type(chunk: string) {
    this.#input(chunk);
  }
}

const item = (id: string): DeskItem => ({ kind: 'session', id, title: id, projectName: 'shop', state: 'idle', backend: 'claude-code', lastActivityAt: new Date().toISOString() });

const client = {
  agents: async () => ({ items: [item('a'), item('b')] }),
  projects: async () => [],
  accounts: async () => [],
  rules: async () => ({ rules: { rules: [] }, allowed: [], defaultBackend: 'claude-code' }),
  open: async () => {},
  resize: async () => {},
  input: async () => {},
  stream: (_ids: readonly string[], _on: unknown, signal: AbortSignal) => new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve())),
} as unknown as DeskClient;

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

describe('desk', () => {
  let dir: string;
  let io: FakeIo;
  let sources: FakeSources;
  let opened: number;
  let done: Promise<number>;
  let app: DeskApp;

  async function start(options: DeskAppOptions = {}, open: () => Promise<InputSources> = async () => sources): Promise<void> {
    const settings = { client, loadConfig: () => loadDeskConfig(dir).config, saveConfig: (patch: DeskConfig) => saveDeskConfig(dir, patch), spriteFiles: () => [], readSprite: () => undefined } as unknown as SettingsHost;
    app = new DeskApp(client, [item('a'), item('b')], io, {
      prefixAscii: true,
      settings,
      inputSources: () => {
        opened += 1;
        return open();
      },
      ...options,
    });
    done = app.run();
    await settle();
  }

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'desk-input-source-'));
    io = new FakeIo();
    sources = new FakeSources();
    opened = 0;
  });

  afterEach(async () => {
    io.stop(0);
    await done;
    rmSync(dir, { recursive: true, force: true });
  });

  it('앞글쇠를 누르면 영문, 명령 하나가 끝나면 한글이다', async () => {
    await start();
    expect(sources.picked).toEqual([]);
    io.type('\x02');
    expect(sources.now).toBe(ABC);
    io.type('s');
    expect(sources.now).toBe(HANGUL);
  });

  it('사이드바를 고르는 동안은 영문이고, 끝나면 되돌린다', async () => {
    await start();
    io.type('\x02');
    io.type('\x1b[B');
    io.type('\x1b[A');
    expect(sources.picked).toEqual([ABC]);
    io.type('s');
    expect(sources.picked).toEqual([ABC, HANGUL]);
  });

  it('앞글쇠를 화면이 받는 곳(설정)에서도 같다', async () => {
    await start();
    io.type('\x02g');
    expect(sources.picked).toEqual([]);
    io.type('\x02');
    expect(sources.now).toBe(ABC);
    io.type('\x1b[B');
    expect(sources.now).toBe(HANGUL);
  });

  it('기본은 꺼짐이고, 꺼져 있으면 입력 소스를 열지도 않는다', async () => {
    await start({ prefixAscii: undefined });
    io.type('\x02');
    io.type('s');
    expect(opened).toBe(0);
    expect(sources.picked).toEqual([]);
  });

  it('앞글쇠를 누른 채 신호로 끝나거나(stop) 오류로 끝나도(restore) 되돌리고, 끝난 뒤에는 바꾸지 않는다', async () => {
    for (const end of [() => io.stop(0), () => io.restore()]) {
      io = new FakeIo();
      sources = new FakeSources();
      await start();
      io.type('\x02');
      expect(sources.now).toBe(ABC);
      end();
      expect(sources.picked).toEqual([ABC, HANGUL]);
      io.type('\x02');
      expect(sources.picked).toEqual([ABC, HANGUL]);
    }
  });

  it('여는 동안 desk가 끝나거나 설정을 끄면 쓰지 않는다', async () => {
    let ready: (value: InputSources) => void = () => {};
    const slow = () => new Promise<InputSources>((resolve) => (ready = resolve));
    await start({}, slow);
    io.stop(0);
    ready(sources);
    await settle();
    io.type('\x02');
    expect(sources.picked).toEqual([]);

    io = new FakeIo();
    saveDeskConfig(dir, { prefixAscii: true });
    await start({}, slow);
    io.type('\x02g\t\t\t');
    for (let n = 0; n < 9; n++) io.type('\x1b[B');
    io.type('\r');
    ready(sources);
    await settle();
    io.type('\x02');
    expect(sources.picked).toEqual([]);
  });

  it('q로 나가면 되돌린 뒤에 끝난다', async () => {
    await start();
    io.type('\x02');
    io.type('q');
    await expect(done).resolves.toBe(0);
    expect(sources.picked).toEqual([ABC, HANGUL]);
  });

  it('열지 못하면 까닭을 한 번 알리고 글쇠는 그대로 듣는다', async () => {
    await start({ warnings: ['theme이 틀렸습니다'] }, async () => {
      throw new Error('모듈이 없습니다');
    });
    expect(app.state.message).toContain('theme이 틀렸습니다');
    expect(app.state.message).toContain('앞글쇠 동안 영문으로 바꾸기를 껐습니다: 모듈이 없습니다');
    io.type('\x02');
    io.type('s');
    expect(app.state.sidebarHidden).toBe(true);
    expect(app.state.message).toBeUndefined();
    expect(opened).toBe(1);
  });

  it('쓰는 중에 실패하면 한 번 알리고 더 부르지 않는다', async () => {
    await start();
    sources.failing = 'current';
    io.type('\x02');
    expect(app.state.message).toContain('읽지 못함');
    io.type('s');
    sources.failing = undefined;
    io.type('\x02');
    io.type('s');
    expect(sources.picked).toEqual([]);
    expect(app.state.message).toBeUndefined();
  });

  it('끝낼 때 되돌리지 못하면 터미널로 돌아간 뒤에 보일 글로 남긴다', async () => {
    await start();
    io.type('\x02');
    sources.failing = 'select';
    io.stop(0);
    expect(app.exitWarning).toContain('바꾸지 못함');
  });

  it('설정 화면에서 켜고 끄면 desk.json에 남고 바로 듣는다', async () => {
    await start({ prefixAscii: false });
    io.type('\x02g\t\t\t');
    for (let n = 0; n < 9; n++) io.type('\x1b[B');
    io.type('\r');
    await settle();
    expect(JSON.parse(readFileSync(path.join(dir, 'desk.json'), 'utf8'))).toEqual({ prefixAscii: true });
    expect(app.state.settings?.note).toContain('바로 적용');
    io.type('\x02');
    expect(sources.now).toBe(ABC);
    io.type('\x1b[A');
    io.type('\x1b[B');
    io.type('\r');
    expect(loadDeskConfig(dir).config.prefixAscii).toBe(false);
    sources.picked = [];
    io.type('\x02');
    expect(sources.picked).toEqual([]);
  });

  it('설정 화면에서 켰는데 쓸 수 없으면 그 화면에 까닭을 보인다', async () => {
    await start({ prefixAscii: false }, () => systemInputSources({}, 'linux'));
    io.type('\x02g\t\t\t');
    for (let n = 0; n < 9; n++) io.type('\x1b[B');
    io.type('\r');
    await settle();
    expect(app.state.settings?.note).toContain('macOS에서만');
  });
});
