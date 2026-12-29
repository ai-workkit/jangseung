/** `jangseung notes`: desk에서 남긴 메모(#1982)를 보여 준다. 읽기만 하고 어디에도 올리지 않는다 */
import { deskConfigDir } from '../desk/config';
import { listNotes, noteIssueText, noteLine, notesDir, readNote, MAX_LISTED_NOTES } from '../desk/notes';

export const NOTES_USAGE = '사용법: jangseung notes · jangseung notes show <id>';

export interface NotesIo {
  env: NodeJS.ProcessEnv;
  out(line: string): void;
  err(line: string): void;
}

export function notes(args: readonly string[], io: NotesIo): number {
  const [sub, id, extra] = args;
  const dir = deskConfigDir(io.env);
  try {
    if (sub === undefined) {
      const found = listNotes(dir);
      if (found.notes.length === 0 && found.unreadable === 0) io.err('남긴 메모가 없습니다. desk에서 앞글쇠(Ctrl-b) 다음 b로 남깁니다');
      for (const note of found.notes) io.out(noteLine(note));
      if (found.older > 0) io.err(`새것 ${MAX_LISTED_NOTES}개만 보였습니다. 더 오래된 메모 ${found.older}개는 ${notesDir(dir)}에 있습니다`);
      if (found.unreadable > 0) io.err(`읽지 못한 메모 ${found.unreadable}개가 있습니다(권한·크기·꼴): ${notesDir(dir)}`);
      return 0;
    }
    if (sub !== 'show' || id === undefined || extra !== undefined) {
      io.err(NOTES_USAGE);
      return 2;
    }
    const note = readNote(dir, id);
    if (!note) {
      io.err('그런 메모가 없습니다. jangseung notes로 id를 확인하세요');
      return 1;
    }
    io.out(noteIssueText(note));
    io.err('올리지 않았습니다. 가림 규칙이 모르는 비밀값이 남았을 수 있으니 이슈에 붙이기 전에 읽어 보세요');
    return 0;
  } catch (error) {
    io.err(`메모를 읽지 못했습니다: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}
