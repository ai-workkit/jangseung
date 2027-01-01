import { describe, expect, it } from 'vitest';
import { PaneTerminal } from './pane';

const capture = (pane: PaneTerminal) => new Promise<string>((resolve) => pane.capture(resolve));

/** 화면 한 벌을 떠 새 해석기에 옮긴다 */
async function copied(from: PaneTerminal): Promise<PaneTerminal> {
  const to = new PaneTerminal(from.cols, from.rows);
  await to.write('지워질 글');
  await to.write(await capture(from));
  return to;
}

function same(a: PaneTerminal, b: PaneTerminal): void {
  expect(b.lines()).toEqual(a.lines());
  expect(b.plainText()).toEqual(a.plainText());
  expect(b.cursor()).toEqual(a.cursor());
  expect(b.modes()).toEqual(a.modes());
}

describe('화면 한 벌 뜨기', () => {
  it('지난 줄, 색, 한글, 커서 자리, 모드를 그대로 옮긴다', async () => {
    const pane = new PaneTerminal(20, 5);
    for (let at = 0; at < 30; at++) await pane.write(`\x1b[3${at % 8}m줄 ${at}\x1b[0m\r\n`);
    await pane.write('\x1b[48;2;1;2;3m바탕  \x1b[0m 끝\x1b[?2004h\x1b[?1h\x1b[?1002h\x1b[?1006h\x1b[?25l\x1b[2;4H');
    same(pane, await copied(pane));
  });

  it('폭을 넘겨 이어진 줄은 옮긴 뒤 폭을 넓혀도 한 줄로 흐른다', async () => {
    const pane = new PaneTerminal(10, 6);
    await pane.write('가나다라마바사아자차카타\r\n0123456789\r\nabc');
    const to = await copied(pane);
    same(pane, to);
    pane.resize(40, 6);
    to.resize(40, 6);
    same(pane, to);
    expect(to.plainText().lines).toContain('가나다라마바사아자차카타');
  });

  it.each([
    ['빈칸에서 넘어간 줄', '012345678 이어서'],
    ['전각 글자가 끝 칸에 못 들어가 넘어간 줄', 'a가나다라마바사'],
  ])('%s도 글자가 당겨지거나 빈칸이 늘지 않는다', async (_, text) => {
    const pane = new PaneTerminal(10, 6);
    await pane.write(text);
    const to = await copied(pane);
    same(pane, to);
    for (const each of [pane, to]) each.resize(40, 6);
    same(pane, to);
    expect(to.plainText().lines).toContain(text);
  });

  it('옮긴 뒤 폭을 좁혀도 줄 끝의 빈칸이 새 줄로 밀리지 않는다', async () => {
    const pane = new PaneTerminal(30, 4);
    await pane.write('하나\r\n둘\r\n셋');
    const to = await copied(pane);
    for (const each of [pane, to]) each.resize(10, 4);
    same(pane, to);
  });

  it('대체 화면에서 떠도 나가면 일반 화면이 제자리에 있다', async () => {
    const pane = new PaneTerminal(20, 5);
    await pane.write('첫 줄\r\n$ vim\x1b[?1049h\x1b[H\x1b[7m편집기\x1b[0m\x1b[4;3H');
    const to = await copied(pane);
    same(pane, to);
    for (const each of [pane, to]) await each.write('\x1b[?1049l!');
    same(pane, to);
  });

  it('앞서 넣은 출력까지만 담고 뒤에 넣은 것은 담지 않는다', async () => {
    const pane = new PaneTerminal(20, 5);
    void pane.write('앞');
    const got = capture(pane);
    void pane.write('뒤');
    expect(await got).toContain('앞');
    expect(await got).not.toContain('뒤');
  });
});
