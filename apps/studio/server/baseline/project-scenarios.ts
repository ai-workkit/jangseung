import { chmod, lstat, mkdir, readdir, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { CreateDriver, writeProject } from './create-scenarios';
import { createWorld, MINIMAL_FILES, summarizeDocker, type BaselineSnapshot, type Target, type World, type WorldOptions } from './harness';
import { normalizer } from './normalize';
import { detectFixtures } from './project-fixtures';

/**
 * 프로젝트·폴더 라우트의 시나리오(#1300 ①): 목록, 폴더 고르기, 폴더 열기(제안·등록), 빼기, 다시 잇기.
 * 같은 요청을 Node 서버(앞단 + Node)와 Rust 엔진(`--engine rust`, Node 없음)에 보내 응답과 **디스크에 쓰인 글**을 기준 사진으로 고정한다.
 *
 * 폴더는 임시 세계 안에만 만든다. 사진에서 바꾸는 것은 임시 폴더 경로, 시각, 임시 폴더보다 위의 경로 조각(컴퓨터마다 다르다)뿐이다.
 */
export interface ProjectScenario {
  name: string;
  covers: string;
  options?: WorldOptions;
  fixtures?: (world: World) => Promise<void>;
  run: (driver: ProjectDriver) => Promise<void>;
}

const LOCAL_ONLY_ROUTES = [
  ['폴더 목록', 'GET', '/api/folders'],
  ['폴더 열기', 'POST', '/api/projects/open'],
  ['빼기', 'DELETE', '/api/projects/shop'],
  ['다시 잇기', 'POST', '/api/projects/shop/relink'],
] as const;

/** 폴더, 그 안의 만들 파일 자리, 그 자리의 링크가 가리키는 곳 */
const PLACES = [
  ['compose-link', 'compose.b-studio.yaml', '../other/note'],
  ['compose-broken', 'compose.b-studio.yaml', '../other/none'],
  ['dockerfile-link', 'Dockerfile.b-studio', '../other/note'],
  ['dockerfile-broken', 'Dockerfile.b-studio', '../other/none'],
  ['spec-broken', 'studio.yaml', '../other/none'],
] as const;

const PROXY_SECRET = 'project-baseline-proxy-secret-0123456789abcdef';

export class ProjectDriver extends CreateDriver {
  /** 임시 세계 안의 경로 */
  at(...parts: string[]): string {
    return path.join(this.world.root, ...parts);
  }

  async send(step: string, method: string, pathname: string, body?: unknown): Promise<Record<string, unknown>> {
    const text = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
    await this.request(step, method, pathname, text === undefined ? {} : { body: text });
    return (this.exchanges.at(-1)?.body ?? {}) as Record<string, unknown>;
  }

  open(step: string, body: unknown): Promise<Record<string, unknown>> {
    return this.send(step, 'POST', '/api/projects/open', body);
  }

  folders(step: string, query: Record<string, string> = {}): Promise<void> {
    const search = new URLSearchParams(query).toString();
    return this.get(step, `/api/folders${search ? `?${search}` : ''}`);
  }

  /** 폴더 안의 파일을 글 그대로 남긴다(`.git`은 `info/exclude`만). 등록 파일의 키 순서와 줄바꿈까지 견준다 */
  async files(step: string, ...parts: string[]): Promise<void> {
    const root = this.at(...parts);
    const out: Record<string, string> = {};
    const walk = async (dir: string): Promise<void> => {
      for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
        const full = path.join(dir, entry.name);
        const relative = path.relative(root, full);
        if (relative.includes('.git/') && !['.git/info', '.git/info/exclude'].includes(relative)) continue;
        if (entry.isSymbolicLink()) out[relative] = `링크 → ${await readlink(full)}`;
        else if (entry.isDirectory()) await walk(full);
        else out[relative] = await readFile(full, 'utf8');
      }
    };
    if ((await lstat(root).catch(() => undefined))?.isFile()) out['.'] = await readFile(root, 'utf8');
    else await walk(root);
    this.exchanges.push({ step, method: 'OBSERVE', path: parts.join('/'), status: 0, contentType: null, body: out });
  }
}

const REGISTRY = ['home', '.config', 'jangseung', 'projects.json'];

