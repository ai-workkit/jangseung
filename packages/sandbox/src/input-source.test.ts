/** 진짜 입력 소스는 읽기만 한다. 바꾸는 쪽(selectInputSource)은 시험을 돌리는 사람의 입력 소스를 바꾸므로 부르지 않는다 */
import { describe, expect, it } from 'vitest';
import { asciiInputSource, currentInputSource } from './input-source';

describe('macOS 입력 소스 읽기', () => {
  it.runIf(process.platform === 'darwin')('지금 입력 소스와 영문을 칠 수 있는 입력 소스의 id를 읽고, 여러 번 읽어도 바뀌지 않는다', () => {
    const before = currentInputSource();
    expect(before).toMatch(/^[\w-]+(\.[\w -]+)+$/);
    expect(asciiInputSource()).toMatch(/^[\w-]+(\.[\w -]+)+$/);
    expect(currentInputSource()).toBe(before);
  });

  it.skipIf(process.platform === 'darwin')('macOS가 아니면 까닭을 적어 던진다', () => {
    expect(() => currentInputSource()).toThrow('macOS에서만');
  });
});
