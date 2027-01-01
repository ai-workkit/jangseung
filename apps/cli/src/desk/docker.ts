import { execFile } from 'node:child_process';

/** 이 컴퓨터의 Docker가 답하는가 */
export function dockerReady(): Promise<boolean> {
  return new Promise((resolve) => execFile('docker', ['info'], { timeout: 10_000 }, (error) => resolve(!error)));
}