async function writeRegistry(world: World, value: unknown): Promise<void> {
  const file = path.join(world.root, ...REGISTRY);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, typeof value === 'string' ? value : JSON.stringify(value));
}

const spec = (name: string) => ({ ...MINIMAL_FILES, 'studio.yaml': MINIMAL_FILES['studio.yaml']!.replace('name: demo', `name: ${name}`) });
const NEXT_APP = { 'package.json': JSON.stringify({ dependencies: { next: '16.0.0' }, scripts: { test: 'vitest run' } }), 'pnpm-lock.yaml': '' };

export const projectScenarios: ProjectScenario[] = [
  {
    name: 'project-list',
    covers: '프로젝트 목록: 예제 폴더와 등록한 폴더, 읽지 못한 프로젝트의 오류, 사라진 폴더, 같은 id면 예제가 이긴다, 모르는 등록 항목은 건너뛴다. 등록 파일이 깨지면 예제만 보여 준다',
    fixtures: async (world) => {
      await writeProject(path.join(world.projectsDir, 'broken-spec'), { 'studio.yaml': 'version: 1\nname: Bad Name\nservices: {}\n' });
      await writeProject(path.join(world.projectsDir, 'broken-yaml'), { 'studio.yaml': 'version: [1\n' });
      await writeProject(path.join(world.projectsDir, 'no-compose'), { 'studio.yaml': MINIMAL_FILES['studio.yaml']! });
      await writeProject(path.join(world.projectsDir, 'not-a-project'), { 'readme.md': '' });
      await writeProject(path.join(world.projectsDir, 'Upper'), spec('upper'));
      await writeProject(path.join(world.projectsDir, '.hidden'), spec('hidden'));
      await writeFile(path.join(world.projectsDir, 'a-file'), '');
      await writeProject(path.join(world.root, 'work', 'shop'), spec('shop-app'));
      await writeProject(path.join(world.root, 'work', '쇼핑몰'), { 'readme.md': '' });
      await writeFile(path.join(world.root, 'work', 'file'), '');
      await symlink(path.join(world.root, 'work', 'shop'), path.join(world.projectsDir, 'linked'));
      const at = (name: string) => path.join(world.root, 'work', name);
      await writeRegistry(world, {
        version: 1,
        projects: [
          { id: 'shop', path: at('shop'), addedAt: '2026-01-01T00:00:00.000Z' },
          { id: 'gone', path: at('gone'), addedAt: '2026-01-02T00:00:00.000Z' },
          { id: 'under-file', path: at('file/below'), addedAt: '2026-01-02T00:00:00.000Z' },
          { id: 'is-file', path: at('file') },
          { id: 'no-spec', path: at('쇼핑몰') },
          { id: 'nul-path', path: `${at('shop')}\u0000x` },
          { id: 'demo', path: at('shop') },
          { id: 'shop', path: at('gone') },
          { id: 'Bad Id', path: at('shop') },
          { id: 'no-path' },
          { path: at('shop') },
          null,
          5,
          'shop',
        ],
      });
    },
    run: async (driver) => {
      await driver.get('목록', '/api/projects');
      await driver.get('쿼리는 보지 않는다', '/api/projects?limit=1');
      for (const [step, text] of [['깨진 JSON', '{"projects":['], ['빈 파일', ''], ['projects가 배열이 아님', '{"projects":{}}'], ['배열', '[]'], ['null', 'null']] as const) {
        await writeRegistry(driver.world, text);
        await driver.get(`등록 파일: ${step}`, '/api/projects');
      }
    },
  },
  {
    name: 'project-local-only',
    covers: '인증을 켠 서버에서는 폴더를 읽거나 쓰는 네 라우트가 모두 403이고, 본문·경로 검사보다 앞이다. 목록은 답한다. 서명 없는 요청은 401이다',
    options: { env: { JANGSEUNG_AUTH: 'proxy', JANGSEUNG_AUTH_PROXY_SECRET: PROXY_SECRET, JANGSEUNG_AUTH_ADMINS: 'root' } },
    run: async (driver) => {
      const headers = { 'x-b-studio-proxy-secret': PROXY_SECRET, 'x-forwarded-user': 'root' };
      for (const [step, method, pathname] of [['목록', 'GET', '/api/projects'], ...LOCAL_ONLY_ROUTES] as const) {
        await driver.request(`${step}: 서명 없음`, method, pathname, { localToken: false });
        await driver.request(`${step}: 관리자`, method, pathname, { localToken: false, headers, ...(method === 'POST' ? { body: '{"path":5}' } : {}) });
      }
    },
  },
  {
    name: 'project-front-refused',
    covers: '앞단의 거절: 로컬 토큰이 없는 요청, 다른 출처의 바꾸는 요청. 다섯 라우트 모두',
    run: async (driver) => {
      for (const [step, method, pathname] of [['목록', 'GET', '/api/projects'], ...LOCAL_ONLY_ROUTES] as const) {
        await driver.request(`${step}: 로컬 토큰 없음`, method, pathname, { localToken: false });
        if (method !== 'GET') await driver.request(`${step}: 다른 출처`, method, pathname, { headers: { origin: 'https://evil.example' } });
      }
    },
  },
  {
    name: 'folder-browse',
    covers: '폴더 고르기: 폴더만(링크는 폴더를 가리킬 때만), node_modules·.git은 늘 빼고 숨은 폴더는 켤 때만, 한국어 정렬, 스택 실마리, 바로가기, 경로 풀기(~·..·링크·끝 빗금)와 거절',
    fixtures: async (world) => {
      const browse = path.join(world.home, 'browse');
      for (const name of ['가게', '나무', 'apple', 'Banana', 'apple2', 'apple10', '_under', '.hidden', 'node_modules', '.git', '쇼핑 몰', 'ZZZ', 'zeta', 'Étude', '漢字', '10', '9', 'a-b', 'ab']) await mkdir(path.join(browse, name), { recursive: true });
      await writeProject(browse, {
        'a-file.txt': '',
        '.env': 'SECRET=1',
        'next-app/package.json': NEXT_APP['package.json'],
        'next-app/docker-compose.yml': '',
        'next-app/.git/HEAD': '',
        'next-app/studio.yaml': '',
        'vite-app/package.json': JSON.stringify({ devDependencies: { vite: '7' } }),
        'dep-removed/package.json': JSON.stringify({ dependencies: { next: '1' }, devDependencies: { next: '' } }),
        'bad-json/package.json': '{',
        'spring-gradle/build.gradle.kts': 'id("org.springframework.boot")',
        'spring-maven/pom.xml': '<artifactId>spring-boot-starter</artifactId>',
        'fast-req/requirements.txt': 'uvicorn\n  FastAPI==0.1\n',
        'fast-toml/pyproject.toml': 'dependencies = ["fastapi"]',
        'fast-no/requirements.txt': 'fastapi_utils2\nnot-fastapi\n',
        'only-hidden-child/.x/a': '',
        'only-modules/node_modules/a': '',
        'with-child/sub/a': '',
        'with-file/a': '',
      });
      await symlink(path.join(browse, 'with-child'), path.join(browse, 'link-dir'));
      await symlink(path.join(browse, 'a-file.txt'), path.join(browse, 'link-file'));
      await symlink(path.join(browse, 'nowhere'), path.join(browse, 'link-broken'));
      await symlink(path.join(browse, 'link-loop'), path.join(browse, 'link-loop'));
      await mkdir(path.join(world.home, 'Desktop'));
      await writeFile(path.join(world.home, 'Documents'), '');
      await mkdir(path.join(world.home, 'Projects'));
      await mkdir(path.join(world.root, 'many'));
      for (let at = 0; at < 503; at++) await mkdir(path.join(world.root, 'many', `d${at}`));
      await mkdir(path.join(world.root, 'locked'));
      const recent = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'].map((name, at) => ({ id: `r-${name}`, path: path.join(world.root, 'recent', name), addedAt: `2026-01-0${(at * 4) % 9 + 1}T00:00:00.000Z` }));
      for (const entry of recent.slice(1)) await mkdir(entry.path, { recursive: true });
      await writeRegistry(world, { version: 1, projects: [...recent, { id: 'next-app', path: path.join(browse, 'next-app'), addedAt: '2025-01-01T00:00:00.000Z' }] });
    },
    run: async (driver) => {
      await driver.folders('경로가 없으면 홈');
      await driver.folders('빈 경로도 홈', { path: '  ' });
      await driver.folders('하위 폴더', { path: '~/browse' });
      await driver.folders('숨은 폴더도', { path: '~/browse', showHidden: '1' });
      await driver.folders('showHidden은 1만', { path: '~/browse/with-child', showHidden: 'true' });
      await driver.folders('절대 경로와 끝 빗금', { path: `${driver.at('home', 'browse', 'with-child')}/` });
      await driver.folders('위로 가기', { path: '~/browse/with-child/../with-file' });
      await driver.folders('링크는 실제 경로로 푼다', { path: '~/browse/link-dir' });
      await driver.folders('빗금 없는 ~는 홈 아래다', { path: '~browse' });
      await driver.folders('같은 이름이 둘이면 처음 것', { path: '~/browse/with-file' });
      await driver.get('쿼리의 + 는 공백이다', '/api/folders?path=~/browse/%EC%87%BC%ED%95%91+%EB%AA%B0&path=/');
      await driver.folders('500개까지만', { path: driver.at('many') });
      // 500줄을 사진에 싣지 않는다: 수와 이름의 순서만 남긴다
      const many = driver.exchanges.at(-1)!.body as { children: Array<{ name: string }> };
      many.children = [{ name: `${many.children.length}개: ${many.children.map((child) => child.name).join(' ')}` }];
      await driver.folders('상대 경로', { path: 'browse' });
      await driver.folders('점으로 시작하는 상대 경로', { path: '../browse' });
      await driver.folders('없는 폴더', { path: '~/browse/nope' });
      await driver.folders('파일', { path: '~/browse/a-file.txt' });
      await driver.folders('파일 아래', { path: '~/browse/a-file.txt/x' });
      await driver.folders('끊긴 링크', { path: '~/browse/link-broken' });
      await driver.folders('NUL이 든 경로', { path: '/tmp\u0000/x' });
      await chmod(driver.at('locked'), 0o000);
      await driver.folders('읽을 수 없는 폴더', { path: driver.at('locked') });
      await chmod(driver.at('locked'), 0o755);
      await writeRegistry(driver.world, '{');
      await driver.folders('등록 파일이 깨져도 보여 준다', { path: '~/browse/with-child' });
    },
  },
  {
    name: 'project-open-errors',
    covers: '폴더 열기의 입력 검사와 순서: 테스트 명령의 꼴 → 경로 → 폴더. 읽지 못하는 본문은 {}로 본다. apply는 참일 때만 쓴다',
    fixtures: async (world) => writeProject(path.join(world.home, 'shop'), NEXT_APP),
    run: async (driver) => {
      const post = (step: string, body: unknown) => driver.open(step, body);
      await post('본문 없음', undefined);
      await post('깨진 JSON', '{');
      await post('배열', '[]');
      await post('경로가 숫자', { path: 5 });
      await post('경로가 공백', { path: ' \u00a0' });
      await post('상대 경로', { path: 'shop' });
      await post('점으로 시작하는 상대 경로', { path: '../shop' });
      await post('없는 폴더', { path: '~/nope' });
      await post('파일', { path: '~/shop/package.json' });
      await post('빗금 없는 ~는 홈 이름에 붙는다', { path: '~shop' });
      const workspace = (step: string, value: unknown) => post(`workspace: ${step}`, { path: 'shop', workspace: value });
      await workspace('null이면 없는 것', null);
      await workspace('글자', 'npm test');
      await workspace('test 없음', {});
      await workspace('숫자가 든 배열', { test: ['npm', 5] });
      await workspace('65개', { test: Array.from({ length: 65 }, () => 'a') });
      await workspace('64개', { test: Array.from({ length: 64 }, () => 'a') });
      await workspace('4001자', { test: ['a'.repeat(4001)] });
      await workspace('4000자(이모지는 두 자)', { test: ['😀'.repeat(2000)] });
      await workspace('4002자(이모지는 두 자)', { test: ['😀'.repeat(2001)] });
      await workspace('NUL', { test: ['a\u0000'] });
      await post('apply가 글자면 제안만 한다', { path: '~/shop', apply: 'true' });
      await driver.files('제안은 쓰지 않는다', 'home');
    },
  },
  {
    name: 'project-open-detect',
    covers: '폴더의 스택을 알아내 만드는 제안(studio.yaml·compose·Dockerfile의 글까지): Next.js·Vite·Spring Boot·FastAPI·부가 서비스·주소 잇기·지원하지 않는 스택',
    fixtures: async (world) => {
      for (const [name, files] of Object.entries(detectFixtures)) await writeProject(path.join(world.root, 'detect', name), files);
    },
    run: async (driver) => {
      for (const name of Object.keys(detectFixtures)) await driver.open(name, { path: driver.at('detect', name) });
    },
  },
  {
    name: 'project-open-apply',
    covers: '폴더 등록: 쓴 파일과 git 제외 목록, 등록 파일과 서비스 선택의 글, 다시 열기, id 겹침, 코드·테스트만 등록, 이미 있는 studio.yaml, 등록할 수 없는 폴더',
    fixtures: async (world) => {
      const at = (name: string) => path.join(world.root, 'work', name);
      await writeProject(at('shop'), { ...NEXT_APP, '.git/HEAD': '', '.git/info/exclude': '# 내 목록\n*.log' });
      await writeProject(at('other/shop'), { ...NEXT_APP, '.git': 'gitdir: ../x' });
      await writeProject(at('쇼핑몰'), { ...NEXT_APP, '.git/HEAD': '' });
      await writeProject(at('Demo'), { 'go.mod': 'module x' });
      await writeProject(at('with-db'), detectFixtures['spring-compose']!);
      await writeProject(at('has-spec'), spec('has-spec'));
      await writeProject(at('bad-spec'), { 'studio.yaml': 'version: 2\n' });
      await writeProject(at('empty'), { 'readme.md': '' });
      await writeProject(at('blocked'), { ...NEXT_APP, 'Dockerfile.b-studio/x': '' });
      await writeProject(at('stale'), { ...NEXT_APP, 'compose.b-studio.yaml': '# 예전 것', 'Dockerfile.b-studio': '# 예전 것' });
    },
    run: async (driver) => {
      const apply = async (step: string, folder: string, body: Record<string, unknown> = {}) => driver.open(step, { path: driver.at('work', folder), apply: true, ...body });
      await apply('Next.js 앱', 'shop');
      await driver.files('쓴 파일', 'work', 'shop');
      await driver.files('등록 파일', ...REGISTRY);
      await driver.open('등록한 폴더의 제안에는 id가 있다', { path: `${driver.at('work', 'shop')}/` });
      await apply('같은 폴더를 다시 연다(studio.yaml이 있다)', 'shop');
      await apply('같은 이름의 다른 폴더(워크트리는 빼지 않는다)', 'other/shop');
      await apply('한글 이름(git 제외 파일이 없었다)', '쇼핑몰');
      await driver.files('새로 만든 제외 목록', 'work', '쇼핑몰', '.git');
      await apply('지원하지 않는 스택은 테스트 명령 없이 등록하지 않는다', 'Demo');
      await apply('빈 테스트 명령', 'Demo', { workspace: { test: [' '] } });
      await apply('코드·테스트만 등록(예제와 겹치는 id)', 'Demo', { workspace: { test: ['go', 'test', './...', '한글 $X "따옴표"'] } });
      await driver.files('코드·테스트만의 파일', 'work', 'Demo');
      await apply('부가 서비스를 고른다', 'with-db', { selectedInfra: ['redis', 5, 'nope'] });
      await driver.files('서비스 선택', 'home', '.cache', 'jangseung', 'projects');
      await apply('이미 studio.yaml이 있다', 'has-spec');
      await driver.files('있던 파일은 그대로다', 'work', 'has-spec');
      await apply('읽지 못하는 studio.yaml', 'bad-spec');
      await apply('아무것도 없는 폴더', 'empty');
      await driver.files('등록하지 못한 폴더에는 쓰지 않는다', 'work', 'empty');
      await apply('만들 파일 자리에 폴더가 있다', 'blocked');
      await apply('예전에 만든 compose·Dockerfile은 바꾼다', 'stale');
      await driver.files('바뀐 파일', 'work', 'stale');
      await driver.get('목록', '/api/projects');
      await driver.files('마지막 등록 파일', ...REGISTRY);
    },
  },
  {
    name: 'project-open-places',
    covers: '만들 파일의 자리: 링크(끊긴 것도)나 폴더면 열기도 다시 잇기도 400이고 하나도 쓰지 않는다. 링크로 된 하위 폴더는 서비스로 보지 않는다',
    fixtures: async (world) => {
      const at = (...parts: string[]) => path.join(world.root, 'work', ...parts);
      await writeProject(at('other'), { note: '다른 파일', ...NEXT_APP });
      for (const [folder, place, target] of PLACES) {
        await writeProject(at(folder), { ...NEXT_APP, '.git/HEAD': '' });
        await symlink(target, at(folder, place));
      }
      await writeProject(at('folder'), { ...NEXT_APP, 'compose.b-studio.yaml/x': '' });
      await mkdir(at('linked-service'), { recursive: true });
      await symlink('../other', at('linked-service', 'web'));
      await writeRegistry(world, JSON.stringify({ version: 1, projects: [{ id: 'mine', path: at('old'), addedAt: '2026-01-01T00:00:00.000Z' }] }));
    },
    run: async (driver) => {
      const body = (folder: string) => ({ path: driver.at('work', folder), apply: true });
      for (const [folder, place] of PLACES) {
        await driver.open(`열기: ${folder}의 ${place}`, body(folder));
        await driver.send(`다시 잇기: ${folder}의 ${place}`, 'POST', '/api/projects/mine/relink', body(folder));
      }
      await driver.open('자리에 폴더가 있다', body('folder'));
      await driver.open('하위 폴더가 링크다', body('linked-service'));
      await driver.files('어느 폴더에도 쓰지 않았다', 'work');
      await driver.files('등록 파일도 그대로다', ...REGISTRY);
    },
  },
  {
    name: 'project-registry-file',
    covers: '등록 파일을 바꾸기 전에 거른다: 읽지 못하는 파일이면 폴더에도 쓰지 않는다. 모르는 항목과 필드, 짝 없는 서로게이트, 손으로 적은 순서를 지킨다',
    fixtures: async (world) => {
      await writeProject(path.join(world.root, 'work', 'shop'), NEXT_APP);
      await writeProject(path.join(world.root, 'work', 'next'), NEXT_APP);
      await writeRegistry(world, '{"projects":[');
    },
    run: async (driver) => {
      const body = { path: driver.at('work', 'shop'), apply: true };
      const steps: Array<[string, string]> = [['깨진 JSON', '{"projects":['], ['null', 'null'], ['글자', '"a"'], ['projects가 객체', '{"projects":{}}']];
      for (const [step, text] of steps) {
        await writeRegistry(driver.world, text);
        await driver.open(`${step}: 열기`, body);
        await driver.send(`${step}: 빼기`, 'DELETE', '/api/projects/shop');
        await driver.send(`${step}: 다시 잇기`, 'POST', '/api/projects/shop/relink', body);
      }
      await driver.files('폴더에 쓰지 않았다', 'work');
      await driver.files('등록 파일도 그대로다', ...REGISTRY);
      const file = driver.at(...REGISTRY);
      await rm(file);
      await mkdir(file);
      await driver.open('등록 파일 자리에 폴더', body);
      await rm(file, { recursive: true });
      const old = JSON.stringify(driver.at('work', 'old'));
      await writeRegistry(driver.world, `{"note":"내가 적음 \\ud800","version":7,"projects":[{"id":"mine","path":${old},"extra":{"b":1,"a":[1.50,-0,1e21]}},{"id":"Weird Id","path":"/x"},"글자",null,{"id":"shop","path":"/y","memo":"\\udfff","generatedHashes":{"studio.yaml":"old","z":"keep"}}],"2":"숫자 키","1":[],"last":{}}`);
      await driver.open('모르는 것이 든 파일에 더하기', body);
      await driver.files('모르는 항목과 필드가 남는다', ...REGISTRY);
      await driver.send('사라진 폴더의 프로젝트 빼기', 'DELETE', '/api/projects/shop');
      await driver.send('꼴이 다른 id는 등록에 있어도 뺄 수 없다', 'DELETE', '/api/projects/weird-id');
      await driver.files('뺀 뒤', ...REGISTRY);
      await writeRegistry(driver.world, '');
      await driver.open('빈 파일은 빈 목록이다', { path: driver.at('work', 'next'), apply: true });
      await driver.files('빈 파일에서 시작한 등록', ...REGISTRY);
      await writeRegistry(driver.world, '{"projects":null}');
      await driver.open('projects가 null이면 빈 목록이다', { path: driver.at('work', 'next'), apply: true });
    },
  },
  {
    name: 'project-remove-relink',
    covers: '등록한 프로젝트 빼기와 다시 잇기: 예제와 없는 프로젝트의 거절, 열린 세션이 있으면 409, 다른 프로젝트의 폴더면(링크로 가도) 409, id는 그대로 두고 폴더와 파일 해시만 바꾼다. 폴더의 파일은 지우지 않는다',
    fixtures: async (world) => {
      const at = (name: string) => path.join(world.root, 'work', name);
      await writeProject(at('shop'), spec('shop'));
      await writeProject(at('moved'), NEXT_APP);
      await writeProject(at('used'), spec('used'));
      await writeProject(at('bare'), NEXT_APP);
      await writeProject(at('empty'), { 'readme.md': '' });
      await writeProject(at('untouched'), NEXT_APP);
      await symlink(at('used'), at('used-link'));
      await writeRegistry(world, {
        version: 1,
        projects: [
          { id: 'shop', path: at('shop'), addedAt: '2026-01-01T00:00:00.000Z', generatedHashes: { 'studio.yaml': 'old' }, color: 'red' },
          { id: 'used', path: at('used'), addedAt: '2026-01-02T00:00:00.000Z' },
          { id: 'gone', path: at('gone'), addedAt: '2026-01-03T00:00:00.000Z' },
          { id: 'bare', path: at('bare'), addedAt: '2026-01-04T00:00:00.000Z' },
        ],
      });
    },
    run: async (driver) => {
      const relink = (step: string, id: string, folder: string, body: Record<string, unknown> = {}) => driver.send(step, 'POST', `/api/projects/${id}/relink`, { path: driver.at('work', folder), ...body });
      await driver.send('빼기: 예제', 'DELETE', '/api/projects/demo');
      await driver.send('빼기: 없는 프로젝트', 'DELETE', '/api/projects/nope');
      await driver.send('다시 잇기: 경로 없음(없는 프로젝트보다 앞이다)', 'POST', '/api/projects/nope/relink', {});
      await relink('다시 잇기: 예제', 'demo', 'moved');
      await relink('다시 잇기: 없는 프로젝트', 'nope', 'moved');
      await relink('다시 잇기: 없는 폴더', 'shop', 'nope');
      await relink('다시 잇기: 다른 프로젝트의 폴더', 'shop', 'used');
      await relink('다시 잇기: 링크로 가도 같은 폴더다', 'shop', 'used-link');
      await relink('다시 잇기: 다른 프로젝트의 폴더(studio.yaml이 없다)', 'shop', 'bare');
      await driver.files('다른 프로젝트의 폴더에 쓰지 않았다', 'work', 'bare');
      await driver.send('다시 잇기: 예제 폴더', 'POST', '/api/projects/shop/relink', { path: driver.at('projects', 'demo') });
      await relink('다시 잇기: 스택을 모르는 폴더', 'shop', 'empty');
      await driver.files('거절한 요청은 등록을 바꾸지 않는다', ...REGISTRY);

      const session = async (step: string, projectId: string) => {
        const before = driver.exchanges.length;
        await driver.post(step, { projectId });
        const [created] = driver.exchanges.splice(before);
        // 세션의 본문은 여기서 볼 것이 아니다(만들기의 기준 사진이 본다). 만들어졌는지만 남긴다
        driver.exchanges.push({ step, method: 'POST', path: '/api/sessions', status: created!.status, contentType: created!.contentType, body: null });
        return (created!.body as { id: string }).id;
      };
      const id = await session('등록한 프로젝트로 세션을 연다', 'shop');
      await driver.send('열린 세션이 있으면 뺄 수 없다', 'DELETE', '/api/projects/shop');
      await relink('열린 세션이 있으면 다시 이을 수 없다', 'shop', 'untouched');
      await driver.files('폴더에 쓰지 않았다', 'work', 'untouched');
      await relink('열린 세션 거절이 폴더 검사보다 앞이다', 'shop', 'nope');
      const before = driver.exchanges.length;
      await driver.request('세션을 멈춘다', 'DELETE', `/api/sessions/${id}`);
      const [stopped] = driver.exchanges.splice(before);
      driver.exchanges.push({ ...stopped!, path: '/api/sessions/<id>', body: null });

      await relink('같은 폴더로 다시 잇기', 'shop', 'shop');
      await relink('새 폴더로 다시 잇기', 'shop', 'moved');
      await relink('사라진 폴더의 프로젝트를 다시 잇기(코드·테스트만)', 'gone', 'empty', { workspace: { test: ['make', 'test'] } });
      await driver.files('쓴 파일', 'work', 'moved');
      await driver.files('다시 이은 등록 파일', ...REGISTRY);
      await driver.send('빼기', 'DELETE', '/api/projects/shop');
      await driver.send('이미 뺀 프로젝트', 'DELETE', '/api/projects/shop');
      await driver.files('폴더의 파일은 그대로다', 'work', 'moved');
      await driver.files('뺀 등록 파일', ...REGISTRY);
      await driver.get('목록', '/api/projects');
    },
  },
];

