//! 프로젝트·폴더 라우트(#1300 ①). `apps/studio/app/api/{projects,folders}`와 같은 순서·같은 글·같은 상태 코드로 답한다.
//!
//! | 라우트 | 하는 일 |
//! |---|---|
//! | `GET /api/projects` | 프로젝트 목록(`projects::list`) |
//! | `GET /api/folders` | 폴더 고르기 목록(`folders::list`) |
//! | `POST /api/projects/open` | 제안 또는 등록(`project_registry::{propose, register}`) |
//! | `DELETE /api/projects/:id` | 등록에서 빼기(`project_registry::remove`) |
//! | `POST /api/projects/:id/relink` | 새 폴더에 다시 잇기(`project_registry::relink`) |
//!
//! 막는 검사다. 판정마다 "막는 쪽인지 여는 쪽인지"를 적는다.
//! - 이 라우트에 닿는 조건: **여는 쪽(허용 목록)**. 앞단이 사용자를 확인한 요청만 닿는다(`serve::open_for`). 다른 origin의 바꾸는 요청과 믿지 않는 Host는 그보다 앞(`auth::decide`)에서 403이다.
//! - 개인 PC 모드(`local_only`): **막는 쪽**. 목록 말고는 모두 이 PC의 아무 경로나 읽거나 쓰게 된다. 인증을 끈 모드일 때만 열고, 설정을 읽지 못하면 501로 닫는다.
//! - 폴더 경로(`requested_folder`): **막는 쪽**. 절대 경로나 `~`만 받는다. 이 읽기가 Node와 갈릴 수 있는 글자가 든 경로는 다른 폴더를 가리킬 수 있어 501이다.
//! - 응답 글자(`answer`): 짝 없는 서로게이트를 옮기는 예약 글자가 든 답은 501이다.
use std::sync::Arc;

use axum::http::header::HeaderMap;
use axum::http::Uri;
use axum::response::Response;
use hyper::body::Bytes;
use jangseung_guard::js;
use jangseung_guard::js_json::JsValue;

use super::create::{bad, parse_body, unknown, Check};
use super::folders;
use super::json_out;
use super::project_fs::{ensure_plain, Halt};
use super::project_registry as registry;
use super::projects::{self, read_registry, registry_path};
use super::serve::{json_body, EngineApp};
use crate::auth;

const MAX_TEST_PARTS: usize = 64;
const MAX_TEST_PART_LENGTH: usize = 4_000;

/// 멈춘 까닭을 응답으로. `thrown`은 `StudioError`가 아닌 오류의 상태 코드다
fn refuse(halt: Halt, thrown: u16) -> Response {
    match halt {
        Halt::Studio(status, message) => bad(status, &message),
        Halt::Thrown(message) => bad(thrown, &message),
        Halt::Unknown(reason) => unknown(&reason),
    }
}

fn answer(status: u16, value: &JsValue) -> Response {
    match ensure_plain(value) {
        Ok(()) => json_body(status, json_out::stringify(value)),
        Err(halt) => refuse(halt, 500),
    }
}

/// `localFolderAllowed()`가 아니면 403
fn local_only(app: &EngineApp, message: &str) -> Check<()> {
    match auth::auth_is_none(app.env()) {
        Some(true) => Ok(()),
        Some(false) => Err(bad(403, message)),
        None => Err(unknown("인증 설정을 읽지 못했습니다")),
    }
}

/// `GET /api/projects`
pub(super) async fn list(app: &EngineApp) -> Response {
    match projects::list(app.env()).await {
        Ok(found) => answer(200, &JsValue::Arr(found.iter().map(projects::Summary::to_value).collect())),
        Err(reason) => unknown(&reason),
    }
}

