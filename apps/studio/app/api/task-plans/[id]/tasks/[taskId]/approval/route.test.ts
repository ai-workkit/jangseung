import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ answerTaskApproval: vi.fn(() => ({ id: 'p1' })), localToken: 'f'.repeat(64) }));

vi.mock('@/lib/server/access', () => ({ requireUser: () => 'kim' }));
vi.mock('@/lib/server/task-plans', () => ({ answerTaskApproval: mocks.answerTaskApproval }));
vi.mock('@/lib/server/sessions', () => ({ recoverSessions: async () => {} }));
vi.mock('@/lib/server/local-token', () => ({
  LOCAL_TOKEN_COOKIE: 'b_studio_local',
  hasLocalToken: (cookie: string | undefined) => cookie === mocks.localToken,
  localToken: () => mocks.localToken,
  localTokenPath: () => '/tmp/b-studio-local-token',
}));

import { POST } from './route';

const LOCAL = { host: '127.0.0.1:3000', cookie: `b_studio_local=${'f'.repeat(64)}` };
const post = (body: unknown, headers: Record<string, string> = LOCAL): Promise<Response> =>
  POST(new Request('http://localhost/x', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) }), { params: Promise.resolve({ id: 'p1', taskId: 'ui' }) });

beforeEach(() => {
  mocks.answerTaskApproval.mockClear();
});

describe('POST /api/task-plans/:id/tasks/:taskId/approval', () => {
  it('허락과 거절(까닭)을 그 작업에 넘긴다', async () => {
    expect((await post({ approve: true })).status).toBe(200);
    expect((await post({ approve: false, reason: ' 내일 ' })).status).toBe(200);
    expect(mocks.answerTaskApproval.mock.calls).toEqual([
      ['p1', 'kim', 'ui', { approve: true }],
      ['p1', 'kim', 'ui', { approve: false, reason: '내일' }],
    ]);
  });

  it('approve가 없거나 참·거짓이 아니면 400이고, 터미널을 열 수 없는 요청은 막는다', async () => {
    expect((await post({})).status).toBe(400);
    expect((await post({ approve: 'yes' })).status).toBe(400);
    expect((await post({ approve: true }, { host: '127.0.0.1:3000' })).status).toBeGreaterThanOrEqual(401);
    expect(mocks.answerTaskApproval).not.toHaveBeenCalled();
  });
});
