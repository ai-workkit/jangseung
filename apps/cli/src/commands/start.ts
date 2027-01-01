/**
 * `jangseung`(인자 없이): 스튜디오 서버를 브라우저 없이 뒤에서 띄우고(이미 떠 있으면 재사용) 바로 터미널 작업대(desk)를 연다.
 * 서버를 띄우고 기다리는 일은 launch가, 화면은 desk가 한다. 여기서는 둘을 잇고, 기다리는 동안 한 줄 진행 표시를 보인다
 */
import { desk, type DeskOptions } from '../desk/desk';
import { studioSocketPath } from '../studio-socket';
import { createLaunchDeps, HEALTH_PATH, isBStudioHealth, runLaunch, SOCKET_ORIGIN, studioOrigin, type LaunchMode, type LaunchOptions, type ProbeResult } from './launch';

/**
 * 새로 띄우는 서버에 채울 환경. desk의 칸은 세션 터미널이라 개인 PC 모드가 필요하다(이 컴퓨터 방식은 지원 경로라 실험 기능 없이 열린다, ADR-200).
 * 실험 기능은 desk의 실험 화면(여러 AI 비교 등)이 보이도록 계속 켠다. desk가 띄울 수 있는 CLI는 Claude Code(기본 모드)와 Codex다.
 * 사용자가 이미 정한 값은 그대로 둔다
 */
export const STUDIO_SERVER_ENV: Readonly<Record<string, string>> = { JANGSEUNG_EXPERIMENTAL: '1', JANGSEUNG_BACKENDS: 'codex' };

const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const CLEAR_LINE = '\r\x1b[2K';

/** 기다리는 동안의 한 줄. 확인은 1초 간격이라 도는 글자도 초마다 바뀐다 */
export function waitingLine(elapsedMs: number): string {
  const seconds = Math.floor(elapsedMs / 1_000);
  return `${SPINNER[seconds % SPINNER.length]} 스튜디오를 띄우는 중… ${seconds}초`;
}

export interface StudioOptions {
  mode: LaunchMode;
  /** 사람이 정한 포트. 없으면 launch가 고르고 알려 준다 */
  port?: number;
  notify?: boolean;
  mouse?: boolean;
}

export interface StudioDeps {
  launch: (options: LaunchOptions) => Promise<number>;
  probe: (url: string, socket?: string) => Promise<ProbeResult>;
  /** 앞단이 듣는 유닉스 소켓 */
  socket: string;
  /** 포트를 주지 않으면 소켓을 찾아 붙는다 */
  desk: (options: DeskOptions) => Promise<number>;
  /** 진행 표시를 쓸 곳. 터미널이 아니면(파이프·로그) 쓰지 않는다 */
  progress: { isTTY: boolean; write: (text: string) => void };
}

/** 헬스가 세션 터미널을 끈 서버라고 알리는지. 이 값이 없는 옛 서버는 막지 않는다 */
function terminalOff(health: ProbeResult): boolean {
  try {
    return (JSON.parse(health.body) as { terminal?: unknown } | null)?.terminal === false;
  } catch {
    return false;
  }
}

export async function runStudio(options: StudioOptions, deps: StudioDeps): Promise<number> {
  const spinning = deps.progress.isTTY;
  let drew = false;
  let port = options.port;
  const code = await deps.launch({
    mode: options.mode,
    ...(options.port === undefined ? {} : { port: options.port }),
    onPort: (used) => (port = used),
    dockerOptional: true,
    hidePort: true,
    serverEnv: { ...STUDIO_SERVER_ENV },
    onWaiting: (elapsedMs) => {
      if (!spinning) return;
      drew = true;
      deps.progress.write(`${CLEAR_LINE}${waitingLine(elapsedMs)}`);
    },
  });
  if (drew) deps.progress.write(CLEAR_LINE);
  if (code !== 0) return code;

  // 떠 있던 서버를 재사용했으면 세션 터미널이 꺼진 채일 수 있다. 그러면 desk의 칸이 열리지 않으니 먼저 알린다
  const health = () => (port === undefined ? deps.probe(`${SOCKET_ORIGIN}${HEALTH_PATH}`, deps.socket) : deps.probe(`${studioOrigin(port)}${HEALTH_PATH}`));
  if (terminalOff(await health())) {
    console.error('떠 있는 스튜디오는 세션 터미널을 쓸 수 없게 떠 있습니다(개인 PC 모드가 아니거나, 컨테이너 방식인데 실험 기능이 꺼짐).');
    console.error('jangseung stop으로 끈 뒤 jangseung을 다시 실행하세요.');
    return 1;
  }

  const deskCode = await deps.desk({
    ...(port === undefined ? {} : { port }),
    ...(options.notify === undefined ? {} : { notify: options.notify }),
    ...(options.mouse === undefined ? {} : { mouse: options.mouse }),
  });
  // desk를 연 사이 다른 터미널에서 껐을 수 있다
  console.log(isBStudioHealth((await health()).body) ? '스튜디오는 뒤에서 계속 돕니다. 다시 열기: jangseung · 끄기: jangseung stop' : '스튜디오가 꺼져 있습니다. 켭니다: jangseung');
  return deskCode;
}

/** CLI 진입점. 실제 launch·desk로 runStudio를 부른다 */
export function studio(options: StudioOptions): Promise<number> {
  const launchDeps = createLaunchDeps();
  return runStudio(options, {
    launch: (launchOptions) => runLaunch(launchOptions, launchDeps),
    probe: launchDeps.probe,
    socket: studioSocketPath(launchDeps.paths.run),
    desk,
    progress: { isTTY: process.stderr.isTTY === true, write: (text) => process.stderr.write(text) },
  });
}
