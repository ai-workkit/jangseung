import { requireUser } from '@/lib/server/access';
import { errorResponse } from '@/lib/server/errors';
import { getTaskPlan, resumeTaskPlan } from '@/lib/server/task-plans';
import { assertTerminalAccess } from '@/lib/server/terminal-access';

/** 멈춘 계획을 이어서 한다. 명세 파일의 계획은 확인되지 않은 작업부터, 그 밖의 계획은 재시작으로 멈춘 통합만 다시 한다 */
export async function POST(request: Request, context: RouteContext<'/api/task-plans/[id]/resume'>) {
  try {
    const user = requireUser(request.headers);
    const { id } = await context.params;
    // 명세 파일의 계획은 레인 터미널을 다시 연다 — 승인과 같은 검사를 거친다
    if (getTaskPlan(id, user).source === 'file') await assertTerminalAccess(request.headers);
    return Response.json(resumeTaskPlan(id, user));
  } catch (error) {
    return errorResponse(error);
  }
}
