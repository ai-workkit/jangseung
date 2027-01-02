import { stat } from 'node:fs/promises';
import path from 'node:path';
import { CheckpointStore } from '@jangseung/agent';

/**
 * 이 폴더를 등록하면 세션의 결과를 브랜치로 받을 수 없을 때 그 까닭과 할 일. 받을 수 있으면 없다.
 * 세션을 만들 때와 같은 판정으로 본다. studio.yaml이 있는 하위 폴더는 모노레포로 선언했을 수 있어 알리지 않는다
 */
export async function repositoryNote(folder: string, hasSpec: boolean): Promise<string | undefined> {
  try {
    if (await CheckpointStore.inspectSource(folder, { allowSubfolder: hasSpec })) return undefined;
    const inside = await CheckpointStore.inspectSource(folder, { allowSubfolder: true });
    if (inside) return `Git 저장소의 하위 폴더라 AI가 만든 결과를 브랜치로 받을 수 없습니다. 받으려면 ${path.resolve(folder, ...inside.subdir.split('/').map(() => '..'))}를 등록하세요`;
  } catch {
    // 브랜치를 벗어난 저장소 등: 세션을 만들 때 그 까닭을 말한다. 등록은 막지 않는다
    return undefined;
  }
  const todo = (await stat(path.join(folder, '.git')).catch(() => undefined)) ? '아직 커밋이 없습니다. 첫 커밋을' : 'Git 저장소가 아닙니다. git init과 첫 커밋을';
  return `${todo} 해야 AI가 만든 결과를 브랜치로 받습니다`;
}
