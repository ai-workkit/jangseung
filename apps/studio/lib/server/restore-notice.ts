/**
 * 사람이 체크포인트로 되돌린 사실을 세션 터미널의 CLI에 알리는 글. CLI는 작업 복사본이 되돌려진 것을 모른 채 앞 대화의 코드를 전제로 이어 간다.
 * 되돌릴 때 담아 두었다가 다음 요청 훅의 덧붙임으로 한 번 보낸다. 그 전에 스튜디오를 다시 띄울 수 있어 session.json에도 남긴다
 */
export interface RestoreNotice {
  /** 마지막으로 되돌린 체크포인트 */
  sha: string;
  title: string;
  /** 되돌리면서 내용이 바뀐 파일 */
  files: string[];
  /** 대상보다 뒤의 체크포인트를 버렸다 */
  rewound: boolean;
  /** 데이터베이스를 되돌렸다 */
  databases: boolean;
  /** 파일은 되돌렸지만 뒤의 단계(데이터베이스·서비스 맞추기)를 끝내지 못했다 */
  incomplete: boolean;
}

/** 아직 알리지 못한 앞의 되돌리기에 이번 것을 겹친다. 대상은 이번 것이고, 버린 것은 두 번을 합친다 */
export function mergeRestoreNotice(pending: RestoreNotice | undefined, next: RestoreNotice): RestoreNotice {
  if (!pending) return next;
  return {
    ...next,
    files: [...new Set([...pending.files, ...next.files])],
    rewound: pending.rewound || next.rewound,
    databases: pending.databases || next.databases,
  };
}

export function restoreNoticeText({ sha, title, files, rewound, databases, incomplete }: RestoreNotice): string {
  const shown = files.slice(0, 20).join(', ');
  return [
    `[jangseung] 사람이 작업 복사본을 체크포인트 ${sha.slice(0, 7)}("${title.length > 80 ? `${title.slice(0, 80)}…` : title}")로 되돌렸습니다.`,
    rewound ? '그 뒤의 체크포인트와 변경은 버렸습니다.' : '',
    files.length > 0 ? `내용이 바뀐 파일 ${files.length}개: ${shown}${files.length > 20 ? ' 외' : ''}.` : '',
    databases ? '데이터베이스도 그 시점으로 되돌렸습니다.' : '',
    incomplete ? '파일은 되돌렸지만 데이터베이스·서비스를 맞추는 일은 끝까지 마치지 못했습니다.' : '',
    '앞에서 읽거나 고친 내용이 남아 있다고 여기지 말고, 파일을 다루기 전에 다시 읽으세요.',
  ]
    .filter(Boolean)
    .join(' ');
}

/** 저장 파일에서 읽는다. 모양이 틀리면 버린다 */
export function parseRestoreNotice(value: unknown): RestoreNotice | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { sha, title, files, rewound, databases, incomplete } = value as Record<string, unknown>;
  if (typeof sha !== 'string' || typeof title !== 'string' || !Array.isArray(files) || !files.every((file) => typeof file === 'string')) return undefined;
  if (typeof rewound !== 'boolean' || typeof databases !== 'boolean' || typeof incomplete !== 'boolean') return undefined;
  return { sha, title, files, rewound, databases, incomplete };
}
