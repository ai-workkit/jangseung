/** 셸 칸을 드는 프로세스의 시작점. desk가 첫 셸을 열 때 떼어 띄운다(launchKeeper). 인자는 소켓을 둘 폴더 하나다 */
import path from 'node:path';
import { cliVersion } from '../install-mode';
import { ShellKeeper } from './shell-keeper';

const keeper = new ShellKeeper({
  dir: process.argv[2]!,
  version: cliVersion(path.resolve(import.meta.dirname, '../../../..')) ?? '모름',
  onEnd: () => process.exit(0),
});
// 터미널 창이 닫혀도 남는다
process.on('SIGHUP', () => {});
process.on('SIGTERM', () => void keeper.stop());
process.on('SIGINT', () => void keeper.stop());
const started = await keeper.start();
// 동시에 뜬 다른 쪽이 먼저 열었으면 desk는 그쪽에 붙는다
if (started !== 'ok') process.exit(started === 'taken' ? 0 : 1);
