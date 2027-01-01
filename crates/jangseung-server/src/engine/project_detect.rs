//! 폴더를 보고 스택을 알아내 제안하는 일(`detectProject`·`withWorkspace`, `apps/studio/lib/server/project-detect.ts`)을 Node와 같은 답으로 옮긴 것(#1300 ①).
//!
//! 읽기만 한다. 왜 이렇게 알아내는지(각 규칙의 까닭과 실제 저장소에서 확인한 사례)는 Node 쪽 파일의 주석이 원본이다. 여기에는 옮기며 달라질 수 있는 것만 적는다.
//! - compose·의존성·환경 변수 판정은 Node가 napi로 부르는 같은 함수(`jangseung_guard::compose_import`)를 부른다.
//! - 정규식은 JS의 뜻으로 옮긴다(`js_regex`): `\s`는 JS 공백, `\w`·`\d`·`\b`는 ASCII, `i`는 ASCII만, `m`의 `^`는 CR·U+2028·U+2029 뒤에서도 맞는다.
//! - 폴더 목록의 순서는 이름의 바이트 순서(libuv `scandir`), `childDirs`는 UTF-16 순서(`.sort()`)다.
//! - 읽는 방식이 갈릴 수 있는 파일을 만나면 없는 것으로 보지 않고 전체를 모른다(`Halt::Unknown`, 501)로 닫는다.
use std::sync::OnceLock;

use jangseung_guard::compose_import as compose;
use jangseung_guard::js::{self, cmp_utf16};
use jangseung_guard::js_json::{object, JsObject, JsValue};
use jangseung_guard::node_path;
use regex::Regex;

use super::project_fs::{read_dir, Halt, Look};

pub(super) const SPEC_FILE: &str = "studio.yaml";
pub(super) const GENERATED_DOCKERFILE: &str = "Dockerfile.b-studio";
pub(super) const CONTAINER_WORKSPACE_ROOT: &str = "/workspace";
pub(super) const GRADLE_USER_HOME: &str = "/gradle-home";
/// `COMPOSE_FILE_CANDIDATES`(`packages/spec/src/compose-import.ts`). 앞쪽이 먼저다
pub(super) const COMPOSE_FILE_CANDIDATES: [&str; 6] = ["compose.yaml", "compose.yml", "docker-compose.yml", "docker-compose.yaml", "docker-compose.dev.yml", "docker-compose.local.yml"];

const IGNORED_DIRS: [&str; 12] = ["node_modules", ".git", ".next", "build", "dist", "target", ".gradle", ".venv", "venv", "__pycache__", ".idea", ".vscode"];
const NOISE_DIR_NAMES: [&str; 11] = ["k6", "tools", "tool", "scripts", "script", "docs", "doc", "examples", "example", "fixtures", "fixture"];
const APP_CONTAINER_DIR_NAMES: [&str; 3] = ["apps", "services", "packages"];
const MAX_DETECTED_SERVICES: usize = 6;
const GRADLE_TEST_CACHE_DIR: &str = "/tmp/gradle-test-cache";

const TEST_GATE_NOTE: &str = "게이트가 이 테스트를 test 단계에서 돌립니다. 너무 느리거나 외부 의존(Testcontainers 등)이 있으면 studio.yaml의 workflow.tests에서 좁히거나 지우세요";
const MOCKITO_AGENT_INIT_NOTE: &str = "Mockito 같은 inline mock 라이브러리가 쓰는 JVM self-attach가 샌드박스의 공유 폴더 마운트에서는 항상 실패해(컨테이너 root가 만든 파일도 소유자가 호스트 uid로 보임), Gradle init 스크립트로 mockito-core를 -javaagent로 붙였습니다(GRADLE_USER_HOME/init.d). 사용자 프로젝트의 테스트 설정은 건드리지 않습니다";
const TEST_MEMORY_INIT_NOTE: &str = "테스트 워커 JVM의 힙(512m)·메타스페이스(256m) 상한을 Gradle init 스크립트로 걸었습니다(GRADLE_USER_HOME/init.d). 기본값은 컨테이너 메모리 한도가 없을 때 VM 전체 메모리 기준으로 자동으로 잡혀, 개발 서버(bootRun)와 같은 컨테이너에서 돌면 메모리 한도를 넘어 컨테이너가 종료될 수 있었습니다. 이미 maxHeapSize를 정했으면 덮어쓰지 않고, 사용자 프로젝트의 테스트 설정은 건드리지 않습니다";
const WORKSPACE_NOTE: &str = "지원 스택이 아니어서 코드·테스트만으로 등록했습니다. 컨테이너는 아무것도 띄우지 않고 기다리며, 게이트는 위 테스트 명령(종료 코드 0이면 통과)으로 완료를 확인합니다. 화면·API·계약 확인은 없습니다";
const NO_TEST_NOTE: &str = "테스트 명령을 찾지 못했습니다";

#[derive(Debug, Clone, PartialEq)]
pub(super) struct Ready {
    pub path: &'static str,
    pub expect_status: Option<u16>,
}

#[derive(Debug, Clone, PartialEq)]
pub(super) struct TestCommand {
    pub command: Vec<String>,
    pub max_attempts: Option<u32>,
}

