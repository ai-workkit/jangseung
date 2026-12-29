import { requireUser } from '@/lib/server/access';
import { errorResponse } from '@/lib/server/errors';
import { checkpointEvidence } from '@/lib/server/sessions';

/** 체크포인트가 무엇을 확인하고 남았는지(#1983). 비밀 값·홈 경로·제어 문자는 지우고 준다 */
export async function GET(request: Request, context: RouteContext<'/api/sessions/[id]/checkpoints/[sha]/evidence'>) {
  try {
    requireUser(request.headers);
    const { id, sha } = await context.params;
    return Response.json(await checkpointEvidence(id, sha));
  } catch (error) {
    return errorResponse(error);
  }
}
