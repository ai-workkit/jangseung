/**
 * 한글 입력 상태(두벌식)에서 친 명령 글쇠를 그 자리의 영문 글자로 읽는다. 명령을 기다리는 자리에서만 쓴다(keys.ts).
 * 글을 쓰는 칸, 칸의 CLI로 가는 글자, 붙여넣기에는 쓰지 않는다.
 *
 * 글쇠 하나에 대응하는 낱자모만 바꾼다. 두 글쇠가 합쳐진 것(겹모음 ㅝ, 겹받침 ㄳ, 완성 글자 두)은 풀지 않는다:
 * 터미널에는 합쳐진 결과만 오므로 ㅝ가 n 다음 j인지, 새 요청을 열고 쓴 글인지 알 수 없다. 풀면 사람이 명령으로 치지 않은 둘째 글쇠까지 나간다
 */
const LETTERS: ReadonlyMap<string, string> = new Map(
  Object.entries({
    ㅂ: 'q', ㅈ: 'w', ㄷ: 'e', ㄱ: 'r', ㅅ: 't', ㅛ: 'y', ㅕ: 'u', ㅑ: 'i', ㅐ: 'o', ㅔ: 'p',
    ㅁ: 'a', ㄴ: 's', ㅇ: 'd', ㄹ: 'f', ㅎ: 'g', ㅗ: 'h', ㅓ: 'j', ㅏ: 'k', ㅣ: 'l',
    ㅋ: 'z', ㅌ: 'x', ㅊ: 'c', ㅍ: 'v', ㅠ: 'b', ㅜ: 'n', ㅡ: 'm',
    ㅃ: 'Q', ㅉ: 'W', ㄸ: 'E', ㄲ: 'R', ㅆ: 'T', ㅒ: 'O', ㅖ: 'P',
  }),
);

/** 명령으로 읽을 글쇠. 두벌식 낱자모면 그 자리의 영문 글자, 아니면 받은 그대로다 */
export function commandLetter(key: string): string {
  return LETTERS.get(key) ?? key;
}

/** 글쇠 하나로 읽을 수 없는 한글(겹모음·겹받침·완성 글자)인가 */
export function isJoinedHangul(key: string): boolean {
  return /^[\u1100-\u11ff\u3131-\u318e\ua960-\ua97f\uac00-\ud7ff]/.test(key) && !LETTERS.has(key);
}
