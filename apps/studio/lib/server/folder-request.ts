/** 폴더를 받는 요청(폴더 열기, 다시 잇기)이 같이 쓰는 입력 검사 */
import { StudioError } from './errors';
import type { WorkspaceChoice } from './project-registry';

/** 절대 경로나 ~로 시작하는 경로만 받는다. ~는 이 PC의 홈으로 편다 */
export function requestedFolder(value: unknown): string {
  const folder = typeof value === 'string' ? value.trim() : '';
  if (!folder) throw new StudioError(400, '폴더 경로를 적어 주세요');
  if (!folder.startsWith('/') && !folder.startsWith('~')) throw new StudioError(400, '절대 경로(/로 시작)나 ~로 시작하는 경로를 적어 주세요');
  return folder.startsWith('~') ? folder.replace(/^~/, process.env.HOME ?? '~') : folder;
}

/** 테스트 명령 한 조각의 길이와 조각 수 상한. 사람이 고르거나 쓴 명령 하나라 넉넉하되 끝이 있다 */
const MAX_TEST_PARTS = 64;
const MAX_TEST_PART_LENGTH = 4_000;

/**
 * 코드·테스트만 등록의 선택(#946). 없으면 undefined, 꼴이 틀리면 400이다(조용히 버리지 않는다 — 버리면 지금처럼 거절되어 까닭을 알 수 없다).
 * 명령은 셸을 거치지 않는 exec 꼴로 workflow.tests에 들어가고 샌드박스 컨테이너 안에서만 돈다
 */
export function workspaceChoice(value: unknown): WorkspaceChoice | undefined {
  if (value === undefined || value === null) return undefined;
  const test = typeof value === 'object' ? (value as { test?: unknown }).test : undefined;
  const valid =
    Array.isArray(test) &&
    test.length <= MAX_TEST_PARTS &&
    test.every((part) => typeof part === 'string' && part.length <= MAX_TEST_PART_LENGTH && !part.includes('\u0000'));
  if (!valid) throw new StudioError(400, `workspace.test는 문자열 ${MAX_TEST_PARTS}개 이하의 배열이어야 합니다(조각마다 ${MAX_TEST_PART_LENGTH}자 이하)`);
  return { test: test as string[] };
}
