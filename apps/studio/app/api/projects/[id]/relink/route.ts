import { requireUser } from '@/lib/server/access';
import { errorResponse, StudioError } from '@/lib/server/errors';
import { requestedFolder, workspaceChoice } from '@/lib/server/folder-request';
import { relinkProject } from '@/lib/server/project-admin';
import { localFolderAllowed } from '@/lib/server/repo-token';

/**
 * 등록한 프로젝트를 새 폴더에 다시 잇는다(id 유지). `{ path, workspace? }`. 모드 제한과 경로 검사는 폴더 열기와 같다.
 * 무엇을 만들지 미리 보려면 `POST /api/projects/open`의 제안을 쓴다
 */
export async function POST(request: Request, context: RouteContext<'/api/projects/[id]/relink'>) {
  try {
    requireUser(request.headers);
    if (!localFolderAllowed()) throw new StudioError(403, '이 서버에서는 폴더를 다시 이을 수 없습니다. 개인 PC 모드(로컬 CLI)에서만 씁니다');
    const { id } = await context.params;
    const body = (await request.json().catch(() => ({}))) as { path?: unknown; workspace?: unknown };
    const workspace = workspaceChoice(body.workspace);
    const folder = requestedFolder(body.path);
    try {
      return Response.json(await relinkProject(id, folder, workspace ? { workspace } : {}));
    } catch (error) {
      // 경로·스택 문제는 사람이 고칠 수 있는 입력 오류로 돌려준다
      if (error instanceof StudioError) throw error;
      throw new StudioError(400, error instanceof Error ? error.message : String(error));
    }
  } catch (error) {
    return errorResponse(error);
  }
}
