//! 폴더 고르기 목록(`GET /api/folders`, `apps/studio/lib/server/folder-browser.ts`)을 Node와 같은 답으로 옮긴 것(#1300 ①).
//!
//! 사용자의 파일 시스템을 읽는다. 여는 조건은 라우트(`project_routes`)가 본다: 인증 판단이 사용자를 확인한 요청이고 개인 PC 모드일 때만.
//! 여기서 막는 것(하나씩 빼면 `tests/engine_folders.rs`가 실패한다)
//! - 상대 경로는 받지 않는다(400).
//! - 폴더 이름만 낸다. 파일은 이름도 내지 않는다. 링크는 **폴더를 가리킬 때만** 낸다.
//! - `node_modules`와 `.git`은 늘 뺀다. 점으로 시작하는 이름은 `showHidden`일 때만 낸다.
//! - 하위 폴더는 500개까지만 낸다.
//! - 파일의 내용은 내지 않는다. 내용을 보고 정한 실마리(`hints`)의 이름만 낸다.
//!
//! `..`과 링크로 다른 폴더에 가는 것은 Node처럼 막지 않는다: 이 PC의 폴더를 고르는 화면이라 허용 폴더라는 것이 없고, 답의 `path`는 링크를 푼 실제 경로다.
use std::cmp::Ordering;

use icu_collator::options::CollatorOptions;
use icu_collator::{Collator, CollatorBorrowed};
use icu_locale_core::locale;
use jangseung_guard::js;
use jangseung_guard::js_json::{object, JsValue};
use jangseung_guard::node_path;

use super::project_detect::{has_fast_api, COMPOSE_FILE_CANDIDATES, SPEC_FILE};
use super::project_fs::{node_error, read_dir, Halt, Look};
use super::projects::{known_place, Registered};

const MAX_ENTRIES: usize = 500;
const RECENT_LIMIT: usize = 8;
const NEVER_LIST: [&str; 2] = ["node_modules", ".git"];

/// `a.localeCompare(b, 'ko')`. 같은 CLDR 자료로 견준다(한글·한자가 라틴 글자보다 앞이다)
pub fn korean_order() -> Result<impl Fn(&str, &str) -> Ordering, String> {
    let collator: CollatorBorrowed<'static> = Collator::try_new(locale!("ko").into(), CollatorOptions::default()).map_err(|error| format!("한국어 정렬을 준비하지 못했습니다: {error}"))?;
    Ok(move |a: &str, b: &str| collator.compare(a, b))
}

/// `listFolder({ path, showHidden })`. `home`은 `os.homedir()`(절대 경로임을 부르는 쪽이 확인했다)
pub(super) fn list(home: &str, raw_path: Option<&str>, show_hidden: bool, registry: &[Registered]) -> Result<JsValue, Halt> {
    let look = Look::default();
    let result = Browser { look: &look, home, registry }.list(raw_path, show_hidden);
    match look.unknown() {
        Some(reason) => Err(Halt::Unknown(reason)),
        None => result,
    }
}

struct Browser<'a> {
    look: &'a Look,
    home: &'a str,
    registry: &'a [Registered],
}

