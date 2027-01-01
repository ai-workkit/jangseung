//! 현황(ADR-098): `GET /api/sessions/:id/status`(Node `app/api/sessions/[id]/status/route.ts`·`getSessionStatus`). 세션이 이미 가진 값을 다시 재지 않고 한 화면으로 모은다.
//! 모양 맞추기는 두 엔진이 같은 Rust 함수(`project_status::build_project_status`)로 한다. 이 파일은 그 입력만 만든다.
//!
//! 순서(Node): 사용자 확인(앞단, `serve::open_for`) → `requireSession`(없으면 404, 보관 세션 409) → 답. 세션을 만든 사람인지는 Node도 보지 않는다(스냅샷 읽기와 같다).
//!
//! **요구사항 문서가 있으면 501이다.** 요구사항의 상태는 체크포인트·테스트 파일·테스트 실행 기록·문서를 모아 매기는데 이 엔진은 아직 그 증거를 모으지 않는다(요구사항 라우트와 함께 옮긴다).
//! 비워 두고 답하면 "요구사항 없음"이라고 잘못 알린다. 없다는 것이 확실할 때(`ENOENT`·`ENOTDIR`)만 Node처럼 빈 목록으로 답하고, 확인하지 못하면 501이다.
//!
//! 끊기면: 읽기뿐이라 남는 것이 없다.
use std::path::Path;

use axum::response::Response;
use jangseung_guard::js_json::{object, JsValue};
use jangseung_guard::project_status::build_project_status;
use jangseung_guard::requirements::REQUIREMENTS_FILE;

use super::json_out;
use super::mutate::require_live;
use super::read::last_request;
use super::serve::{json_body, locked, not_implemented, Shared};
use super::table::Entry;

/// 화면에 싣는 최근 체크포인트 수
const CHECKPOINTS: usize = 5;
const HAS_REQUIREMENTS: &str = "요구사항 문서(docs/requirements.md)가 있는 세션의 현황은 요구사항 상태를 매기는 일을 이 엔진이 아직 옮기지 않아 답하지 않습니다";
const FOLDER_UNKNOWN: &str = "작업 폴더에 요구사항 문서가 있는지 확인하지 못해 현황을 답하지 않습니다";
const SHAPE_UNKNOWN: &str = "세션에 저장된 값의 모양을 알아보지 못해 현황을 답하지 않습니다";

/// `GET /api/sessions/:id/status`
pub(super) async fn handle(shared: &Shared, id: &str) -> Response {
    let boot = match require_live(&locked(shared), id) {
        Ok(boot) => boot,
        Err(response) => return response,
    };
    let looked = tokio::task::spawn_blocking(move || boot.local_folder_unchanged().ok().map(|()| requirements_absent(Path::new(boot.work_tree())))).await;
    match looked {
        Ok(Some(Ok(true))) => {}
        Ok(Some(Ok(false))) => return not_implemented(HAS_REQUIREMENTS),
        _ => return not_implemented(FOLDER_UNKNOWN),
    }
    // 문서를 확인하는 사이에 세션이 지워졌거나 바뀌었을 수 있다: 스냅샷은 여기서 한 번에 읽는다
    let engine = locked(shared);
    if let Err(response) = require_live(&engine, id) {
        return response;
    }
    let built = engine.get(id).ok_or_else(|| "세션이 없습니다".to_owned()).and_then(status_input).and_then(|input| build_project_status(&input));
    match built {
        Ok(view) => json_body(200, json_out::stringify(&view)),
        Err(reason) => {
            eprintln!("[b-studio] 세션 {id}의 현황을 만들지 못했습니다: {reason}");
            not_implemented(SHAPE_UNKNOWN)
        }
    }
}

/// 요구사항 문서가 **없다고 확인했는가**. 링크·폴더 같은 다른 꼴은 있는 것으로 본다(Node는 읽지 않고 없는 것으로 보지만, 그 판정을 여기서 다시 만들지 않는다)
fn requirements_absent(root: &Path) -> std::io::Result<bool> {
    std::fs::symlink_metadata(root)?;
    match std::fs::symlink_metadata(root.join(REQUIREMENTS_FILE)) {
        Ok(_) => Ok(false),
        Err(error) if matches!(error.raw_os_error(), Some(libc::ENOENT | libc::ENOTDIR)) => Ok(true),
        Err(error) => Err(error),
    }
}

/// `getSessionStatus`가 만드는 `ProjectStatusInput`(요구사항이 없을 때)
fn status_input(entry: &Entry) -> Result<JsValue, String> {
    let snapshot = entry.snapshot();
    let items = |key: &str| match snapshot.prop(key) {
        Some(JsValue::Arr(items)) => Ok(items),
        _ => Err(format!("{key}가 배열이 아닙니다")),
    };
    let running = snapshot.prop("running").cloned();
    let request = if running.as_ref().is_some_and(JsValue::truthy) { last_request(entry).map_err(|error| format!("{error:?}"))? } else { None };
    let checkpoints = items("checkpoints")?.iter().take(CHECKPOINTS).map(|checkpoint| object(["shortSha", "message", "createdAt"].map(|key| (key, checkpoint.prop(key).cloned())).to_vec())).collect();
    let failed = items("services")?.iter().filter(|service| service.prop("state").and_then(JsValue::as_str) == Some("failed")).map(|service| service.prop("name").cloned().unwrap_or(JsValue::Null)).collect();
    let review = match snapshot.prop("review").filter(|review| review.truthy()) {
        None => None,
        Some(review) => {
            let Some(JsValue::Arr(rounds)) = review.prop("rounds") else { return Err("review.rounds가 배열이 아닙니다".to_owned()) };
            Some(object(vec![("state", review.prop("state").cloned()), ("rounds", Some(JsValue::Num(rounds.len() as f64)))]))
        }
    };
    let links = object(vec![("roadmap", Some(JsValue::str("docs/ROADMAP.md"))), ("changelog", Some(JsValue::str("CHANGELOG.md"))), ("docsIndex", Some(JsValue::str("docs/README.md")))]);
    Ok(object(vec![
        ("projectName", snapshot.prop("projectName").cloned()),
        ("running", running),
        ("currentRequestSummary", request),
        ("requirements", Some(JsValue::Arr(Vec::new()))),
        ("manualSteps", Some(JsValue::Arr(Vec::new()))),
        ("checkpoints", Some(JsValue::Arr(checkpoints))),
        ("pullRequestUrl", snapshot.prop("repository").and_then(|repository| repository.prop("pullRequestUrl")).cloned()),
        ("reviewState", review),
        ("failedServices", Some(JsValue::Arr(failed))),
        ("links", Some(links)),
    ]))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 요구사항_문서가_없다고_확인한_때만_없다() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        assert!(requirements_absent(root).unwrap(), "docs 폴더가 없다");
        std::fs::create_dir(root.join("docs")).unwrap();
        assert!(requirements_absent(root).unwrap());
        std::os::unix::fs::symlink("nowhere", root.join(REQUIREMENTS_FILE)).unwrap();
        assert!(!requirements_absent(root).unwrap(), "끊긴 링크도 있는 것으로 본다");
        std::fs::remove_file(root.join(REQUIREMENTS_FILE)).unwrap();
        std::fs::write(root.join(REQUIREMENTS_FILE), "").unwrap();
        assert!(!requirements_absent(root).unwrap());
        assert!(requirements_absent(&root.join("gone")).is_err(), "작업 폴더가 없으면 모른다");
    }
}
