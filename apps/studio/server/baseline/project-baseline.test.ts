import { describe, expect, it } from 'vitest';
import { photoText, startFrontTarget, startNodeTarget, startRustTarget, type Target, type World } from './harness';
import { projectScenarios, runProjectScenario } from './project-scenarios';
import { baselinePath, readBaseline } from './run-scenario';

/**
 * 프로젝트·폴더 라우트의 기준 사진(#1300 ①). 사진(`__baselines__/{project,folder}-*.json`)은 Node 서버(앞단 + Node)가 낸 값으로 고정하고,
 * 같은 시나리오를 Rust 엔진(`--engine rust`, Node 없음)에 돌려 **같은 사진 파일과 글자까지 같아야** 통과한다. 건너뛰는 길은 없다.
 * 사진으로 견줄 수 없는 것(파이프, 동시 요청, 끊긴 연결, 501)은 `crates/jangseung-server/tests/engine_projects.rs`가 본다.
 * Node 쪽 사진을 새로 만들거나 갱신하는 것은 `pnpm test:baseline:update`다. 그때도 Rust 엔진은 방금 쓴 사진과 견준다.
 */
const startNode: (world: World) => Promise<Target> = process.env.STUDIO_BASELINE_TARGET === 'node' ? startNodeTarget : startFrontTarget;

describe('프로젝트·폴더 시나리오', () => {
  it('시나리오 이름은 하나씩이고 project-나 folder-로 시작한다', () => {
    const names = projectScenarios.map((scenario) => scenario.name);
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) expect(name).toMatch(/^(project|folder)-[a-z-]+$/);
  });

  it.each(projectScenarios.map((scenario) => [scenario.name, scenario] as const))(
    '%s',
    async (_name, scenario) => {
      const node = await runProjectScenario(scenario, startNode);
      await expect(photoText(node)).toMatchFileSnapshot(baselinePath(scenario.name));
      const rust = await runProjectScenario(scenario, startRustTarget);
      expect(photoText(rust)).toBe(await readBaseline(scenario.name));
    },
    240_000,
  );
});
