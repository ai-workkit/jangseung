/** macOS 입력 소스(한글·영문)를 읽고 바꾼다(crates/jangseung-io/src/input_source.rs, ADR-384). 못 하면 던진다. 메인 스레드에서만 부른다 */
import { native } from './native';

/** 지금 입력 소스의 id */
export const currentInputSource = (): string => native.inputSourceCurrent();
/** 영문을 칠 수 있는 입력 소스의 id(지금 것이 그러면 지금 것) */
export const asciiInputSource = (): string => native.inputSourceAscii();
/** 이 id의 입력 소스로 바꾼다 */
export const selectInputSource = (id: string): void => native.inputSourceSelect(id);