/// `GET /api/folders?path=&showHidden=1`
pub(super) async fn folders(app: &EngineApp, uri: &Uri) -> Response {
    if let Err(response) = local_only(app, "이 서버에서는 폴더를 둘러볼 수 없습니다. 개인 PC 모드(로컬 CLI)에서만 씁니다") {
        return response;
    }
    // `url.searchParams.get`은 같은 이름의 첫 값이다
    let first = |name: &str| url::form_urlencoded::parse(uri.query().unwrap_or("").as_bytes()).find(|(key, _)| key == name).map(|(_, value)| value.into_owned());
    let (path, show_hidden) = (first("path"), first("showHidden").as_deref() == Some("1"));
    let Some(home) = auth::home_dir(app.env()).filter(|home| home.starts_with('/')) else { return unknown("홈 폴더를 절대 경로로 알 수 없습니다") };
    let registry = match registry_path(app.env()) {
        Ok(file) => read_registry(&file).await,
        Err(reason) => Err(reason),
    };
    let registry = match registry {
        Ok(registry) => registry,
        Err(reason) => return unknown(&reason),
    };
    let listed = tokio::task::spawn_blocking(move || folders::list(&home, path.as_deref(), show_hidden, &registry)).await;
    match listed {
        Ok(Ok(value)) => answer(200, &value),
        Ok(Err(halt)) => refuse(halt, 500),
        Err(_) => unknown("폴더를 읽는 중 오류가 났습니다"),
    }
}

/// `requestedFolder(value)`: 절대 경로나 `~`로 시작하는 경로만 받는다. `~`는 이 PC의 홈으로 편다
fn requested_folder(app: &EngineApp, value: Option<&JsValue>) -> Check<String> {
    let folder = js::trim(value.and_then(JsValue::as_str).unwrap_or(""));
    if folder.is_empty() {
        return Err(bad(400, "폴더 경로를 적어 주세요"));
    }
    if folder.contains('\u{FFFD}') {
        return Err(unknown("폴더 경로에 읽는 방식이 갈릴 수 있는 글자가 있습니다"));
    }
    if folder.starts_with('/') {
        return Ok(folder.to_owned());
    }
    let Some(rest) = folder.strip_prefix('~') else { return Err(bad(400, "절대 경로(/로 시작)나 ~로 시작하는 경로를 적어 주세요")) };
    // `folder.replace(/^~/, HOME)`: 바꿀 글의 `$`는 JS에서 뜻이 있다. 상대 경로는 Node의 작업 폴더 기준이다
    match app.env().get("HOME").filter(|home| home.starts_with('/') && !home.contains('$')) {
        Some(home) => Ok(format!("{home}{rest}")),
        None => Err(unknown("홈 폴더를 절대 경로로 알 수 없습니다")),
    }
}

/// `workspaceChoice(value)`: 코드·테스트만 등록의 테스트 명령
fn workspace_choice(value: Option<&JsValue>) -> Check<Option<Vec<String>>> {
    let value = match value {
        None | Some(JsValue::Null) => return Ok(None),
        Some(value) => value,
    };
    let valid = |part: &str| part.encode_utf16().count() <= MAX_TEST_PART_LENGTH && !part.contains('\0');
    let test = match value.prop("test") {
        Some(JsValue::Arr(parts)) if parts.len() <= MAX_TEST_PARTS => parts.iter().map(|part| part.as_str().filter(|part| valid(part)).map(str::to_owned)).collect::<Option<Vec<String>>>(),
        _ => None,
    };
    let Some(test) = test else { return Err(bad(400, &format!("workspace.test는 문자열 {MAX_TEST_PARTS}개 이하의 배열이어야 합니다(조각마다 {MAX_TEST_PART_LENGTH}자 이하)"))) };
    if test.iter().any(|part| part.contains('\u{FFFD}')) {
        return Err(unknown("테스트 명령에 읽는 방식이 갈릴 수 있는 글자가 있습니다"));
    }
    Ok(Some(test))
}

/// 파일을 바꾸는 일은 손님이 연결을 끊어도 Node처럼 끝까지 한다
async fn to_the_end<T: Send + 'static>(work: impl std::future::Future<Output = Result<T, Halt>> + Send + 'static) -> Result<T, Halt> {
    tokio::spawn(work).await.unwrap_or_else(|_| Err(Halt::Unknown("프로젝트 등록을 바꾸는 중 오류가 났습니다".to_owned())))
}

