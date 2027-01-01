import { projectFileSha256, readProjectFileBytesSync, type PlanContract } from '@jangseung/agent';

/**
 * 명세 파일(이슈 #2047)의 작업에만 더 거는 것. 카드의 쓰기 범위·완료 검사와 함께 세션의 카드 맥락에 실려 턴 끝 판정이 본다.
 * 에이전트가 「끝났다」고 말하는 것(Stop 훅)과 여기 적은 것이 확인된 것은 다른 일이다
 */
export interface PlanTaskChecks {
  /** 아무 작업도 고치지 못하는 파일과 시작할 때의 checksum */
  contracts: readonly PlanContract[];
  /** 끝났을 때 있어야 하는 파일 */
  expectedFiles: readonly string[];
  /**
   * 나와야 하는 파일이 이 실행에서 바뀌어 있어야 하는가. 완료 명령이 없는 작업에 건다 —
   * 그 파일이 전부터 있었다면 아무 일도 하지 않은 턴이 「있다」는 것만으로 통과한다
   */
  expectedChanged: boolean;
  /** 확인하지 못하고 돌려보낼 수 있는 횟수. 여기에 닿으면 실행을 실패로 닫는다 */
  maxAttempts: number;
  /** 에이전트가 끝났다고 했다. 확인은 이제 시작한다 */
  onClaimed?: () => void;
  /** 확인하지 못해 에이전트에게 돌려보냈다 */
  onReturned?: (feedback: string) => void;
}

/** 시작할 때와 내용이 다른(지워지거나 링크로 바뀐 것 포함) 계약 파일 */
export function changedContracts(root: string, contracts: readonly PlanContract[]): string[] {
  return contracts.filter((contract) => projectFileSha256(root, contract.path) !== contract.sha256).map((contract) => contract.path);
}

/** 나와야 하는 파일 가운데 나오지 않은 것. 없거나, 비었거나, 일반 파일이 아니면 나오지 않은 것이다. `changed`는 이 실행이 바꾼 파일 */
export function missingExpectedFiles(root: string, checks: Pick<PlanTaskChecks, 'expectedFiles' | 'expectedChanged'>, changed: readonly string[]): string[] {
  return checks.expectedFiles.filter((file) => {
    if (checks.expectedChanged && !changed.includes(file)) return true;
    const read = readProjectFileBytesSync(root, file, Number.POSITIVE_INFINITY);
    return read.kind !== 'bytes' || read.content.length === 0;
  });
}

/** 턴 끝에 작업 복사본이 명세와 맞지 않는 점을 모두. 비어 있으면 게이트로 간다 */
export function planTaskProblems(root: string, checks: PlanTaskChecks, changed: readonly string[]): string[] {
  const contracts = changedContracts(root, checks.contracts);
  const missing = missingExpectedFiles(root, checks, changed);
  return [
    ...(contracts.length > 0 ? [`아무 작업도 고치지 못하는 계약 파일이 시작할 때와 다릅니다: ${contracts.join(', ')}. 원래대로 되돌리세요.`] : []),
    ...(missing.length > 0 ? [`나와야 하는 파일이 ${checks.expectedChanged ? '이번 작업에서 나오지 않았습니다' : '없거나 비어 있습니다'}: ${missing.join(', ')}`] : []),
  ];
}
