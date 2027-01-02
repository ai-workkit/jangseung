/**
 * 한글 입력 상태(두벌식)에서 친 명령 글쇠. 명령을 기다리는 자리에서는 그 자리의 영문 글자로 읽고, 글을 쓰는 자리와 칸·붙여넣기는 바꾸지 않는다
 */
import { describe, expect, it } from 'vitest';
import { openAgentTree } from './agent-tree';
import { openChanges } from './changes';
import { openFleets, type FleetForm } from './fleets';
import { openFolder, type FolderProposalView, type FolderState } from './folder';
import { commandLetter, isJoinedHangul } from './hangul';
import { openInside } from './inside';
import { handleInput, initialState, type DeskState, type Effect, type PromptState } from './keys';
import { openPin, pinId } from './pinned';
import { openPlans } from './plans';
import { openRecords } from './records';
import { openRequirements } from './requirements';
import { openRuntime } from './runtime';
import { openDetail } from './session-detail';
import { openSettings } from './settings';
import { openSwitcher } from './switcher';
import type { DeskItem } from './types';

const item = (id: string): DeskItem => ({ kind: 'session', id, title: id, projectName: 'shop', state: 'idle', lastActivityAt: new Date().toISOString() });

function desk(patch: Partial<DeskState> = {}): DeskState {
  return { ...initialState(), items: [item('a'), item('b'), item('c')], slots: ['a', undefined, undefined, undefined], ...patch };
}

/** 두벌식 자판의 글쇠 차례(쌍자음과 ㅒㅖ는 Shift) */
const JAMO = 'ㅂㅈㄷㄱㅅㅛㅕㅑㅐㅔㅁㄴㅇㄹㅎㅗㅓㅏㅣㅋㅌㅊㅍㅠㅜㅡㅃㅉㄸㄲㅆㅒㅖ';
const LATIN = 'qwertyuiopasdfghjklzxcvbnmQWERTOP';
/** 글쇠 하나로 읽을 수 없는 것: 겹모음, 겹받침, 완성 글자, 첫가끝 자모 */
const JOINED = ['ㅝ', 'ㅘ', 'ㅢ', 'ㄳ', 'ㅄ', '누', '두', '안', '\u1102'];

/** 시각과 새 탭의 id처럼 두 번 부르면 달라지는 값을 뺀다 */
function steady(result: { state: DeskState; effects: Effect[] }): string {
  return JSON.stringify(result, (key, value: unknown) => (key === 'items' || key === 'since' || key === 'until' || key === 'from' || key === 'createdAt' ? undefined : value)).replace(/"[0-9a-f]{8}"/g, '"id"');
}

describe('두벌식 글쇠 대응', () => {
  it('자판 33글쇠를 모두 그 자리의 영문으로 읽고, 쌍자음과 ㅒㅖ는 대문자다', () => {
    expect([...JAMO].map(commandLetter).join('')).toBe(LATIN);
  });

  it('영문·기호·제어 글쇠와 합쳐진 한글은 그대로 둔다', () => {
    for (const key of ['n', 'N', '1', '?', '\r', '\x1b', '\x1b[A', '\x02', ...JOINED]) expect(commandLetter(key)).toBe(key);
  });

  it('합쳐진 한글만 가린다', () => {
    for (const key of JOINED) expect(isJoinedHangul(key)).toBe(true);
    for (const key of [...JAMO, 'n', '?', '\r', '\x1b[A']) expect(isJoinedHangul(key)).toBe(false);
  });
});