/// `DetectedService`. `name`은 `nameServices`가 채운다
#[derive(Debug, Clone, PartialEq)]
pub(super) struct Service {
    pub name: String,
    pub template: &'static str,
    pub path: String,
    pub port: f64,
    pub preview: &'static str,
    pub ready: Option<Ready>,
    pub contract: Option<&'static str>,
    pub dockerfile: String,
    pub volumes: JsObject,
    pub environment: JsObject,
    pub depends_on: Vec<String>,
    pub notes: Vec<String>,
    /// `defaultSelected: false`
    pub opted_out: bool,
    pub test_command: Option<TestCommand>,
    /// `mockitoAgentInit`과 `testMemoryInit`은 늘 함께 켜진다(Gradle이고 테스트 명령을 찾음)
    pub gradle_test_init: bool,
    pub includes: Vec<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub(super) struct Candidate {
    label: String,
    source: String,
    command: Vec<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub(super) struct Suggestion {
    language: &'static str,
    image: &'static str,
    candidates: Vec<Candidate>,
    dockerfile: String,
    volumes: JsObject,
    environment: JsObject,
    notes: Vec<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub(super) struct Wiring {
    pub frontend: String,
    pub backend: String,
    pub probe_path: &'static str,
}

/// `ProjectDetection`
#[derive(Debug, Clone, PartialEq)]
pub(super) struct Detection {
    pub folder: String,
    pub name: String,
    pub has_spec: bool,
    pub services: Vec<Service>,
    /// `InfraService`(compose 함수가 돌려준 값 그대로)
    pub infra: Vec<JsValue>,
    pub default_infra: Vec<String>,
    pub warnings: Vec<String>,
    pub wiring: Option<Wiring>,
    pub workspace: Option<Suggestion>,
}

fn strings(items: &[String]) -> JsValue {
    JsValue::Arr(items.iter().map(JsValue::str).collect())
}

pub(super) fn text_of<'a>(value: &'a JsValue, key: &str) -> &'a str {
    value.prop(key).and_then(JsValue::as_str).unwrap_or("")
}

pub(super) fn object_of(value: &JsValue, key: &str) -> JsObject {
    match value.prop(key) {
        Some(JsValue::Obj(found)) => found.clone(),
        _ => JsObject::new(),
    }
}

pub(super) fn list_of(value: &JsValue, key: &str) -> Vec<String> {
    match value.prop(key) {
        Some(JsValue::Arr(items)) => items.iter().map(JsValue::to_js_string).collect(),
        _ => Vec::new(),
    }
}

fn pairs(items: &[(&str, &str)]) -> JsObject {
    let mut out = JsObject::new();
    for (key, value) in items {
        out.set(key, JsValue::str(*value));
    }
    out
}

impl Service {
    fn to_value(&self) -> JsValue {
        let flag = |on: bool| on.then_some(JsValue::Bool(true));
        object(vec![
            ("name", Some(JsValue::str(&self.name))),
            ("template", Some(JsValue::str(self.template))),
            ("path", Some(JsValue::str(&self.path))),
            ("port", Some(JsValue::Num(self.port))),
            ("preview", Some(JsValue::str(self.preview))),
            ("ready", self.ready.as_ref().map(|ready| object(vec![("path", Some(JsValue::str(ready.path))), ("expectStatus", ready.expect_status.map(|status| JsValue::Num(f64::from(status))))]))),
            ("contract", self.contract.map(JsValue::str)),
            ("dockerfile", Some(JsValue::str(&self.dockerfile))),
            ("volumes", Some(JsValue::Obj(self.volumes.clone()))),
            ("environment", Some(JsValue::Obj(self.environment.clone()))),
            ("dependsOn", Some(strings(&self.depends_on))),
            ("notes", Some(strings(&self.notes))),
            ("testCommand", self.test_command.as_ref().map(|test| object(vec![("command", Some(strings(&test.command))), ("maxAttempts", test.max_attempts.map(|times| JsValue::Num(f64::from(times))))]))),
            ("mockitoAgentInit", flag(self.gradle_test_init)),
            ("testMemoryInit", flag(self.gradle_test_init)),
            ("includes", (!self.includes.is_empty()).then(|| strings(&self.includes))),
            ("defaultSelected", self.opted_out.then_some(JsValue::Bool(false))),
        ])
    }
}

impl Suggestion {
    fn to_value(&self) -> JsValue {
        let candidates = self
            .candidates
            .iter()
            .map(|candidate| object(vec![("label", Some(JsValue::str(&candidate.label))), ("source", Some(JsValue::str(&candidate.source))), ("command", Some(strings(&candidate.command)))]))
            .collect();
        object(vec![
            ("language", Some(JsValue::str(self.language))),
            ("image", Some(JsValue::str(self.image))),
            ("candidates", Some(JsValue::Arr(candidates))),
            ("dockerfile", Some(JsValue::str(&self.dockerfile))),
            ("volumes", Some(JsValue::Obj(self.volumes.clone()))),
            ("environment", Some(JsValue::Obj(self.environment.clone()))),
            ("notes", Some(strings(&self.notes))),
        ])
    }
}

impl Detection {
    /// 응답에 싣는 `detection`
    pub fn to_value(&self) -> JsValue {
        object(vec![
            ("folder", Some(JsValue::str(&self.folder))),
            ("name", Some(JsValue::str(&self.name))),
            ("hasSpec", Some(JsValue::Bool(self.has_spec))),
            ("services", Some(JsValue::Arr(self.services.iter().map(Service::to_value).collect()))),
            ("infra", Some(JsValue::Arr(self.infra.clone()))),
            ("defaultInfra", Some(strings(&self.default_infra))),
            ("warnings", Some(strings(&self.warnings))),
            (
                "frontendBackendWiring",
                self.wiring
                    .as_ref()
                    .map(|wiring| object(vec![("frontendService", Some(JsValue::str(&wiring.frontend))), ("backendService", Some(JsValue::str(&wiring.backend))), ("backendProbePath", Some(JsValue::str(wiring.probe_path)))])),
            ),
            ("workspace", self.workspace.as_ref().map(Suggestion::to_value)),
        ])
    }
}

// ───────────────────────── JS와 같은 글자 규칙 ─────────────────────────

/// JS 정규식을 옮긴 글을 Rust 정규식으로 만든다. `\s`·`\w`·`\d`·`\b`를 JS(u 플래그 없음)의 뜻으로 바꾼다
fn js_regex(cell: &'static OnceLock<Regex>, pattern: &str) -> &'static Regex {
    cell.get_or_init(|| compile(pattern))
}

fn compile(pattern: &str) -> Regex {
    let pattern = pattern
        .replace(r"\s", r"[\t\n\x0B\x0C\r \u{A0}\u{1680}\u{2000}-\u{200A}\u{2028}\u{2029}\u{202F}\u{205F}\u{3000}\u{FEFF}]")
        .replace(r"\w", "[0-9A-Za-z_]")
        .replace(r"\d", "[0-9]")
        .replace(r"\b", r"(?-u:\b)")
        // `m` 플래그의 `^`
        .replace("<LINE>", r"(?:^|[\n\r\u{2028}\u{2029}])");
    Regex::new(&pattern).expect("고정된 정규식")
}

macro_rules! re {
    ($pattern:expr) => {{
        static CELL: OnceLock<Regex> = OnceLock::new();
        js_regex(&CELL, $pattern)
    }};
}

/// `sanitize(value)`: studio.yaml의 이름 규칙에 맞춘다. 맞출 수 없으면 빈 글자
pub(super) fn sanitize(value: &str) -> String {
    let lower = value.to_lowercase();
    let cleaned = re!("[^a-z0-9-]+").replace_all(&lower, "-");
    let cleaned = cleaned.trim_start_matches(|c: char| !c.is_ascii_lowercase()).trim_end_matches('-');
    re!("-{2,}").replace_all(cleaned, "-").into_owned()
}

pub(super) fn posix_join(dir: &str, file: &str) -> String {
    if dir == "." { file.to_owned() } else { format!("{}/{file}", dir.trim_end_matches('/')) }
}

pub(super) fn container_work_dir(service_path: &str) -> String {
    if service_path == "." { CONTAINER_WORKSPACE_ROOT.to_owned() } else { format!("{CONTAINER_WORKSPACE_ROOT}/{service_path}") }
}

fn is_noise(name: &str) -> bool {
    NOISE_DIR_NAMES.contains(&name.to_lowercase().as_str())
}

/// `path.extname(name)`(구분자가 없는 이름)
fn extname(name: &str) -> &str {
    match name.rfind('.') {
        Some(at) if at > 0 && name != ".." => &name[at..],
        _ => "",
    }
}

fn join(parts: &[&str]) -> String {
    node_path::join(parts)
}

/// `path.relative(from, to)`(둘 다 절대 경로라 작업 폴더를 쓰지 않는다)
fn relative(from: &str, to: &str) -> String {
    node_path::relative("/", from, to)
}

// ───────────────────────── 알아내기 ─────────────────────────

/// `detectProject(folder)`. `folder`는 절대 경로여야 한다(상대 경로는 Node의 작업 폴더 기준이라 부르는 쪽이 먼저 닫는다)
pub(super) fn detect(folder: &str) -> Result<Detection, Halt> {
    let look = Look::default();
    let result = Detector { look: &look, root: crate::auth::path_resolve(folder, "/") }.run();
    // 확신할 수 없는 것을 하나라도 만났으면 그 뒤의 답은 믿을 수 없다. 던진 오류보다도 앞이다(없는 것으로 보아 난 오류일 수 있다)
    match look.unknown() {
        Some(reason) => Err(Halt::Unknown(reason)),
        None => result,
    }
}

struct Detector<'a> {
    look: &'a Look,
    root: String,
}

/// 프론트엔드가 백엔드 주소를 받는 환경 변수 하나(`FrontendBackendMatch`)
struct BackendRef {
    env_key: String,
    suffix: String,
    server: bool,
    port: Option<f64>,
    from_compose: bool,
    source_file: Option<String>,
}

impl BackendRef {
    fn from_code(found: &JsValue, server: bool, file: &str) -> Self {
        BackendRef { env_key: text_of(found, "envKey").to_owned(), suffix: text_of(found, "suffix").to_owned(), server, port: port_of(found), from_compose: false, source_file: Some(file.to_owned()) }
    }
}

fn port_of(found: &JsValue) -> Option<f64> {
    match found.prop("port") {
        Some(JsValue::Num(port)) => Some(*port),
        _ => None,
    }
}

struct ComposeFile {
    absolute: String,
    relative: String,
}

type Detected = Result<Option<Service>, Halt>;

const FRONTEND_API_CLIENT_CANDIDATES: [&str; 16] = [
    "lib/api.ts",
    "lib/api.js",
    "lib/api.tsx",
    "src/lib/api.ts",
    "src/lib/api.js",
    "app/lib/api.ts",
    "src/api.ts",
    "src/config.ts",
    "src/lib/config.ts",
    "next.config.ts",
    "next.config.js",
    "next.config.mjs",
    "vite.config.ts",
    "vite.config.js",
    ".env.local",
    ".env",
];
const FRONTEND_ASSIGNMENT_FILE_CANDIDATES: [&str; 3] = [".env.example", ".env.local.example", "README.md"];
const FRONTEND_SOURCE_SCAN_DIRS: [&str; 4] = ["app", "src", "lib", "pages"];
const FRONTEND_SOURCE_EXTENSIONS: [&str; 6] = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"];
const MAX_LIGHT_SCAN_FILES: usize = 40;
const MAX_LIGHT_SCAN_DEPTH: usize = 4;

impl Detector<'_> {
    fn text(&self, dir: &str, file: &str) -> Option<String> {
        self.look.read_text(&join(&[dir, file]))
    }

    fn has(&self, dir: &str, file: &str) -> bool {
        self.look.exists(&join(&[dir, file]))
    }

