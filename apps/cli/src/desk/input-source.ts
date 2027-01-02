/**
 * 앞글쇠 동안 macOS 입력 소스를 영문으로 바꿨다가 되돌린다(desk.json의 prefixAscii, 기본 꺼짐, ADR-384).
 * desk는 늘 화면을 띄운 컴퓨터에서 돌므로(--url로 원격 스튜디오에 붙어도 같다) 바뀌는 것은 사람 앞의 입력 소스다.
 */

/** 입력 소스를 읽고 바꾸는 곳. 못 하면 던진다(시험에서는 가짜를 넣는다) */
export interface InputSources {
  current(): string;
  /** 영문을 칠 수 있는 입력 소스. 지금 것이 그러면 지금 것이다 */
  ascii(): string;
  select(id: string): void;
}

/** 이 컴퓨터의 입력 소스. 쓸 수 없으면 까닭을 적어 던진다 */
export async function systemInputSources(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): Promise<InputSources> {
  if (platform !== 'darwin') throw new Error('macOS에서만 됩니다');
  // SSH 너머에서 도는 desk가 바꾸는 것은 그 컴퓨터의 입력 소스다. 사람이 글쇠를 치는 컴퓨터가 아니다
  if (env.SSH_CONNECTION) throw new Error('SSH로 들어온 터미널에서는 글쇠를 치는 컴퓨터의 입력 소스에 닿지 못합니다');
  const { asciiInputSource, currentInputSource, selectInputSource } = await import('@jangseung/sandbox/input-source');
  const sources: InputSources = { current: currentInputSource, ascii: asciiInputSource, select: selectInputSource };
  // 못 읽으면 앞글쇠를 누를 때가 아니라 지금 알린다. 첫 호출은 Carbon을 여느라 느려서 여기서 치른다
  sources.current();
  sources.ascii();
  return sources;
}

/** 앞글쇠 상태를 따라 입력 소스를 바꾸고 되돌린다. 입력 소스를 다루다 실패하면 그대로 던진다 */
export class PrefixInputSource {
  readonly #sources: InputSources;
  /** 영문으로 바꿔 둔 동안 있다. from은 되돌릴 것, to는 바꿔 둔 것 */
  #held: { from: string; to: string } | undefined;

  constructor(sources: InputSources) {
    this.#sources = sources;
  }

  /** 앞글쇠를 기다리는 중이면 영문으로, 아니면 되돌린다. 같은 상태로 여러 번 불러도 한 번만 한다 */
  sync(waiting: boolean): void {
    if (waiting) this.#hold();
    else this.release();
  }

  #hold(): void {
    if (this.#held) return;
    const from = this.#sources.current();
    const to = this.#sources.ascii();
    if (from === to) return;
    this.#sources.select(to);
    this.#held = { from, to };
  }

  /** 바꿔 둔 것이 있으면 되돌린다. 그사이 사람이 다른 입력 소스를 골랐으면 그것을 둔다 */
  release(): void {
    const held = this.#held;
    if (!held) return;
    this.#held = undefined;
    const now = this.#sources.current();
    // from으로 읽히면 이미 돌아왔거나 바꾼 것이 아직 읽히지 않는 것이다. 어느 쪽이든 from을 고르면 맞다
    if (now === held.to || now === held.from) this.#sources.select(held.from);
  }
}