impl Browser<'_> {
    fn list(&self, raw_path: Option<&str>, show_hidden: bool) -> Result<JsValue, Halt> {
        let resolved = self.resolve_target(raw_path)?;
        if !self.look.is_dir(&resolved) {
            return Err(Halt::Studio(400, format!("폴더가 아닙니다: {resolved}")));
        }
        let names = self.folder_names(&resolved, show_hidden)?;
        let parent = node_path::dirname(&resolved);
        let children = names.iter().take(MAX_ENTRIES).map(|name| self.child(&resolved, name)).collect();
        Ok(object(vec![
            ("path", Some(JsValue::str(&resolved))),
            ("parent", (parent != resolved).then(|| JsValue::str(&parent))),
            ("breadcrumbs", Some(breadcrumbs(&resolved))),
            ("children", Some(JsValue::Arr(children))),
            ("truncated", Some(JsValue::Bool(names.len() > MAX_ENTRIES))),
            ("totalCount", Some(JsValue::Num(names.len() as f64))),
            ("shortcuts", Some(self.shortcuts()?)),
        ]))
    }

    /// 입력 경로를 절대 경로로 풀고 링크를 실제 경로로 바꾼다. 없는 경로·상대 경로는 400이다
    fn resolve_target(&self, raw_path: Option<&str>) -> Result<String, Halt> {
        let input = js::trim(raw_path.unwrap_or(""));
        if input.is_empty() {
            return match std::fs::canonicalize(self.home) {
                Ok(found) => real_text(found),
                Err(_) => Ok(self.home.to_owned()),
            };
        }
        let candidate = match input.strip_prefix('~') {
            Some(rest) => node_path::join(&[self.home, rest]),
            None => input.to_owned(),
        };
        if !node_path::is_absolute(&candidate) {
            return Err(Halt::Studio(400, "절대 경로(/로 시작)나 ~로 시작하는 경로를 적어 주세요".to_owned()));
        }
        match std::fs::canonicalize(&candidate) {
            Ok(found) => real_text(found),
            Err(_) => Err(Halt::Studio(400, format!("폴더를 찾을 수 없습니다: {candidate}"))),
        }
    }

    /// 보여 줄 하위 폴더 이름 전부(상한을 두기 전)
    fn folder_names(&self, root: &str, show_hidden: bool) -> Result<Vec<String>, Halt> {
        let entries = read_dir(root).map_err(|error| match node_error(&error, "scandir", root) {
            Halt::Thrown(text) => Halt::Studio(400, format!("이 폴더를 읽을 수 없습니다: {text}")),
            other => other,
        })?;
        let mut names: Vec<String> = entries
            .into_iter()
            .filter(|entry| !NEVER_LIST.contains(&entry.name.as_str()))
            .filter(|entry| show_hidden || !entry.name.starts_with('.'))
            .filter(|entry| entry.dir || (entry.link && self.look.is_dir(&node_path::join(&[root, &entry.name]))))
            .map(|entry| entry.name)
            .collect();
        let order = korean_order().map_err(Halt::Unknown)?;
        names.sort_by(|a, b| order(a, b));
        Ok(names)
    }

    fn child(&self, root: &str, name: &str) -> JsValue {
        let absolute = node_path::join(&[root, name]);
        let has_children = read_dir(&absolute).unwrap_or_default().iter().any(|entry| entry.dir && !NEVER_LIST.contains(&entry.name.as_str()) && !entry.name.starts_with('.'));
        let mut hints = self.hints(&absolute);
        if self.registry.iter().any(|entry| entry.path == absolute) {
            hints.push("registered");
        }
        object(vec![
            ("name", Some(JsValue::str(name))),
            ("path", Some(JsValue::str(&absolute))),
            ("hasChildren", Some(JsValue::Bool(has_children))),
            ("hints", Some(JsValue::Arr(hints.into_iter().map(JsValue::str).collect()))),
        ])
    }

    /// 해당 폴더 바로 아래만 본다(`folderHints`)
    fn hints(&self, dir: &str) -> Vec<&'static str> {
        let text = |file: &str| self.look.read_text(&node_path::join(&[dir, file]));
        let has = |file: &str| self.look.exists(&node_path::join(&[dir, file]));
        let mut hints = Vec::new();
        if let Some(pkg) = self.look.read_json(&node_path::join(&[dir, "package.json"])) {
            // `{ ...dependencies, ...devDependencies }`: 뒤의 것이 이긴다(거짓인 값이어도)
            let has_dep = |name: &str| pkg.prop("devDependencies").and_then(|deps| deps.prop(name)).or_else(|| pkg.prop("dependencies").and_then(|deps| deps.prop(name))).is_some_and(JsValue::truthy);
            if has_dep("next") {
                hints.push("nextjs");
            } else if has_dep("vite") {
                hints.push("vite");
            }
        }
        let gradle = text("build.gradle.kts").or_else(|| text("build.gradle"));
        let pom = text("pom.xml");
        if gradle.is_some_and(|text| text.contains("org.springframework.boot")) || pom.is_some_and(|text| text.contains("spring-boot")) {
            hints.push("spring-boot");
        }
        if has_fast_api(&text("requirements.txt").unwrap_or_default(), &text("pyproject.toml").unwrap_or_default()) {
            hints.push("fastapi");
        }
        if COMPOSE_FILE_CANDIDATES.into_iter().any(has) {
            hints.push("compose");
        }
        if has(".git") {
            hints.push("git");
        }
        if has(SPEC_FILE) {
            hints.push("studio-yaml");
        }
        hints
    }

    fn shortcuts(&self) -> Result<JsValue, Halt> {
        let shortcut = |label: &str, path: &str, recent: bool| object(vec![("label", Some(JsValue::str(label))), ("path", Some(JsValue::str(path))), ("recent", recent.then_some(JsValue::Bool(true)))]);
        let mut places = vec![shortcut("홈", self.home, false)];
        for (label, name) in [("바탕화면", "Desktop"), ("문서", "Documents"), ("Developer", "Developer"), ("Projects", "Projects")] {
            let candidate = node_path::join(&[self.home, name]);
            if self.look.is_dir(&candidate) {
                places.push(shortcut(label, &candidate, false));
            }
        }
        let recent = recent_order(self.registry)?;
        let found = recent.into_iter().filter(|entry| self.look.is_dir(&entry.path)).take(RECENT_LIMIT);
        places.extend(found.map(|entry| shortcut(&node_path::basename(&entry.path), &entry.path, true)));
        Ok(JsValue::Arr(places))
    }
}

/// `[...registry].sort((a, b) => b.addedAt.localeCompare(a.addedAt))`. 견줄 것이 둘 이상일 때만 `addedAt`을 본다
fn recent_order(registry: &[Registered]) -> Result<Vec<&Registered>, Halt> {
    for entry in registry {
        known_place(entry).map_err(Halt::Unknown)?;
    }
    let mut recent: Vec<&Registered> = registry.iter().collect();
    if recent.len() > 1 {
        // 글자가 아니면 Node는 TypeError(500)다. ASCII 밖의 글자는 이 PC의 언어 설정에 따라 순서가 달라진다
        if recent.iter().any(|entry| !entry.added_at.as_deref().is_some_and(str::is_ascii)) {
            return Err(Halt::Unknown("등록한 폴더의 addedAt을 Node와 같은 순서로 세울 수 없습니다".to_owned()));
        }
        let order = korean_order().map_err(Halt::Unknown)?;
        recent.sort_by(|a, b| order(b.added_at.as_deref().unwrap_or(""), a.added_at.as_deref().unwrap_or("")));
    }
    Ok(recent)
}

fn real_text(path: std::path::PathBuf) -> Result<String, Halt> {
    path.into_os_string().into_string().map_err(|_| Halt::Unknown("폴더 경로가 UTF-8이 아닙니다".to_owned()))
}

fn breadcrumbs(resolved: &str) -> JsValue {
    let crumb = |name: &str, path: &str| object(vec![("name", Some(JsValue::str(name))), ("path", Some(JsValue::str(path)))]);
    let mut crumbs = vec![crumb("/", "/")];
    let mut path = String::new();
    for part in resolved.split('/').filter(|part| !part.is_empty()) {
        path.push('/');
        path.push_str(part);
        crumbs.push(crumb(part, &path));
    }
    JsValue::Arr(crumbs)
}
