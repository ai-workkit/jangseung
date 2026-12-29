import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireUser: vi.fn((): string => 'kim'),
  localFolderAllowed: vi.fn((): boolean => true),
  removeProject: vi.fn(async (id: string) => ({ id, path: '/home/kim/app' })),
  relinkProject: vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({ id: 'app', path: '/home/kim/new', written: [], excluded: false })),
}));

vi.mock('@/lib/server/access', () => ({ requireUser: mocks.requireUser }));
vi.mock('@/lib/server/repo-token', () => ({ localFolderAllowed: mocks.localFolderAllowed }));
vi.mock('@/lib/server/project-admin', () => ({ removeProject: mocks.removeProject, relinkProject: mocks.relinkProject }));

import { StudioError } from '@/lib/server/errors';
import { POST } from './relink/route';
import { DELETE } from './route';

const context = { params: Promise.resolve({ id: 'app' }) };
const remove = () => DELETE(new Request('http://localhost/api/projects/app', { method: 'DELETE' }), context);
const relink = (body: unknown) => POST(new Request('http://localhost/api/projects/app/relink', { method: 'POST', body: JSON.stringify(body) }), context);

beforeEach(() => {
  mocks.localFolderAllowed.mockReturnValue(true);
  mocks.removeProject.mockClear();
  mocks.relinkProject.mockClear();
});

describe('DELETE /api/projects/[id], POST /api/projects/[id]/relink', () => {
  it('폴더를 허용하지 않는 모드에서는 403이고 아무것도 하지 않는다', async () => {
    mocks.localFolderAllowed.mockReturnValue(false);
    expect((await remove()).status).toBe(403);
    expect((await relink({ path: '/home/kim/new' })).status).toBe(403);
    expect(mocks.removeProject).not.toHaveBeenCalled();
    expect(mocks.relinkProject).not.toHaveBeenCalled();
  });

  it('로그인을 확인하지 못하면 401이다', async () => {
    mocks.requireUser.mockImplementationOnce(() => {
      throw new StudioError(401, '로그인이 필요합니다');
    });
    expect((await remove()).status).toBe(401);
    expect(mocks.removeProject).not.toHaveBeenCalled();
  });

  it('뺀 결과와 이은 결과를 돌려준다. ~는 홈으로 편다', async () => {
    vi.stubEnv('HOME', '/home/kim');
    expect(await (await remove()).json()).toEqual({ id: 'app', path: '/home/kim/app' });
    expect((await relink({ path: ' ~/new ', workspace: { test: ['true'] } })).status).toBe(200);
    expect(mocks.relinkProject).toHaveBeenCalledWith('app', '/home/kim/new', { workspace: { test: ['true'] } });
    vi.unstubAllEnvs();
  });

  it('상대 경로, 빈 경로, 틀린 workspace는 400이다', async () => {
    for (const body of [{}, { path: 'new' }, { path: '/x', workspace: { test: 'make' } }]) expect((await relink(body)).status).toBe(400);
    expect(mocks.relinkProject).not.toHaveBeenCalled();
  });

  it('도메인 거절은 그 상태 코드로, 그 밖의 경로·설정 문제는 400으로 돌려준다', async () => {
    mocks.relinkProject.mockRejectedValueOnce(new StudioError(409, '다른 id'));
    expect((await relink({ path: '/x' })).status).toBe(409);
    mocks.relinkProject.mockRejectedValueOnce(new Error('폴더가 아닙니다'));
    expect((await relink({ path: '/x' })).status).toBe(400);
  });
});
