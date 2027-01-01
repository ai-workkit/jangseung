import { requireUser } from '@/lib/server/access';
import { errorResponse, StudioError } from '@/lib/server/errors';
import { answerTaskApproval } from '@/lib/server/task-plans';
import { assertTerminalAccess } from '@/lib/server/terminal-access';

/** 명세 파일에서 시작하기 전에 사람을 기다리는 작업을 시작하게 하거나 거절한다 */
export async function POST(request: Request, context: RouteContext<'/api/task-plans/[id]/tasks/[taskId]/approval'>) {
  try {
    requireUser(request.headers);
    // 승인하면 그 작업의 CLI가 돈다. 계획을 승인할 때와 같은 검사다
    const user = await assertTerminalAccess(request.headers);
    const { id, taskId } = await context.params;
    const body = (await request.json().catch(() => ({}))) as { approve?: unknown; reason?: unknown };
    if (typeof body.approve !== 'boolean') throw new StudioError(400, 'approve는 true나 false여야 합니다');
    return Response.json(answerTaskApproval(id, user, taskId, { approve: body.approve, ...(typeof body.reason === 'string' && body.reason.trim() ? { reason: body.reason.trim().slice(0, 500) } : {}) }));
  } catch (error) {
    return errorResponse(error);
  }
}
