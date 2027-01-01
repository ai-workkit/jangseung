/**
 * 이 컴퓨터의 스튜디오에 유닉스 소켓으로 붙는다(ADR-380). 앞단(crates/jangseung-server의 `PUBLIC_SOCKET`)이 데이터 폴더의
 * `launch/run/jangseung.sock`에서 듣는다. 자리가 늘 같아 포트를 몰라도 찾고, 브라우저와 다른 사용자는 닿지 못한다.
 * 소켓으로 붙어도 로컬 토큰은 그대로 싣는다: 같은 사용자의 다른 프로세스도 이 소켓에 붙을 수 있다
 */
import { lstatSync } from 'node:fs';
import { request } from 'node:http';
import path from 'node:path';
import { Readable } from 'node:stream';

export const PUBLIC_SOCKET = 'jangseung.sock';

/** 앞단의 실행 폴더(`launch/run`) 안 공개 소켓 자리 */
export function studioSocketPath(runDir: string): string {
  return path.join(runDir, PUBLIC_SOCKET);
}

/**
 * 토큰을 보내도 되는 소켓인가: 나만 드나드는 내 폴더(0700) 안에 있는 내 소켓이다. 링크는 아니다.
 * 듣는 서버가 있는지는 모른다(컴퓨터를 다시 켜면 소켓 파일만 남는다)
 */
export function isOwnSocket(file: string): boolean {
  const uid = process.geteuid?.();
  if (uid === undefined) return false;
  try {
    const folder = lstatSync(path.dirname(file));
    const socket = lstatSync(file);
    return folder.isDirectory() && folder.uid === uid && (folder.mode & 0o077) === 0 && socket.isSocket() && socket.uid === uid;
  } catch {
    return false;
  }
}

export interface SocketRequest {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}

/**
 * 소켓으로 보내는 `fetch`. Node의 `fetch`는 유닉스 소켓을 받지 않는다. 실패는 `fetch`와 같은 꼴(까닭이 `cause`에 든 TypeError)로 던지고, 끊으면 AbortError다.
 * 연결은 요청마다 새로 연다: 이어 둔 연결은 서버를 다시 띄운 뒤 첫 요청에서 끊긴다
 */
export function socketFetch(file: string, pathname: string, init: SocketRequest = {}): Promise<Response> {
  return new Promise((resolve, reject) => {
    const outgoing = request({
      socketPath: file,
      path: pathname,
      method: init.method ?? 'GET',
      // 서버의 Host 검사가 이 컴퓨터로 온 요청으로 읽는 값이다
      headers: { ...init.headers, host: 'localhost' },
      agent: false,
      ...(init.signal ? { signal: init.signal } : {}),
    });
    outgoing.once('error', (error) => reject(error.name === 'AbortError' ? error : new TypeError('fetch failed', { cause: error })));
    outgoing.once('response', (incoming) => {
      const status = incoming.statusCode ?? 0;
      const headers = new Headers();
      for (let index = 0; index < incoming.rawHeaders.length; index += 2) headers.append(incoming.rawHeaders[index]!, incoming.rawHeaders[index + 1]!);
      const empty = status === 204 || status === 304;
      if (empty) incoming.resume();
      try {
        resolve(new Response(empty ? null : (Readable.toWeb(incoming) as ReadableStream<Uint8Array>), { status, headers }));
      } catch (error) {
        incoming.destroy();
        reject(new TypeError('fetch failed', { cause: error }));
      }
    });
    outgoing.end(init.body);
  });
}