    /// `childDirs(root)`: 읽지 못하면 빈 목록
    fn child_dirs(&self, dir: &str) -> Vec<String> {
        let mut names: Vec<String> =
            read_dir(dir).unwrap_or_default().into_iter().filter(|entry| entry.dir && !entry.name.starts_with('.') && !IGNORED_DIRS.contains(&entry.name.as_str())).map(|entry| entry.name).collect();
        names.sort_by(|a, b| cmp_utf16(a, b));
        names
    }

    fn run(&self) -> Result<Detection, Halt> {
        let root = self.root.as_str();
        if !self.look.is_dir(root) {
            return Err(Halt::Thrown(format!("폴더가 아닙니다: {root}")));
        }
        let mut detection = Detection {
            folder: root.to_owned(),
            name: node_path::basename(root),
            has_spec: self.has(root, SPEC_FILE),
            services: Vec::new(),
            infra: Vec::new(),
            default_infra: Vec::new(),
            warnings: Vec::new(),
            wiring: None,
            workspace: None,
        };
        if detection.has_spec {
            return Ok(detection);
        }

        let child_names = self.child_dirs(root);
        let depth1: Vec<&String> = child_names.iter().filter(|name| !is_noise(name)).collect();
        let mut found = Vec::new();
        for path in std::iter::once(".").chain(depth1.iter().map(|name| name.as_str())) {
            found.extend(self.detect_dir(path)?);
        }
        let deep = match found.iter().position(|service: &Service| service.path == ".") {
            Some(at) => vec![found.swap_remove(at)],
            None => self.with_deeper(&depth1, found)?,
        };
        let included: Vec<String> = deep.iter().flat_map(|service| service.includes.clone()).collect();
        let mut services = deep;
        services.retain(|service| !included.contains(&service.path));
        services.truncate(MAX_DETECTED_SERVICES);
        name_services(&mut services);
        if services.is_empty() {
            detection.warnings.push("Next.js·Vite·Spring Boot·FastAPI 앱을 찾지 못했습니다. 테스트 명령을 하나 골라 코드·테스트만으로 등록하거나 studio.yaml을 직접 쓰세요".to_owned());
            detection.workspace = Some(self.suggest_workspace()?);
            return Ok(detection);
        }

        let compose_file = self.find_compose_file(&child_names);
        let infra = self.detect_infra(&services, compose_file.as_ref())?;
        self.wire_environments(&mut services, &infra)?;
        self.disable_spring_docker_compose(&mut services);
        detection.wiring = self.wire_frontend_backend(&mut services, compose_file.as_ref())?;
        let roots: Vec<String> = services.iter().flat_map(|service| service.depends_on.clone()).collect();
        let mut graph = JsObject::new();
        for service in &infra {
            graph.set(text_of(service, "name"), strings(&list_of(service, "dependsOn")));
        }
        detection.default_infra = jangseung_guard::service_selection::dependency_closure(&roots, &graph).map_err(Halt::Thrown)?;
        detection.services = services;
        detection.infra = infra;
        Ok(detection)
    }

    fn with_deeper(&self, depth1: &[&String], found: Vec<Service>) -> Result<Vec<Service>, Halt> {
        let parents: Vec<String> = found.iter().map(|service| service.path.clone()).collect();
        let mut seen = parents.clone();
        let mut result = found;
        for container in depth1.iter().filter(|name| APP_CONTAINER_DIR_NAMES.contains(&name.as_str())) {
            for child in self.child_dirs(&join(&[&self.root, container])).iter().filter(|name| !is_noise(name)) {
                let path = posix_join(container, child);
                if seen.contains(&path) {
                    continue;
                }
                seen.push(path.clone());
                if let Some(mut service) = self.detect_dir(&path)? {
                    service.notes.insert(0, format!("{container}/ 폴더 아래에서 찾았습니다"));
                    result.push(service);
                }
            }
        }
        for parent in &parents {
            for child in self.child_dirs(&join(&[&self.root, parent])).iter().filter(|name| !is_noise(name)) {
                let path = posix_join(parent, child);
                if seen.contains(&path) {
                    continue;
                }
                seen.push(path.clone());
                if let Some(mut service) = self.detect_dir(&path)? {
                    service.opted_out = true;
                    let mut notes = vec![format!("{parent} 서비스 하위의 별도 빌드로 보여 기본으로는 띄우지 않습니다. 필요하면 서비스 선택에서 켜세요")];
                    if service.test_command.is_some() {
                        notes.push("테스트 명령도 찾았지만, 기본으로 띄우지 않는 서비스라 workflow.tests에는 넣지 않았습니다. 서비스 선택에서 켠 뒤 studio.yaml에 직접 추가하세요".to_owned());
                    }
                    notes.append(&mut service.notes);
                    service.notes = notes;
                    result.push(service);
                }
            }
        }
        Ok(result)
    }

    fn detect_dir(&self, path: &str) -> Detected {
        let dir = join(&[&self.root, path]);
        if let Some(service) = self.detect_node(&dir, path)? {
            return Ok(Some(service));
        }
        if let Some(service) = self.detect_spring(&dir, path)? {
            return Ok(Some(service));
        }
        Ok(self.detect_fast_api(&dir, path))
    }

    // ── Next.js·Vite ──

    fn detect_node(&self, dir: &str, path: &str) -> Detected {
        let Some(pkg) = self.look.read_json(&join(&[dir, "package.json"])).filter(JsValue::truthy) else { return Ok(None) };
        // `{ ...dependencies, ...devDependencies }`: 뒤의 것이 이긴다(거짓인 값이어도)
        let has_dep = |name: &str| pkg.prop("devDependencies").and_then(|deps| deps.prop(name)).or_else(|| pkg.prop("dependencies").and_then(|deps| deps.prop(name))).is_some_and(JsValue::truthy);
        let nextjs = has_dep("next");
        if !nextjs && !has_dep("vite") {
            return Ok(None);
        }
        let workspace_manager = if path == "." { None } else { self.workspace_root_manager()? };
        let manager = workspace_manager.unwrap_or_else(|| self.package_manager(dir, &pkg));
        let lockless = manager == "npm" && !self.has(if workspace_manager.is_some() { &self.root } else { dir }, "package-lock.json");
        let install = match manager {
            _ if lockless => "npm install",
            "pnpm" => "pnpm install --frozen-lockfile",
            "yarn" => "yarn install --frozen-lockfile",
            _ => "npm ci",
        };
        let exec = match manager {
            "pnpm" => "pnpm exec",
            "yarn" => "yarn",
            _ => "npx",
        };
        let port: u16 = if nextjs { 3000 } else { 5173 };
        let dev_flags = if nextjs { format!("--hostname 0.0.0.0 --port {port}") } else { format!("--host 0.0.0.0 --port {port} --strictPort") };
        let has_script = |name: &str| pkg.prop("scripts").and_then(|scripts| scripts.prop(name)).is_some_and(|script| script.as_str().is_some());
        let has_dev = has_script("dev");
        let dev = if has_dev { format!("{manager} run dev -- {dev_flags}") } else { format!("{exec} {} {dev_flags}", if nextjs { "next dev" } else { "vite" }) };
        let mut notes = Vec::new();
        if lockless {
            notes.push("잠금 파일이 없어 npm install로 설치합니다(버전이 달라질 수 있습니다)".to_owned());
        }
        if has_dev {
            notes.push("package.json의 dev 스크립트를 그대로 씁니다. 포트는 PORT 환경 변수로 맞춥니다(스크립트가 다른 방식으로 포트를 읽으면 studio.yaml의 port에 맞추세요)".to_owned());
        }
        let test_command = has_script("test").then(|| TestCommand { command: vec![manager.to_owned(), "run".to_owned(), "test".to_owned()], max_attempts: None });
        if test_command.is_some() {
            notes.push(TEST_GATE_NOTE.to_owned());
            notes.push("한 번 실행하고 끝나는 형태가 아니면(예: CI 환경 변수가 없을 때 watch 모드로 멈추는 react-scripts test) 10분 타임아웃 뒤에야 실패로 알립니다. 필요하면 test 스크립트를 한 번 실행하고 끝나는 형태로 맞추세요".to_owned());
        }
        let command = if workspace_manager.is_some() {
            notes.push("pnpm/npm/yarn 워크스페이스로 보여 의존성 설치를 저장소 루트에서 합니다(잠금 파일이 루트에 있습니다)".to_owned());
            format!("cd {CONTAINER_WORKSPACE_ROOT} && {install} && cd {} && exec {dev}", container_work_dir(path))
        } else {
            format!("{install} && exec {dev}")
        };
        let mut volumes = pairs(&[("node-modules", "node_modules")]);
        if nextjs {
            volumes.set("next", JsValue::str(".next"));
        }
        if manager == "pnpm" {
            volumes.set("pnpm-store", JsValue::str("/cache/pnpm"));
        }
        let port_text = port.to_string();
        Ok(Some(Service {
            name: String::new(),
            template: if nextjs { "nextjs" } else { "vite" },
            path: path.to_owned(),
            port: f64::from(port),
            preview: "browser",
            ready: Some(Ready { path: "/", expect_status: None }),
            contract: None,
            dockerfile: [
                "# jangseung이 만든 개발용 이미지. 소스는 compose에서 마운트하고 의존성은 컨테이너 안에서 설치한다",
                "FROM node:22-bookworm-slim",
                "",
                "RUN corepack enable",
                &format!("WORKDIR {CONTAINER_WORKSPACE_ROOT}"),
                "ENV NEXT_TELEMETRY_DISABLED=1 \\",
                "    COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \\",
                "    npm_config_update_notifier=false \\",
                "    npm_config_store_dir=/cache/pnpm",
                "",
                &format!("EXPOSE {port}"),
                &format!("CMD [\"sh\", \"-c\", \"{command}\"]"),
                "",
            ]
            .join("\n"),
            volumes,
            environment: if has_dev { pairs(&[("PORT", &port_text)]) } else { JsObject::new() },
            depends_on: Vec::new(),
            notes,
            opted_out: false,
            test_command,
            gradle_test_init: false,
            includes: Vec::new(),
        }))
    }

