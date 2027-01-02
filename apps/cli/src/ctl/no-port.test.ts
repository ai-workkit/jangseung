import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { FAKE_TOKEN, FakeStudio } from './fake-studio';
import { ctlMain } from './main';

// 포트를 적지 않아도 launch가 남긴 기록으로 떠 있는 스튜디오에 붙는다

let studio: FakeStudio;
let home: string;
beforeEach(async () => {
  studio = new FakeStudio();
  await studio.start();
  home = mkdtempSync(path.join(tmpdir(), 'no-port-'));
  const launch = path.join(home, '.cache', 'jangseung', 'launch');
  mkdirSync(launch, { recursive: true });
  writeFileSync(path.join(launch, 'studio.pid'), JSON.stringify({ pid: process.pid, port: studio.port, mode: 'local' }));
  writeFileSync(path.join(launch, 'local-token'), FAKE_TOKEN);
});
afterEach(async () => {
  await studio.close();
  rmSync(home, { recursive: true, force: true });
});

async function run(args: string[]) {
  const out: string[] = [];
  const code = await ctlMain(args, { env: { HOME: home }, out: (line) => out.push(line), err: (line) => out.push(line) });
  return { code, out: out.join('\n') };
}

it('ls·status가 --port 없이 기록한 포트에 붙고, 주소는 세션 없는 status에서 본다', async () => {
  const session = studio.addSession();
  expect(await run(['ls'])).toMatchObject({ code: 0, out: expect.stringContaining(session.item.id) });
  expect(await run(['status'])).toEqual({ code: 0, out: `스튜디오 http://127.0.0.1:${studio.port} · 세션 1개` });
  expect(JSON.parse((await run(['status', '--json'])).out)).toEqual({ address: `http://127.0.0.1:${studio.port}`, sessions: 1 });
  expect((await run(['status', session.item.id])).code).toBe(0);
});