/// `POST /api/projects/open`: `apply`가 참일 때만 쓴다
pub(super) async fn open(app: &Arc<EngineApp>, raw: Bytes) -> Response {
    open_checked(app, raw).await.unwrap_or_else(|response| response)
}

async fn open_checked(app: &Arc<EngineApp>, raw: Bytes) -> Check<Response> {
    local_only(app, "이 서버에서는 폴더를 열 수 없습니다. 개인 PC 모드(로컬 CLI)에서만 씁니다")?;
    let body = parse_body(raw).await?;
    let workspace = workspace_choice(body.prop("workspace"))?;
    let folder = requested_folder(app, body.prop("path"))?;
    if !matches!(body.prop("apply"), Some(JsValue::Bool(true))) {
        let proposal = registry::propose(app, &folder, workspace).await.map_err(|halt| refuse(halt, 400))?;
        return Ok(answer(200, &proposal.to_value()));
    }
    let selected_infra = match body.prop("selectedInfra") {
        Some(JsValue::Arr(names)) => Some(names.iter().filter_map(JsValue::as_str).map(str::to_owned).collect()),
        _ => None,
    };
    let app = app.clone();
    let registered = to_the_end(async move { registry::register(&app, &folder, selected_infra, workspace).await }).await;
    registered.map(|value| answer(201, &value)).map_err(|halt| refuse(halt, 400))
}

/// `DELETE /api/projects/:id`
pub(super) async fn remove(app: &Arc<EngineApp>, id: &str) -> Response {
    if let Err(response) = local_only(app, "이 서버에서는 프로젝트를 뺄 수 없습니다. 개인 PC 모드(로컬 CLI)에서만 씁니다") {
        return response;
    }
    let (app, id) = (app.clone(), id.to_owned());
    match to_the_end(async move { registry::remove(&app, &id).await }).await {
        // 등록에 적힌 경로를 그대로 돌려준다: 글자는 인코딩한 것이라 `answer`의 검사를 거치지 않는다
        Ok(value) => json_body(200, json_out::stringify(&value)),
        Err(halt) => refuse(halt, 500),
    }
}

/// `POST /api/projects/:id/relink`
pub(super) async fn relink(app: &Arc<EngineApp>, id: &str, raw: Bytes) -> Response {
    relink_checked(app, id, raw).await.unwrap_or_else(|response| response)
}

async fn relink_checked(app: &Arc<EngineApp>, id: &str, raw: Bytes) -> Check<Response> {
    local_only(app, "이 서버에서는 폴더를 다시 이을 수 없습니다. 개인 PC 모드(로컬 CLI)에서만 씁니다")?;
    let body = parse_body(raw).await?;
    let workspace = workspace_choice(body.prop("workspace"))?;
    let folder = requested_folder(app, body.prop("path"))?;
    let (app, id) = (app.clone(), id.to_owned());
    let relinked = to_the_end(async move { registry::relink(&app, &id, &folder, workspace).await }).await;
    relinked.map(|value| answer(200, &value)).map_err(|halt| refuse(halt, 400))
}

/// 디스크를 바꾸는(또는 바꿀 수 있는) 라우트
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Change<'a> {
    Open,
    Remove(&'a str),
    Relink(&'a str),
}

pub(super) async fn change(app: &Arc<EngineApp>, change: Change<'_>, headers: &HeaderMap, body: axum::body::Body) -> Response {
    // 413은 라우트보다 앞이다(앞단의 거절 → 413 → 라우트). 본문을 쓰지 않는 DELETE도 Node는 상한까지 읽는다
    let raw = match super::mutate::read_body(headers, body).await {
        Ok(raw) => raw,
        Err(response) => return response,
    };
    match change {
        Change::Open => open(app, raw).await,
        Change::Remove(id) => remove(app, id).await,
        Change::Relink(id) => relink(app, id, raw).await,
    }
}