    fn workspace_root_manager(&self) -> Result<Option<&'static str>, Halt> {
        if self.has(&self.root, "pnpm-workspace.yaml") {
            return Ok(Some("pnpm"));
        }
        let Some(pkg) = self.look.read_json(&join(&[&self.root, "package.json"])).filter(JsValue::truthy) else { return Ok(None) };
        match &pkg {
            JsValue::Obj(fields) if fields.contains_key("workspaces") => Ok(Some(self.package_manager(&self.root, &pkg))),
            JsValue::Obj(_) | JsValue::Arr(_) => Ok(None),
            // `'workspaces' in 5`는 TypeError다. 그 글에는 값이 실린다
            _ => Err(Halt::Unknown("저장소 루트의 package.json이 객체가 아닙니다".to_owned())),
        }
    }

    fn package_manager(&self, dir: &str, pkg: &JsValue) -> &'static str {
        let declared = pkg.prop("packageManager").and_then(JsValue::as_str).and_then(|value| value.split('@').next());
        for known in ["pnpm", "yarn", "npm"] {
            if declared == Some(known) {
                return known;
            }
        }
        if self.has(dir, "pnpm-lock.yaml") {
            "pnpm"
        } else if self.has(dir, "yarn.lock") {
            "yarn"
        } else {
            "npm"
        }
    }

    // ── Spring Boot ──

    fn detect_spring(&self, dir: &str, path: &str) -> Detected {
        let gradle = ["build.gradle.kts", "build.gradle"].into_iter().find(|file| self.has(dir, file)).and_then(|file| self.text(dir, file));
        let pom = self.text(dir, "pom.xml");
        let is_gradle = gradle.as_ref().is_some_and(|text| text.contains("org.springframework.boot"));
        let is_maven = !is_gradle && pom.as_ref().is_some_and(|text| text.contains("spring-boot"));
        if !is_gradle && !is_maven {
            return Ok(None);
        }
        let build = if is_gradle { gradle } else { pom }.unwrap_or_default();
        let tool = if is_gradle { "Gradle" } else { "Maven" };
        let java = js::number_to_string(java_version(&build).unwrap_or(21.0));
        let port = self.spring_port(dir).unwrap_or(8080.0);
        let mut notes = Vec::new();
        let springdoc = build.contains("springdoc-openapi");
        let ready = if build.contains("spring-boot-starter-actuator") {
            Ready { path: "/actuator/health", expect_status: None }
        } else if springdoc {
            Ready { path: "/v3/api-docs", expect_status: None }
        } else {
            notes.push("상태 확인 경로를 몰라 \"/\"가 404를 돌려주면 준비된 것으로 봅니다. actuator를 넣거나 studio.yaml의 ready를 고치세요".to_owned());
            Ready { path: "/", expect_status: Some(404) }
        };
        let wrapper_dir = self.find_wrapper_dir(dir, if is_gradle { "gradlew" } else { "mvnw" });
        let wrapper_relative = wrapper_dir.as_ref().map(|found| Some(relative(&self.root, found)).filter(|value| !value.is_empty()).unwrap_or_else(|| ".".to_owned()));
        // 래퍼가 상위 폴더에 있을 때: (그 폴더에서 본 서비스 폴더, 컨테이너 안 래퍼 폴더, 루트 기준 래퍼 폴더)
        let ancestor = match (&wrapper_dir, &wrapper_relative) {
            (Some(found), Some(wrapper_path)) if wrapper_path != path => Some((relative(found, dir), container_work_dir(wrapper_path), wrapper_path.clone())),
            _ => None,
        };
        let wrapper = wrapper_dir.is_some();
        let run = match &ancestor {
            Some((sub, work_dir, _)) => {
                let command = if is_gradle { format!("./gradlew -p {sub} bootRun --no-daemon --console=plain") } else { format!("./mvnw -f {sub} spring-boot:run -q") };
                format!("CMD [\"sh\", \"-c\", \"cd {work_dir} && exec {command}\"]")
            }
            None => match (is_gradle, wrapper) {
                (true, true) => r#"CMD ["./gradlew", "bootRun", "--no-daemon", "--console=plain"]"#,
                (true, false) => r#"CMD ["gradle", "bootRun", "--no-daemon", "--console=plain"]"#,
                (false, true) => r#"CMD ["./mvnw", "-q", "spring-boot:run"]"#,
                (false, false) => r#"CMD ["mvn", "-q", "spring-boot:run"]"#,
            }
            .to_owned(),
        };
        let image = match (wrapper, is_gradle) {
            (true, _) => format!("eclipse-temurin:{java}-jdk"),
            (false, true) => format!("gradle:jdk{java}"),
            (false, false) => format!("maven:3-eclipse-temurin-{java}"),
        };
        let test_command = spring_test_command(is_gradle, wrapper, ancestor.as_ref().map(|(sub, work_dir, _)| (sub.as_str(), work_dir.as_str())));
        notes.push(TEST_GATE_NOTE.to_owned());
        if is_gradle {
            notes.push(MOCKITO_AGENT_INIT_NOTE.to_owned());
            notes.push(TEST_MEMORY_INIT_NOTE.to_owned());
        }
        if !wrapper {
            notes.push(format!("이 폴더와 상위 폴더 어디에도 {tool} 래퍼가 없어 {image} 이미지의 도구로 실행합니다. 이미지의 버전이 실제 쓰는 버전과 다르면 빌드가 달라질 수 있습니다"));
        } else if let Some((sub, _, wrapper_path)) = &ancestor {
            let place = if wrapper_path == "." { "저장소 루트" } else { wrapper_path };
            let command = if is_gradle { format!("./gradlew -p {sub} bootRun") } else { format!("./mvnw -f {sub} spring-boot:run") };
            notes.push(format!("{tool} 래퍼가 이 폴더에 없어 {place}의 래퍼로 실행합니다: {command}"));
        }
        if !wrapper && is_gradle && path != "." && !self.has(dir, "settings.gradle.kts") && !self.has(dir, "settings.gradle") && self.is_gradle_subproject(path) {
            notes.push(format!(
                "저장소 루트의 settings.gradle(.kts)이 이 폴더를 서브프로젝트로 포함하는 것으로 보입니다. 지금은 이 폴더에서 바로 실행합니다 — 루트에만 Gradle 래퍼·settings.gradle이 있는 진짜 멀티 모듈 빌드라면 실패할 수 있으니, studio.yaml의 path를 저장소 루트로 옮기고 bootRun·test 명령에 `:{path}:작업`처럼 서브프로젝트 경로를 직접 적으세요"
            ));
        }
        let includes = self.extra_module_paths(dir, path, is_gradle);
        if !includes.is_empty() {
            notes.push(format!(
                "{}가 이 서비스 폴더 밖 {}을(를) 가리켜 includes에 더했습니다. 같은 빌드·테스트에 포함되는 경로입니다(재시작·게이트 재확인 대상도 이 서비스와 같아집니다). 틀렸으면 studio.yaml에서 고치세요",
                if is_gradle { "settings.gradle(.kts)의 include" } else { "pom.xml의 <modules>" },
                includes.join(", ")
            ));
        }
        notes.push("첫 기동은 의존성을 받느라 몇 분 걸릴 수 있습니다".to_owned());
        let mut dockerfile = vec![
            "# jangseung이 만든 개발용 이미지. 소스는 compose에서 마운트하고, 의존성은 첫 기동 때 받는다(프록시 설정은 샌드박스가 넣는다)".to_owned(),
            format!("FROM {image}"),
            String::new(),
            format!("WORKDIR {CONTAINER_WORKSPACE_ROOT}"),
        ];
        if is_gradle {
            dockerfile.extend([format!("ENV GRADLE_USER_HOME={GRADLE_USER_HOME}"), String::new()]);
        }
        dockerfile.extend([format!("EXPOSE {}", js::number_to_string(port)), run, String::new()]);
        Ok(Some(Service {
            name: String::new(),
            template: "spring-boot",
            path: path.to_owned(),
            port,
            preview: if springdoc { "openapi" } else { "browser" },
            ready: Some(ready),
            contract: springdoc.then_some("/v3/api-docs"),
            dockerfile: dockerfile.join("\n"),
            volumes: if is_gradle { pairs(&[("gradle-home", GRADLE_USER_HOME), ("gradle-project", ".gradle"), ("build", "build")]) } else { pairs(&[("maven-home", "/root/.m2"), ("target", "target")]) },
            environment: JsObject::new(),
            depends_on: Vec::new(),
            notes,
            opted_out: false,
            test_command: Some(test_command),
            gradle_test_init: is_gradle,
            includes,
        }))
    }

    fn spring_port(&self, dir: &str) -> Option<f64> {
        let resources = join(&[dir, "src/main/resources"]);
        let properties = self.text(&resources, "application.properties");
        let yaml = self.text(&resources, "application.yml").or_else(|| self.text(&resources, "application.yaml"));
        let from = |re: &Regex, text: &Option<String>| text.as_ref().and_then(|text| re.captures(text)).map(|caps| js::to_number(&caps[1]));
        from(re!(r"<LINE>\s*server\.port\s*=\s*(\d+)"), &properties).or_else(|| from(re!(r"server:\s*\n\s+port:\s*(\d+)"), &yaml))
    }

    fn find_wrapper_dir(&self, dir: &str, wrapper: &str) -> Option<String> {
        let mut current = crate::auth::path_resolve(dir, "/");
        loop {
            if self.has(&current, wrapper) {
                return Some(current);
            }
            // `dir`는 늘 `root`이거나 그 아래다. 파일 시스템 루트까지 올라가면 멈춘다
            if current == self.root || current == "/" {
                return None;
            }
            current = node_path::dirname(&current);
        }
    }

    fn is_gradle_subproject(&self, path: &str) -> bool {
        let settings = self.text(&self.root, "settings.gradle.kts").or_else(|| self.text(&self.root, "settings.gradle")).unwrap_or_default();
        // 폴더 이름은 글자 그대로 찾는다
        !settings.is_empty() && Regex::new(&format!("['\"]:?{}['\"]", regex::escape(path))).is_ok_and(|re| re.is_match(&settings))
    }

    fn extra_module_paths(&self, dir: &str, path: &str, is_gradle: bool) -> Vec<String> {
        let mut extra = Vec::new();
        let mut add = |module: String| {
            let candidate = relative(&self.root, &module);
            if !(path == "." || candidate == path || candidate.starts_with(&format!("{path}/"))) {
                extra.push(candidate);
            }
        };
        if is_gradle {
            let settings = self.text(dir, "settings.gradle.kts").or_else(|| self.text(dir, "settings.gradle")).unwrap_or_default();
            // 같은 모듈을 두 번 바꾸면 뒤의 것이 이긴다(`Map.set`)
            let overrides: Vec<(String, String)> =
                re!(r#"project\(['"]:?([^'"]+)['"]\)\.projectDir\s*=\s*(?:file|File)\(['"]([^'"]+)['"]\)"#).captures_iter(&settings).map(|caps| (caps[1].to_owned(), caps[2].to_owned())).collect();
            for module in gradle_included_modules(&settings) {
                let target = match overrides.iter().rev().find(|(name, _)| *name == module) {
                    Some((_, target)) => target.clone(),
                    None => module.split(':').filter(|part| !part.is_empty()).collect::<Vec<_>>().join("/"),
                };
                add(join(&[dir, &target]));
            }
        } else {
            let pom = self.text(dir, "pom.xml").unwrap_or_default();
            if let Some(block) = re!(r"(?s)<modules>(.*?)</modules>").captures(&pom) {
                for module in re!("<module>([^<]+)</module>").captures_iter(&block[1]) {
                    add(join(&[dir, js::trim(&module[1])]));
                }
            }
        }
        extra
    }

    // ── FastAPI ──

    fn detect_fast_api(&self, dir: &str, path: &str) -> Option<Service> {
        let requirements = self.text(dir, "requirements.txt");
        let pyproject = self.text(dir, "pyproject.toml");
        let (req, toml) = (requirements.as_deref().unwrap_or(""), pyproject.as_deref().unwrap_or(""));
        if !has_fast_api(req, toml) {
            return None;
        }
        let entry = ["main.py", "app.py", "app/main.py", "src/main.py", "api/main.py"].into_iter().find_map(|file| {
            let text = self.text(dir, file)?;
            let caps = re!(r"<LINE>(\w+)\s*=\s*FastAPI\(").captures(&text)?;
            Some(format!("{}:{}", file.trim_end_matches(".py").replace('/', "."), &caps[1]))
        });
        let mut notes = Vec::new();
        if entry.is_none() {
            notes.push("FastAPI 앱을 만드는 파일을 찾지 못해 main:app으로 실행합니다. 다르면 Dockerfile.b-studio를 고치세요".to_owned());
        }
        // 빈 requirements.txt는 거짓이다
        let install = if req.is_empty() { "pip install --no-cache-dir uv && uv pip install --system -r pyproject.toml" } else { "pip install --no-cache-dir -r requirements.txt" };
        let has_pytest = re!(r"(^|\n)\s*(?i-u:pytest)\b").is_match(req) || re!(r#"["'](?i-u:pytest)"#).is_match(toml) || re!(r"(^|\n)\s*(?i-u:pytest)\s*=").is_match(toml);
        if has_pytest {
            notes.push(TEST_GATE_NOTE.to_owned());
            if re!("(?i-u:testcontainers)").is_match(&format!("{req}\n{toml}")) {
                notes.push("Testcontainers 의존성을 찾았습니다. 테스트가 도커를 더 띄우려 하면(도커-인-도커) 샌드박스 안에서는 도커 소켓이 없어 실패할 수 있습니다 — 그러면 workflow.tests에서 이 테스트를 빼세요".to_owned());
            }
        }
        let target = entry.unwrap_or_else(|| "main:app".to_owned());
        Some(Service {
            name: String::new(),
            template: "fastapi",
            path: path.to_owned(),
            port: 8000.0,
            preview: "openapi",
            ready: Some(Ready { path: "/openapi.json", expect_status: None }),
            contract: Some("/openapi.json"),
            dockerfile: [
                "# jangseung이 만든 개발용 이미지. 소스는 compose에서 마운트하고 의존성은 컨테이너 안에서 설치한다",
                "FROM python:3.12-slim",
                "",
                &format!("WORKDIR {CONTAINER_WORKSPACE_ROOT}"),
                "ENV PYTHONDONTWRITEBYTECODE=1 PIP_DISABLE_PIP_VERSION_CHECK=1",
                "",
                "EXPOSE 8000",
                &format!("CMD [\"sh\", \"-c\", \"{install} && exec uvicorn {target} --reload --host 0.0.0.0 --port 8000\"]"),
                "",
            ]
            .join("\n"),
            volumes: JsObject::new(),
            environment: JsObject::new(),
            depends_on: Vec::new(),
            notes,
            opted_out: false,
            test_command: has_pytest.then(|| TestCommand { command: vec!["pytest".to_owned()], max_attempts: None }),
            gradle_test_init: false,
            includes: Vec::new(),
        })
    }

    // ── 부가 서비스 ──

    fn find_compose_file(&self, child_names: &[String]) -> Option<ComposeFile> {
        std::iter::once(".").chain(child_names.iter().map(String::as_str)).find_map(|path| {
            let dir = join(&[&self.root, path]);
            let present: Vec<&str> = COMPOSE_FILE_CANDIDATES.into_iter().filter(|file| self.has(&dir, file)).collect();
            let picked = present.iter().find(|file| !compose::is_prod_compose_file(file)).or(present.first())?;
            Some(ComposeFile { absolute: join(&[&dir, picked]), relative: posix_join(path, picked) })
        })
    }

    fn detect_infra(&self, services: &[Service], compose_file: Option<&ComposeFile>) -> Result<Vec<JsValue>, Halt> {
        if let Some(file) = compose_file {
            if let Some(text) = self.look.read_text(&file.absolute).filter(|text| !text.is_empty()) {
                let imported = compose::import_supporting_services(&text, &file.relative);
                let Some(JsValue::Arr(imported)) = imported.prop("services") else { return Ok(Vec::new()) };
                return imported.iter().map(|service| self.finalize_imported(service, &file.relative)).collect();
            }
        }
        for service in services.iter().filter(|service| matches!(service.template, "spring-boot" | "fastapi")) {
            if compose::suggests_postgres_need(service.template, &self.dependency_text(service)) {
                let found = if service.template == "spring-boot" { "JPA + postgresql 드라이버" } else { "psycopg/SQLAlchemy" };
                let reason = format!("{}에서 postgres 관련 의존성({found})을 찾았는데, 폴더에 부가 서비스를 선언한 compose 파일이 없어 새로 제안합니다", service.name);
                return Ok(vec![compose::propose_postgres_service(&service.name, &reason, "db")]);
            }
        }
        Ok(Vec::new())
    }

    fn finalize_imported(&self, service: &JsValue, compose_relative: &str) -> Result<JsValue, Halt> {
        let mut next = service.clone();
        if compose::needs_dev_default_credentials(text_of(&next, "engine"), &object_of(&next, "environment")) {
            let env_files = list_of(&next, "envFiles");
            let dir = node_path::dirname(compose_relative);
            let note = if env_files.is_empty() {
                "접속 정보(비밀번호 등)를 compose에서 찾지 못해 개발용 값을 넣었습니다".to_owned()
            } else if env_files.iter().any(|file| self.look.exists(&join(&[&self.root, &dir, file]))) {
                // 있는지만 본다. `.env`의 내용은 읽지 않는다
                format!("원래 compose는 env_file({})로 받는데, 샌드박스 복사본에는 .env가 들어가지 않아 개발용 값을 넣었습니다", env_files.join(", "))
            } else {
                format!("원래 compose는 env_file({})로 받는데 저장소에 없어 개발용 값을 넣었습니다", env_files.join(", "))
            };
            next = compose::with_dev_default_credentials(&next, &note).map_err(Halt::Thrown)?;
        }
        compose::with_default_healthcheck(&next).map_err(Halt::Thrown)
    }

    fn dependency_text(&self, service: &Service) -> String {
        let dir = join(&[&self.root, &service.path]);
        if service.template == "spring-boot" {
            return self.text(&dir, "build.gradle.kts").or_else(|| self.text(&dir, "build.gradle")).or_else(|| self.text(&dir, "pom.xml")).unwrap_or_default();
        }
        format!("{}\n{}", self.text(&dir, "requirements.txt").unwrap_or_default(), self.text(&dir, "pyproject.toml").unwrap_or_default())
    }

    fn config_text(&self, service: &Service) -> String {
        let dir = join(&[&self.root, &service.path]);
        if service.template == "spring-boot" {
            let resources = join(&[&dir, "src/main/resources"]);
            let properties = self.text(&resources, "application.properties").unwrap_or_default();
            let yaml = self.text(&resources, "application.yml").or_else(|| self.text(&resources, "application.yaml")).unwrap_or_default();
            return format!("{properties}\n{yaml}");
        }
        let env_example = [".env.example", ".env.sample", ".env.local.example"].into_iter().find_map(|file| self.text(&dir, file).filter(|text| !text.is_empty())).unwrap_or_default();
        if service.template == "fastapi" { format!("{}\n{env_example}", self.dependency_text(service)) } else { env_example }
    }

    fn wire_environments(&self, services: &mut [Service], infra: &[JsValue]) -> Result<(), Halt> {
        if infra.is_empty() {
            return Ok(());
        }
        let infra = JsValue::Arr(infra.to_vec());
        for service in services {
            let refs = compose::detect_env_references(&self.config_text(service));
            let wired = compose::wire_app_environment(service.template, &refs, &infra).map_err(Halt::Thrown)?;
            let (environment, depends_on) = (object_of(&wired, "environment"), list_of(&wired, "dependsOn"));
            if depends_on.is_empty() && environment.entries().is_empty() {
                continue;
            }
            service.environment = environment;
            service.depends_on = depends_on;
            service.notes.extend(list_of(&wired, "notes"));
        }
        Ok(())
    }

    fn disable_spring_docker_compose(&self, services: &mut [Service]) {
        for service in services.iter_mut().filter(|service| service.template == "spring-boot") {
            if self.dependency_text(service).contains("spring-boot-docker-compose") {
                service.environment.set("SPRING_DOCKER_COMPOSE_ENABLED", JsValue::str("false"));
                service.notes.push("spring-boot-docker-compose가 있어 샌드박스에서는 끕니다(SPRING_DOCKER_COMPOSE_ENABLED=false). 부가 서비스는 jangseung이 띄웁니다".to_owned());
            }
        }
    }

    // ── 프론트엔드에서 백엔드 주소 ──

    fn light_source_files(&self, service_dir: &str) -> Vec<String> {
        fn collect(dir: &str, path: &str, depth: usize, files: &mut Vec<String>) {
            if depth > MAX_LIGHT_SCAN_DEPTH || files.len() >= MAX_LIGHT_SCAN_FILES {
                return;
            }
            for entry in read_dir(dir).unwrap_or_default() {
                if files.len() >= MAX_LIGHT_SCAN_FILES {
                    return;
                }
                if entry.dir {
                    if !entry.name.starts_with('.') && !IGNORED_DIRS.contains(&entry.name.as_str()) && !is_noise(&entry.name) {
                        collect(&join(&[dir, &entry.name]), &posix_join(path, &entry.name), depth + 1, files);
                    }
                } else if FRONTEND_SOURCE_EXTENSIONS.contains(&extname(&entry.name)) {
                    files.push(posix_join(path, &entry.name));
                }
            }
        }
        let mut files = Vec::new();
        for top in FRONTEND_SOURCE_SCAN_DIRS {
            collect(&join(&[service_dir, top]), top, 0, &mut files);
        }
        files
    }

    fn frontend_backend_ref(&self, service: &Service, compose_text: Option<&str>) -> Result<Option<BackendRef>, Halt> {
        if let Some(original) = compose_text.and_then(|text| compose::original_compose_service_for(text, &service.path, &service.name)) {
            if let Some(found) = compose::detect_backend_url_env_from_environment(&object_of(&original, "environment")).map_err(Halt::Thrown)? {
                return Ok(Some(BackendRef { env_key: text_of(&found, "envKey").to_owned(), suffix: text_of(&found, "suffix").to_owned(), server: false, port: None, from_compose: true, source_file: None }));
            }
        }
        let dir = join(&[&self.root, &service.path]);
        let read = |file: &str| self.text(&dir, file).filter(|text| !text.is_empty());
        let from_code = |file: &str| {
            let text = read(file)?;
            if let Some(found) = compose::detect_backend_url_env_from_code(&text) {
                return Some(BackendRef::from_code(&found, false, file));
            }
            compose::detect_server_backend_url_env_from_code(&text).map(|found| BackendRef::from_code(&found, true, file))
        };
        if let Some(found) = FRONTEND_API_CLIENT_CANDIDATES.into_iter().find_map(from_code) {
            return Ok(Some(found));
        }
        for file in FRONTEND_ASSIGNMENT_FILE_CANDIDATES {
            let Some(text) = read(file) else { continue };
            let blocks: Vec<&str> = if file == "README.md" { re!(r"(?s)```[^\n]*\n(.*?)```").captures_iter(&text).map(|caps| caps.get(1).map_or("", |block| block.as_str())).collect() } else { vec![&text] };
            for block in blocks {
                if let Some(found) = compose::detect_backend_url_env_from_assignments(block) {
                    let public = matches!(found.prop("public"), Some(JsValue::Bool(true)));
                    return Ok(Some(BackendRef::from_code(&found, !public, file)));
                }
            }
        }
        Ok(self.light_source_files(&dir).iter().find_map(|file| from_code(file)))
    }

    fn wire_frontend_backend(&self, services: &mut [Service], compose_file: Option<&ComposeFile>) -> Result<Option<Wiring>, Halt> {
        let Some(front) = services.iter().position(|service| matches!(service.template, "nextjs" | "vite")) else { return Ok(None) };
        let candidates: Vec<usize> = (0..services.len()).filter(|at| *at != front && !services[*at].opted_out).collect();
        if candidates.is_empty() {
            return Ok(None);
        }
        let compose_text = compose_file.and_then(|file| self.look.read_text(&file.absolute)).filter(|text| !text.is_empty());
        let Some(found) = self.frontend_backend_ref(&services[front], compose_text.as_deref())? else { return Ok(None) };
        let back = match found.port {
            Some(port) if candidates.len() > 1 => {
                let matches: Vec<usize> = candidates.iter().copied().filter(|at| services[*at].port == port).collect();
                (matches.len() == 1).then(|| matches[0])
            }
            _ => Some(candidates[0]),
        };
        let Some(back) = back else {
            services[front].notes.push(format!("변수 {}가 백엔드 주소로 보이지만 어느 서비스인지 몰라 채우지 않았습니다", found.env_key));
            return Ok(None);
        };
        let (backend_name, backend_port, backend_path) = (services[back].name.clone(), js::number_to_string(services[back].port), services[back].path.clone());
        let value = if found.server { format!("http://{backend_name}:{backend_port}{}", found.suffix) } else { format!("{}{}", jangseung_guard::public_url::placeholder(&backend_name), found.suffix) };
        let frontend = &mut services[front];
        frontend.environment.set(&found.env_key, JsValue::str(&value));
        if !frontend.depends_on.contains(&backend_name) {
            frontend.depends_on.push(backend_name.clone());
        }
        let how = if found.server { format!("컨테이너 사이 주소({value})로 바로 연결합니다") } else { "샌드박스 주소로 자동 연결합니다".to_owned() };
        let guessed = if found.from_compose {
            String::new()
        } else {
            let source = found.source_file.as_ref().map(|file| format!(": {file}의 기본값")).unwrap_or_default();
            format!(" (원본 compose에 선언돼 있지 않아 코드에서 추정했습니다{source}. 다른 변수를 쓰면 {} 대신 studio.yaml의 값을 고치세요)", found.env_key)
        };
        frontend.notes.push(format!("{}가 {backend_name} 주소를 {}로 받습니다 — {how}{guessed}", frontend.name, found.env_key));
        let frontend_name = frontend.name.clone();

        if let (Some(text), Some(file)) = (&compose_text, compose_file) {
            let original = compose::original_compose_service_for(text, &backend_path, &backend_name);
            let cors = original.map(|service| compose::cors_environment_from(&object_of(&service, "environment")));
            if let Some(JsValue::Obj(cors)) = cors.filter(|cors| matches!(cors, JsValue::Obj(found) if !found.entries().is_empty())) {
                let backend = &mut services[back];
                let mut keys = Vec::new();
                for (key, value) in cors.entries_js_order() {
                    backend.environment.set(key, value.clone());
                    keys.push(key.to_owned());
                }
                backend.notes.push(format!("CORS 허용 출처 설정을 원본 compose({})에서 그대로 가져왔습니다: {}", file.relative, keys.join(", ")));
            }
        }
        Ok(Some(Wiring { frontend: frontend_name, backend: backend_name, probe_path: services[back].ready.as_ref().map_or("/", |ready| ready.path) }))
    }

    // ── 지원 스택이 아닌 폴더 ──

    fn suggest_workspace(&self) -> Result<Suggestion, Halt> {
        let root = self.root.as_str();
        let has = |file: &str| self.has(root, file);
        let shell = |command: String| vec!["sh".to_owned(), "-c".to_owned(), command];
        let words = |command: &[&str]| command.iter().map(|part| (*part).to_owned()).collect::<Vec<String>>();
        let mut out = Suggestion { language: "알 수 없음", image: "buildpack-deps:bookworm", candidates: Vec::new(), dockerfile: String::new(), volumes: JsObject::new(), environment: JsObject::new(), notes: Vec::new() };
        let mut setup: Vec<String> = Vec::new();
        let mut candidate = |label: &str, source: &str, command: Vec<String>| out.candidates.push(Candidate { label: label.to_owned(), source: source.to_owned(), command });

        let pkg = self.look.read_json(&join(&[root, "package.json"])).filter(JsValue::truthy);
        let pyproject = self.text(root, "pyproject.toml");
        let requirements = self.text(root, "requirements.txt");
        if let Some(pkg) = pkg {
            out.language = "Node.js";
            out.image = "node:22-bookworm-slim";
            setup = words(&["RUN corepack enable", "ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 npm_config_update_notifier=false npm_config_store_dir=/cache/pnpm"]);
            let manager = self.package_manager(root, &pkg);
            let install = match manager {
                "npm" if !has("package-lock.json") => "npm install --no-package-lock",
                "pnpm" => "pnpm install --frozen-lockfile",
                "yarn" => "yarn install --frozen-lockfile",
                _ => "npm ci",
            };
            for script in ["test", "test:unit", "check"] {
                if pkg.prop("scripts").and_then(|scripts| scripts.prop(script)).and_then(JsValue::as_str).is_some() {
                    let run = format!("{manager} run {script}");
                    candidate(&run, &format!("package.json scripts.{script}"), shell(format!("{install} && {run}")));
                }
            }
            out.volumes.set("node-modules", JsValue::str("node_modules"));
            if manager == "pnpm" {
                out.volumes.set("pnpm-store", JsValue::str("/cache/pnpm"));
            }
        } else if pyproject.is_some() || requirements.is_some() || has("setup.py") {
            out.language = "Python";
            out.image = "python:3.12-slim";
            setup = words(&["ENV PYTHONDONTWRITEBYTECODE=1 PIP_DISABLE_PIP_VERSION_CHECK=1"]);
            let toml = pyproject.as_deref().unwrap_or("");
            let test_extra = re!(r"\[project\.optional-dependencies\][^\[]*\btest\s*=").is_match(toml);
            let mut installs: Vec<String> = ["requirements.txt", "requirements-dev.txt", "requirements-test.txt"].into_iter().filter(|file| has(file)).map(|file| format!("pip install --no-cache-dir -r {file}")).collect();
            if installs.is_empty() && pyproject.is_some() {
                installs.push(format!("pip install --no-cache-dir {}", if test_extra { "'.[test]'" } else { "." }));
            }
            let install = if installs.is_empty() { "true".to_owned() } else { installs.join(" && ") };
            let text = format!(
                "{toml}\n{}\n{}\n{}",
                requirements.as_deref().unwrap_or(""),
                self.text(root, "requirements-dev.txt").unwrap_or_default(),
                self.text(root, "requirements-test.txt").unwrap_or_default()
            );
            if re!(r"\b(?i-u:pytest)\b").is_match(&text) {
                candidate("python -m pytest", "pytest 의존성", shell(format!("{install} && python -m pytest")));
            }
            candidate("python -m unittest", "표준 라이브러리", shell(format!("{install} && python -m unittest discover")));
        } else if has("go.mod") {
            out.language = "Go";
            out.image = "golang:1-bookworm";
            candidate("go test ./...", "go.mod", words(&["go", "test", "./..."]));
            out.volumes = pairs(&[("go-mod", "/go/pkg/mod")]);
        } else if has("Cargo.toml") {
            out.language = "Rust";
            out.image = "rust:1-bookworm";
            out.environment = pairs(&[("CARGO_TARGET_DIR", "/cache/target")]);
            candidate("cargo test", "Cargo.toml", words(&["cargo", "test"]));
            out.volumes = pairs(&[("cargo-registry", "/usr/local/cargo/registry"), ("cargo-target", "/cache/target")]);
        } else if has("build.gradle") || has("build.gradle.kts") {
            out.language = "Java/Kotlin(Gradle)";
            let wrapper = has("gradlew");
            out.image = if wrapper { "eclipse-temurin:21-jdk" } else { "gradle:jdk21" };
            setup = vec![format!("ENV GRADLE_USER_HOME={GRADLE_USER_HOME}")];
            let gradle = if wrapper { "./gradlew" } else { "gradle" };
            candidate(&format!("{gradle} test"), if wrapper { "gradlew" } else { "build.gradle" }, words(&[gradle, "test", "--no-daemon", "--console=plain"]));
            out.volumes = pairs(&[("gradle-home", GRADLE_USER_HOME)]);
        } else if has("pom.xml") {
            out.language = "Java(Maven)";
            let wrapper = has("mvnw");
            out.image = if wrapper { "eclipse-temurin:21-jdk" } else { "maven:3-eclipse-temurin-21" };
            let mvn = if wrapper { "./mvnw" } else { "mvn" };
            candidate(&format!("{mvn} test"), if wrapper { "mvnw" } else { "pom.xml" }, words(&[mvn, "-B", "test"]));
            out.volumes = pairs(&[("m2", "/root/.m2")]);
        } else if has("Gemfile") {
            out.language = "Ruby";
            out.image = "ruby:3-bookworm";
            if re!(r"\brspec\b").is_match(&self.text(root, "Gemfile").unwrap_or_default()) {
                candidate("bundle exec rspec", "Gemfile", shell("bundle install && bundle exec rspec".to_owned()));
            }
            candidate("bundle exec rake test", "Gemfile", shell("bundle install && bundle exec rake test".to_owned()));
            out.volumes = pairs(&[("bundle", "/usr/local/bundle")]);
        } else if has("CMakeLists.txt") {
            out.language = "C/C++(CMake)";
            setup = words(&["RUN apt-get update && apt-get install -y --no-install-recommends cmake && rm -rf /var/lib/apt/lists/*"]);
            candidate("ctest", "CMakeLists.txt", shell("cmake -S . -B /cache/build && cmake --build /cache/build && ctest --test-dir /cache/build --output-on-failure".to_owned()));
            out.volumes = pairs(&[("cmake-build", "/cache/build")]);
        } else if read_dir(root).unwrap_or_default().iter().any(|entry| entry.file && re!(r"\.(?i-u:c|cc|cpp|cxx|h|hpp)$").is_match(&entry.name)) {
            out.language = "C/C++";
        }
        if re!(r"<LINE>test\s*:").is_match(&self.text(root, "Makefile").unwrap_or_default()) {
            candidate("make test", "Makefile", words(&["make", "test"]));
        }
        if out.candidates.is_empty() {
            out.notes.push(format!("{NO_TEST_NOTE}. 이 폴더에서 테스트를 돌리는 명령을 직접 쓰세요"));
        }
        let mut dockerfile = vec![
            "# jangseung이 만든 개발용 이미지. 지원 스택이 아니어서 코드·테스트만 다룬다: 소스는 compose에서 마운트하고, 컨테이너는 아무것도 띄우지 않고 기다린다".to_owned(),
            format!("FROM {}", out.image),
            String::new(),
            format!("WORKDIR {CONTAINER_WORKSPACE_ROOT}"),
        ];
        dockerfile.append(&mut setup);
        dockerfile.extend([String::new(), "CMD [\"sleep\", \"infinity\"]".to_owned(), String::new()]);
        out.dockerfile = dockerfile.join("\n");
        Ok(out)
    }
}

/// `requirements.txt`·`pyproject.toml`에 fastapi가 있는가. 폴더 목록의 실마리와 알아내기가 같은 규칙을 쓴다
pub(super) fn has_fast_api(requirements: &str, pyproject: &str) -> bool {
    re!(r"(^|\n)\s*(?i-u:fastapi)\b").is_match(requirements) || re!(r#"["'](?i-u:fastapi)"#).is_match(pyproject) || re!(r"(^|\n)\s*(?i-u:fastapi)\s*=").is_match(pyproject)
}

fn java_version(build: &str) -> Option<f64> {
    [re!(r"JavaLanguageVersion\.of\((\d+)\)"), re!(r"JavaVersion\.VERSION_(\d+)"), re!(r#"sourceCompatibility\s*=\s*['"]?(\d+)"#), re!(r"<java\.version>(\d+)</java\.version>")]
        .into_iter()
        .find_map(|re| re.captures(build))
        .map(|caps| js::to_number(&caps[1]))
        .filter(|version| *version >= 8.0)
}

/// `gradleIncludedModules(settings)`. JS의 `(?![A-Za-z])`는 "바로 뒤가 영문자가 아니다"를 갈래로 나눠 쓴다(Rust 정규식에는 앞보기가 없다)
fn gradle_included_modules(settings: &str) -> Vec<String> {
    let mut names: Vec<String> = Vec::new();
    for caps in re!(r"\binclude(?:\s*\(([^)]*)\)|\s+([^\n]+)|([^\nA-Za-z][^\n]*))").captures_iter(settings) {
        let body = caps.get(1).or(caps.get(2)).or(caps.get(3)).map_or("", |found| found.as_str());
        for literal in re!(r#"['"]([^'"]+)['"]"#).captures_iter(body) {
            let name = literal[1].strip_prefix(':').unwrap_or(&literal[1]).to_owned();
            if !names.contains(&name) {
                names.push(name);
            }
        }
    }
    names
}

fn spring_test_command(is_gradle: bool, wrapper: bool, ancestor: Option<(&str, &str)>) -> TestCommand {
    let gradle_args = ["test", "--no-daemon", "--console=plain", "--project-cache-dir", GRADLE_TEST_CACHE_DIR];
    let tool = match (is_gradle, wrapper) {
        (true, true) => "./gradlew",
        (true, false) => "gradle",
        (false, true) => "./mvnw",
        (false, false) => "mvn",
    };
    let args: &[&str] = if is_gradle { &gradle_args } else { &["test"] };
    let command = match ancestor {
        Some((sub, work_dir)) => vec!["sh".to_owned(), "-c".to_owned(), format!("cd {work_dir} && {tool} {} {sub} {}", if is_gradle { "-p" } else { "-f" }, args.join(" "))],
        None => std::iter::once(tool).chain(args.iter().copied()).map(str::to_owned).collect(),
    };
    TestCommand { command, max_attempts: is_gradle.then_some(2) }
}

fn name_services(services: &mut [Service]) {
    let mut used: Vec<String> = Vec::new();
    for service in services {
        let base = match (service.path.as_str(), service.template) {
            (".", "nextjs" | "vite") => "web".to_owned(),
            (".", _) => "api".to_owned(),
            (path, _) => sanitize(&node_path::basename(path)),
        };
        let mut name = if base.is_empty() { "app".to_owned() } else { base.clone() };
        let mut index = 2;
        while used.contains(&name) {
            name = format!("{base}-{index}");
            index += 1;
        }
        used.push(name.clone());
        service.name = name;
    }
}

/// `withWorkspace(detection, test)`: 코드·테스트만 등록을 고른 알아내기. 지원 스택을 찾은 폴더는 그대로다
pub(super) fn with_workspace(mut detection: Detection, test: &[String]) -> Result<Detection, Halt> {
    let Some(suggestion) = detection.workspace.as_ref().filter(|_| !detection.has_spec && detection.services.is_empty()) else { return Ok(detection) };
    if test.iter().all(|part| js::trim(part).is_empty()) {
        return Err(Halt::Thrown("코드·테스트만으로 등록하려면 테스트 명령을 하나 골라야 합니다. 게이트가 그 명령으로 완료를 확인합니다".to_owned()));
    }
    let mut notes: Vec<String> = suggestion.notes.iter().filter(|note| !note.starts_with(NO_TEST_NOTE)).cloned().collect();
    notes.extend([WORKSPACE_NOTE.to_owned(), TEST_GATE_NOTE.to_owned()]);
    detection.services = vec![Service {
        name: "workspace".to_owned(),
        template: "workspace",
        path: ".".to_owned(),
        port: 8080.0,
        preview: "logs",
        ready: None,
        contract: None,
        dockerfile: suggestion.dockerfile.clone(),
        volumes: suggestion.volumes.clone(),
        environment: suggestion.environment.clone(),
        depends_on: Vec::new(),
        notes,
        opted_out: false,
        test_command: Some(TestCommand { command: test.to_vec(), max_attempts: None }),
        gradle_test_init: false,
        includes: Vec::new(),
    }];
    detection.warnings.clear();
    Ok(detection)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gradle의_include는_includebuild와_섞이지_않는다() {
        let names = |text: &str| gradle_included_modules(text);
        assert_eq!(names("include 'a', ':b'\ninclude(\":c:d\",\n  \"e\")\n"), ["a", "b", "c:d", "e"]);
        assert_eq!(names("includeBuild('x')\nincludeFlat 'y'\ninclude   ':z'"), ["z"]);
        // 닫는 괄호가 없으면 그 줄의 나머지다. 끝에 붙은 include는 모듈이 없다
        assert_eq!(names("include('a'\ninclude"), ["a"]);
        assert_eq!(names("include'q'"), ["q"]);
    }

    #[test]
    fn 이름은_studio_yaml의_규칙에_맞춘다() {
        for (from, to) in [("My App", "my-app"), ("--9a--b", "a-b"), ("가나", ""), ("a__b", "a-b"), ("Web.", "web"), ("a---b-", "a-b")] {
            assert_eq!(sanitize(from), to, "{from}");
        }
    }

    #[test]
    fn 확장자는_node의_extname과_같다() {
        for (name, ext) in [("a.ts", ".ts"), (".ts", ""), ("a.", "."), ("..ts", ".ts"), ("..", ""), ("a.d.ts", ".ts"), ("a", "")] {
            assert_eq!(extname(name), ext, "{name}");
        }
    }
}
