/**
 * 등록한 프로젝트 정리: 등록에서 빼기와 새 자리로 다시 잇기. 둘 다 등록 목록만 바꾸고 폴더 안의 파일과 세션 기록은 지우지 않는다.
 * 세션 목록이 필요해 project-registry와 나눠 둔다
 */
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { StudioError } from './errors';
import { readRegistryForWrite, relinkFolder, unregisterProject, type RegisteredProject, type WorkspaceChoice } from './project-registry';
import { listProjects, projectsRoot } from './projects';
import { listSessions } from './sessions';

export async function removeProject(id: string): Promise<{ id: string; path: string }> {
  const entry = await registeredProject(id);
  await assertNoOpenSession(id, '뺄');
  if (!(await unregisterProject(id))) throw new StudioError(404, '프로젝트를 찾을 수 없습니다');
  return { id, path: entry.path };
}

export async function relinkProject(id: string, folder: string, { workspace }: { workspace?: WorkspaceChoice } = {}): Promise<{ id: string; path: string; written: string[]; excluded: boolean }> {
  await registeredProject(id);
  await assertNoOpenSession(id, '다시 이을');
  const examples = (await listProjects()).filter((project) => !project.folder);
  const result = await relinkFolder(id, folder, {
    ...(workspace ? { workspace } : {}),
    assertAllowed: async (root, entries) => {
      await assertNoOpenSession(id, '다시 이을');
      const others = [...entries.filter((entry) => entry.id !== id), ...examples.map((example) => ({ id: example.id, path: path.join(projectsRoot(), example.id) }))];
      for (const other of others) {
        if (await sameFolder(root, other.path)) throw new StudioError(409, `이미 다른 프로젝트(${other.id})로 등록한 폴더입니다`);
      }
    },
  });
  if (!result) throw new StudioError(404, '프로젝트를 찾을 수 없습니다');
  return result;
}

/** 등록한 폴더만 받는다. 예제 폴더 프로젝트는 등록에 같은 id가 있어도 거절한다(목록에서 예제가 이긴다) */
async function registeredProject(id: string): Promise<RegisteredProject> {
  if ((await listProjects()).some((project) => project.id === id && !project.folder)) {
    throw new StudioError(400, '예제 폴더의 프로젝트는 빼거나 다시 이을 수 없습니다');
  }
  // 읽지 못하는 등록 파일을 "없는 프로젝트"로 답하지 않는다
  const entry = ((await readRegistryForWrite()).projects as Array<Partial<RegisteredProject> | null>).find((candidate) => candidate?.id === id && typeof candidate.path === 'string');
  if (!entry) throw new StudioError(404, '프로젝트를 찾을 수 없습니다');
  return entry as RegisteredProject;
}

/** 중지하지 않은 세션은 모두 열린 것이다. 샌드박스를 켜지 않은(idle) 세션과 켜지 못한(failed) 세션에도 터미널이 있을 수 있다 */
async function assertNoOpenSession(id: string, action: string): Promise<void> {
  const open = (await listSessions()).filter((session) => session.projectId === id && session.status !== 'stopped').length;
  if (open > 0) throw new StudioError(409, `이 프로젝트에 열린 세션이 ${open}개 있어 ${action} 수 없습니다. 세션을 멈춘 뒤 다시 하세요`);
}

/** 같은 폴더를 가리키는가. 글자가 아니라 파일 시스템의 것(장치·inode)으로 견준다(링크, 대소문자를 구분하지 않는 볼륨) */
async function sameFolder(a: string, b: string): Promise<boolean> {
  if (path.resolve(a) === path.resolve(b)) return true;
  const [left, right] = await Promise.all([a, b].map((folder) => stat(folder, { bigint: true }).catch(() => undefined)));
  return left !== undefined && right !== undefined && left.dev === right.dev && left.ino === right.ino;
}