/** 명령을 기다리는 자리. 영문으로 쳤을 때와 상태·할 일이 같아야 한다 */
const COMMAND_PLACES: Record<string, DeskState> = {
  '앞글쇠 다음': desk({ prefix: true }),
  '사이드바를 고르는 중': desk({ prefix: true, browsing: true }),
  '작업 나누기 위의 앞글쇠 다음': desk({ prefix: true, plans: openPlans() }),
  '카드 화면': desk({ view: 'space' }),
  '사용량 화면': desk({ view: 'usage', usage: { accounts: [] } }),
  '크기 모드': desk({ layout: 2, grid: { dir: 'row', at: 0.5, a: 'pane', b: 'pane' } as never, size: { cols: 160, rows: 40 }, resizing: true }),
  도움말: desk({ help: true, helpOffset: 5 }),
  '확인(멈추기)': desk({ confirm: { action: 'stop', id: 'a', title: 'a' } }),
  '복사 모드': desk({ copy: {} }),
  설정: desk({ settings: { ...openSettings({ config: {}, sprites: [] }), loading: false, accounts: [{ id: 'x1', name: '피오', backend: 'claude-code' }], backends: ['claude-code'] } }),
  '설정의 확인': desk({ settings: { ...openSettings({ config: {}, sprites: [] }), confirm: { kind: 'remove-account', id: 'x1', name: '피오' } } }),
  '설정의 로그인 창': desk({ settings: { ...openSettings({ config: {}, sprites: [] }), login: { accountId: 'x1', name: '피오', state: 'running', lines: [], url: 'https://example.com' } } }),
  '요구사항 화면': desk({ requirements: openRequirements({ sessionId: 'a', title: 'a' }).state }),
  '기록 화면': desk({ records: openRecords([{ id: 'p', name: 'shop' }] as never) }),
  '세션 자세히': desk({ detail: openDetail(item('a')) }),
  '세션 자세히의 확인': desk({ detail: { ...openDetail(item('a')), confirm: { action: 'delete', step: 1 } } }),
  '지금 변경': desk({ changes: openChanges('a', 'a', []).state }),
  '에이전트 안': desk({ inside: openInside('a', 'a') }),
  '에이전트 나무': desk({ tree: openAgentTree() }),
  '활동 기록 칸': desk({ slots: [pinId('a', 'main'), undefined, undefined, undefined], pins: { [pinId('a', 'main')]: { ...openPin('a', 'main', { agents: [{ id: 'main', main: true, entries: Array.from({ length: 30 }, (_, n) => ({ at: '2026-12-01T00:00:00Z', tool: 'Read', kind: 'read', state: 'done', target: `src/${n}.ts` })) }] }), up: 5 } } }),
  '실행 화면': desk({ runtime: openRuntime('a', 'a') }),
  '실행 화면의 로그': desk({ runtime: { ...openRuntime('a', 'a'), tab: 'logs' } }),
  '여러 AI 비교': desk({ fleets: openFleets() }),
  '여러 AI 비교의 확인': desk({ fleets: { ...openFleets(), confirm: { kind: 'delete', fleetId: 'f', request: 'r' } } }),
  '작업 나누기': desk({ plans: openPlans() }),
  '작업 나누기의 확인': desk({ plans: { ...openPlans(), confirm: { kind: 'delete', planId: 'p', title: 't' } } }),
  '새 요청의 프로젝트 고르기': desk({ prompt: prompt({ step: 'project' }) }),
  '새 요청의 프로젝트 빼기 확인': desk({ prompt: prompt({ step: 'project', removing: true }) }),
};

function prompt(patch: Partial<PromptState> = {}): PromptState {
  return { step: 'request', projects: [{ id: 'p', name: 'shop', folder: '/h/shop' }], projectIndex: 0, text: '', choices: ['rules'], choice: 0, ...patch };
}

describe('명령을 기다리는 자리', () => {
  for (const [name, state] of Object.entries(COMMAND_PLACES)) {
    it(`${name}: 한글 글쇠가 그 자리의 영문 글쇠와 같은 일을 한다`, () => {
      [...JAMO].forEach((jamo, at) => expect(steady(handleInput(state, jamo)), jamo).toBe(steady(handleInput(state, LATIN[at]!))));
      // 영문 글쇠가 이 자리에서 하는 일이 하나도 없으면 위의 견주기는 아무것도 보지 않은 것이다
      const nothing = steady(handleInput(state, '\x00'));
      expect([...LATIN].some((key) => steady(handleInput(state, key)) !== nothing)).toBe(true);
    });
  }

  it('Ctrl-b 다음 ㅜ는 새 요청, ㅆ은 새 탭이다', () => {
    expect(handleInput(desk(), '\x02ㅜ').effects).toEqual([{ type: 'prompt' }]);
    expect(handleInput(desk(), '\x02ㅆ').state.tabs).toHaveLength(2);
  });

  it('앞글쇠를 화면이 받는 곳에서도 ㅠ는 메모를 연다', () => {
    expect(handleInput(desk({ settings: openSettings({ config: {}, sprites: [] }) }), '\x02ㅠ').state.note).toEqual({ text: '' });
  });
});

describe('합쳐져 온 한글', () => {
  it('앞글쇠 다음이면 아무 명령도 하지 않고 까닭을 알린다. 덮는 화면도 닫지 않는다', () => {
    for (const key of JOINED) {
      const before = desk({ prefix: true, plans: openPlans() });
      const { state, effects } = handleInput(before, key);
      expect(effects, key).toEqual([]);
      expect(state.prefix).toBe(false);
      expect(state.plans).toBe(before.plans);
      expect(state.message).toContain('합쳐진 한글');
    }
  });

  it('확인에서는 그만두기다', () => {
    const { state, effects } = handleInput(desk({ confirm: { action: 'stop', id: 'a', title: 'a' } }), '요');
    expect(effects).toEqual([]);
    expect(state.confirm).toBeUndefined();
  });
});

const form = (patch: Partial<FleetForm>): FleetForm => ({ field: 'request', projects: [], projectIndex: 0, request: '', options: [], option: 0, model: '', members: [], selectedMember: 0, ...patch });

const workspaceProposal = { files: [], detection: { folder: '/h/x', workspace: { candidates: [{ command: ['pnpm', 'test'] }] } } } as unknown as FolderProposalView;

