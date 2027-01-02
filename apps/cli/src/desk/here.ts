/**
 * desk를 띄운 폴더(지금 폴더)와 등록한 프로젝트를 잇는 판단. 여기서는 고르기만 하고 등록은 하지 않는다
 */
import { realpathSync } from 'node:fs';
import path from 'node:path';

/** 링크를 푼 경로. 읽지 못하면 받은 그대로다 */
function real(folder: string): string {
  try {
    return realpathSync(folder);
  } catch {
    return path.resolve(folder);
  }
}

/** 링크를 풀면 같은 폴더인가 */
export function sameFolder(a: string, b: string): boolean {
  return real(a) === real(b);
}

/** child가 parent이거나 그 안인가 */
function within(child: string, parent: string): boolean {
  const rest = path.relative(parent, child);
  return rest === '' || (rest !== '..' && !rest.startsWith(`..${path.sep}`) && !path.isAbsolute(rest));
}

/** 이 폴더가 든 등록 프로젝트. 겹치면 가장 안쪽 것이다. 폴더가 없어진 프로젝트와 예제(folder가 없다)는 보지 않는다 */
export function projectHere<T extends { folder?: string; missing?: boolean }>(folder: string, projects: readonly T[]): T | undefined {
  const here = real(folder);
  return projects
    .filter((project) => project.folder && !project.missing && within(here, real(project.folder)))
    .sort((a, b) => real(b.folder!).length - real(a.folder!).length)[0];
}

/** 이 폴더를 프로젝트로 권할 만한가. 홈과 그 위(/, /Users)는 아니다 */
export function worthOpening(folder: string, home: string | undefined): boolean {
  const here = real(folder);
  return here !== path.parse(here).root && !(home && within(real(home), here));
}
