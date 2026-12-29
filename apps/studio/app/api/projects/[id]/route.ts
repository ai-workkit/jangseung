import { requireUser } from '@/lib/server/access';
import { errorResponse, StudioError } from '@/lib/server/errors';
import { removeProject } from '@/lib/server/project-admin';
import { localFolderAllowed } from '@/lib/server/repo-token';

/**
 * 등록한 프로젝트를 목록에서 뺀다. 폴더 안의 파일과 세션 기록은 지우지 않는다.
 * 폴더 열기(`POST /api/projects/open`)와 같은 모드 제한을 쓴다
 */
export async function DELETE(request: Request, context: RouteContext<'/api/projects/[id]'>) {
  try {
    requireUser(request.headers);
    if (!localFolderAllowed()) throw new StudioError(403, '이 서버에서는 프로젝트를 뺄 수 없습니다. 개인 PC 모드(로컬 CLI)에서만 씁니다');
    const { id } = await context.params;
    return Response.json(await removeProject(id));
  } catch (error) {
    return errorResponse(error);
  }
}
