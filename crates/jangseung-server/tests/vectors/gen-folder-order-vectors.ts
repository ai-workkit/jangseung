/**
 * 폴더 고르기 목록의 순서 벡터(#1300 ①): Node의 `a.localeCompare(b, 'ko')`(ICU)로 세운 이름들이다. Rust는 ICU4X의 정렬을 쓰므로 같은 순서인지 견준다(`tests/engine_projects.rs`).
 *
 *   node --experimental-strip-types crates/jangseung-server/tests/vectors/gen-folder-order-vectors.ts
 */
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// 폴더 이름에 나올 법한 글자들: 라틴(악센트·대소문자), 한글(음절·자모·옛 한글), 한자, 가나, 키릴, 숫자, 기호, 이모지, 보이지 않는 글자
const PIECES = [
  ...'abcxyzABCXYZéÉñößæØ0123456789',
  ...'가각간나다라마바사아자차카타파하힣쇼핑몰',
  ...'ㄱㅏㅎ漢字中学校日あアんнЯ',
  ..."-_.,;!@#$%^&()[]{}+=~'` ",
  'e\u0301', '\u1100\u1161', '\u1100\u119E', '😀', '👨‍👩‍👧', '\u200b', '\u00a0', '①', '½', 'ﬁ', 'Ａ', 'q', 'zz', 'app', 'App', 'web', '프로젝트', '-api', '_old', '2', '10',
];

let seed = 1300;
const random = () => {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return seed / 2 ** 32;
};
const names = new Set<string>(['app', 'App', 'APP', 'app-1', 'app 1', 'app_1', 'app1', 'app10', 'app2', '가게', '가 게', '나무', '漢字', 'Étude', 'etude', 'Etude']);
while (names.size < 600) names.add(Array.from({ length: 1 + Math.floor(random() * 5) }, () => PIECES[Math.floor(random() * PIECES.length)]!).join(''));
// 입력은 이름의 바이트 순서다(`readdir`). 같은 것으로 보는 이름은 입력 순서를 지킨다(두 정렬 모두 안정 정렬이다)
const input = [...names].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
const sorted = [...input].sort((a, b) => a.localeCompare(b, 'ko'));
writeFileSync(fileURLToPath(new URL('./folder-order-vectors.json', import.meta.url)), `${JSON.stringify({ input, sorted }, null, 0).replaceAll('","', '",\n"')}\n`);