/** 글을 쓰는 자리와 그 글 */
const WRITING_PLACES: Record<string, { state: DeskState; text: (state: DeskState) => string | undefined }> = {
  메모: { state: desk({ note: { text: '' } }), text: (s) => s.note?.text },
  '새 요청': { state: desk({ prompt: prompt() }), text: (s) => s.prompt?.text },
  '세션 이름': { state: desk({ rename: { id: 'a', text: '' } }), text: (s) => s.rename?.text },
  '탭 이름': { state: desk({ tabName: { id: 'first', text: '' } }), text: (s) => s.tabName?.text },
  '복사 모드의 찾기': { state: desk({ copy: { search: '' } }), text: (s) => s.copy?.search },
  '설정의 입력 칸': {
    state: desk({ settings: { ...openSettings({ config: {}, sprites: [] }), form: { purpose: 'account-rename', target: 'x', title: '', at: 0, fields: [{ key: 'name', label: '이름', kind: 'text', value: '' }] } } }),
    text: (s) => (s.settings?.form?.fields[0] as { value: string }).value,
  },
  '설정의 그림 거르기': { state: desk({ settings: { ...openSettings({ config: {}, sprites: [] }), picker: { accountId: 'x', filter: '', index: 0 } } }), text: (s) => s.settings?.picker?.filter },
  '사람 확인 메모': { state: desk({ requirements: { ...openRequirements({ sessionId: 'a', title: 'a' }).state, verify: { requirementId: 'R1', text: '' } } }), text: (s) => s.requirements?.verify?.text },
  '지적을 닫을 까닭': { state: desk({ detail: { ...openDetail(item('a')), resolving: { round: 1, findingIndex: 0, text: '' } as never } }), text: (s) => s.detail?.resolving?.text },
  의견: { state: desk({ changes: { ...openChanges('a', 'a', []).state, writing: { text: '' } } }), text: (s) => s.changes?.writing?.text },
  '빠른 전환의 거르기': { state: desk({ switcher: { ...openSwitcher(desk()), query: '' } }), text: (s) => s.switcher?.query },
  '폴더 경로': { state: desk({ folder: { ...openFolder().state, text: '' } }), text: (s) => s.folder?.text },
  '직접 쓰는 테스트 명령': { state: desk({ folder: { ...openFolder().state, proposal: workspaceProposal, pick: 1 } as FolderState }), text: (s) => s.folder?.custom },
  '로그에서 찾기': { state: desk({ runtime: { ...openRuntime('a', 'a'), tab: 'logs', search: { text: '', editing: true } } }), text: (s) => s.runtime?.search?.text },
  'QA 목표': { state: desk({ runtime: { ...openRuntime('a', 'a'), tab: 'qa', qa: { form: { service: 0, goal: '', startPath: '', confirmText: '', field: 'goal' } } } }), text: (s) => s.runtime?.qa?.form?.goal },
  '비교의 요청': { state: desk({ fleets: { ...openFleets(), mode: 'new', form: form({ field: 'request' }) } }), text: (s) => s.fleets?.form?.request },
  '비교의 모델': { state: desk({ fleets: { ...openFleets(), mode: 'new', form: form({ field: 'model' }) } }), text: (s) => s.fleets?.form?.model },
  '계획의 요청': { state: desk({ plans: { ...openPlans(), mode: 'new', form: { step: 'request', projects: [], projectIndex: 0, text: '' } } }), text: (s) => s.plans?.form?.text },
};

describe('글을 쓰는 자리', () => {
  for (const [name, place] of Object.entries(WRITING_PLACES)) {
    it(`${name}: 낱자모도 그대로 적는다`, () => {
      expect(place.text(handleInput(place.state, `${JAMO}두`).state)).toBe(`${JAMO}두`);
    });
  }

  it('칸의 CLI로 가는 글자와 붙여넣기는 그대로다', () => {
    expect(handleInput(desk(), 'ㅜㅓ').effects).toEqual([{ type: 'input', id: 'a', data: 'ㅜㅓ' }]);
    expect(handleInput(desk({ prefix: true }), '\x1b[200~ㅜ\x1b[201~').effects).toEqual([{ type: 'paste', id: 'a', data: 'ㅜ' }]);
  });
});

describe('글 쓰는 화면의 명령 단계', () => {
  it('폴더 등록 확인의 ㅛ는 y, 비교의 AI 고르기의 ㅏㅓ는 k j다', () => {
    const asking = desk({ folder: { ...openFolder().state, proposal: workspaceProposal, pick: 0 } as FolderState });
    expect(steady(handleInput(asking, 'ㅛ'))).toBe(steady(handleInput(asking, 'y')));
    expect(handleInput(asking, 'ㅛ').effects).toHaveLength(1);
    const choosing = desk({ fleets: { ...openFleets(), mode: 'new', form: form({ field: 'option', options: [{}, {}] as never }) } });
    expect(handleInput(choosing, 'ㅓ').state.fleets?.form?.option).toBe(1);
    const project = desk({ plans: { ...openPlans(), mode: 'new', form: { step: 'project', projects: [{ id: '1', name: '1' }, { id: '2', name: '2' }], projectIndex: 0, text: '' } } });
    expect(handleInput(project, 'ㅓ').state.plans?.form?.projectIndex).toBe(1);
  });
});
