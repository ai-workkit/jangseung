import type { SessionStatus, StudioEvent } from '@/lib/studio-events';

/**
 * 병렬 시작 순서(#1317). 같은 모델·계정으로 여러 세션을 한꺼번에 띄우면 앞부분이 같은 요청이 모두 캐시 없이 나간다.
 * 하나를 먼저 띄우고 그 세션의 첫 응답 뒤에 나머지를 띄운다. 이 모듈은 순서만 정하고 세션을 띄우는 일은 부르는 쪽(fleets·task-plans)이 한다.
 */

/** 나머지가 첫 응답을 기다리는 상한. 넘으면 응답이 없어도 띄운다. 값은 어림이고 실제 CLI로 재지 않았다 */
const FIRST_RESPONSE_TIMEOUT_MS = 60_000;
let timeoutMs = FIRST_RESPONSE_TIMEOUT_MS;
export function setFirstResponseTimeoutForTest(ms: number | undefined): void {
  timeoutMs = ms ?? FIRST_RESPONSE_TIMEOUT_MS;
}

export const WAIT_FIRST_RESPONSE_NOTE = '먼저 띄운 세션의 첫 응답을 기다립니다.';
export const FIRST_CANCELLED_NOTE = '먼저 띄운 세션이 취소돼 시작하지 않았습니다.';

export type StartOutcome = 'start' | 'cancelled';

export interface StartGate {
  /** 먼저 띄운 세션의 이벤트를 넘긴다. 첫 응답·끝·취소를 여기서 안다 */
  observe(event: StudioEvent): void;
  /** 나머지를 띄우게 한다. 먼저 띄운 쪽이 어떻게 끝나든 마지막에 부른다. 이미 정해졌으면 바꾸지 않는다 */
  release(): void;
  /** 나머지가 자기 차례를 기다린다. 상한이 지나면 start다 */
  wait(): Promise<StartOutcome>;
}

export function createStartGate(): StartGate {
  let settle!: (outcome: StartOutcome) => void;
  // 처음 정해진 값만 남는다(Promise는 두 번째 resolve를 무시한다)
  const settled = new Promise<StartOutcome>((resolve) => {
    settle = resolve;
  });
  return {
    observe(event) {
      const outcome = outcomeOf(event);
      if (outcome) settle(outcome);
    },
    release: () => settle('start'),
    async wait() {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const expired = new Promise<StartOutcome>((resolve) => {
        timer = setTimeout(() => resolve('start'), timeoutMs);
      });
      try {
        return await Promise.race([settled, expired]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

function outcomeOf(event: StudioEvent): StartOutcome | undefined {
  switch (event.type) {
    // 모델 응답 하나가 끝나면 사용량이, 응답이 도구를 부르면 도구 호출이 온다
    case 'run_usage':
      return 'start';
    case 'agent':
      return event.event.type === 'tool_call' ? 'start' : undefined;
    // 사람의 취소는 run_cancelling이 먼저 온다. 그것 없이 끝났으면 상태가 cancelled여도 CLI가 끝난 것이라 나머지를 띄운다
    case 'run_finished':
      return 'start';
    case 'run_cancelling':
      return event.reason === undefined ? 'cancelled' : 'start';
    case 'status':
      return outcomeOfStatus(event.status);
    // 구독할 때 이미 끝난 세션은 status가 아니라 snapshot으로만 알려 온다
    case 'snapshot':
      return outcomeOfStatus(event.snapshot.status);
    default:
      return undefined;
  }
}

function outcomeOfStatus(status: SessionStatus): StartOutcome | undefined {
  if (status === 'stopped') return 'cancelled';
  return status === 'failed' ? 'start' : undefined;
}