/** 임시 폴더 이름과 그 위의 경로 조각, 시각만 바꾼다. 해시는 그대로 둔다(만든 파일의 글이 같은지 보는 값이다) */
function tidy(value: unknown, world: World): unknown {
  if (typeof value === 'string') {
    return value
      .replaceAll(world.root, '<root>')
      .replaceAll(encodeURIComponent(world.root), '<root>')
      .replaceAll(path.basename(world.root), '<world>')
      .replace(/(?<!\d)2\d{3}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g, (time) => (time.endsWith('T00:00:00.000Z') ? time : '<time>'));
  }
  if (Array.isArray(value)) return value.map((item) => tidy(item, world));
  if (value === null || typeof value !== 'object') return value;
  const entries = Object.entries(value).map(([key, inner]) => [tidy(key, world), tidy(inner, world)] as const);
  const out = Object.fromEntries(entries) as Record<string, unknown>;
  // 임시 폴더의 부모(macOS는 /private/tmp, 리눅스는 /tmp)는 컴퓨터마다 다르다. 첫 조각(`/`)과 임시 폴더부터만 남긴다
  if (Array.isArray(out.breadcrumbs)) out.breadcrumbs = (out.breadcrumbs as Array<{ path: string }>).filter((crumb) => crumb.path === '/' || crumb.path.startsWith('<root>'));
  return out;
}

/** 시나리오 하나를 돌려 기준 사진을 만든다. `startTarget`만 바꾸면 같은 시나리오를 Node 서버와 Rust 엔진에 돌릴 수 있다 */
export async function runProjectScenario(scenario: ProjectScenario, startTarget: (world: World) => Promise<Target>): Promise<BaselineSnapshot> {
  const world = await createWorld(scenario.options ?? {});
  let target: Target | undefined;
  try {
    await scenario.fixtures?.(world);
    target = await startTarget(world);
    const driver = new ProjectDriver(target.origin, world);
    await scenario.run(driver);
    await target.stop();
    target = undefined;
    // 등록 파일 옆에 임시 파일이 남지 않는다
    const left = (await readdir(path.join(world.root, ...REGISTRY.slice(0, -1))).catch(() => [])).filter((name) => name.endsWith('.tmp'));
    return {
      http: driver.exchanges.map((exchange) => tidy(exchange, world)) as BaselineSnapshot['http'],
      events: { streams: [] },
      disk: { temporary: left },
      docker: summarizeDocker(await world.dockerCalls(), normalizer(world, '\u0000none', {})),
    } as unknown as BaselineSnapshot;
  } finally {
    await target?.stop();
    await world.cleanup();
  }
}
