//! 커밋 작성자를 검사하는 훅이 체크포인트의 기본 작성자를 거절하면, 오류 글이 작성자를 정하는 환경 변수를 알려 준다.
//! 설정에 적는 훅은 git 2.54부터라, 진짜 훅 대신 `commit`에서 같은 모양으로 거절하는 껍데기 git을 쓴다. 임시 폴더만 쓴다.
#![cfg(unix)]

use std::os::unix::fs::PermissionsExt;

use jangseung_io::checkpoint_remote::{run, ProcessEnv};
use serde_json::{json, Value};

const DEFAULT: &str = "checkpoints@b-studio.local";

/// `commit`만 `refusal`(셸 조각)로 거절하는 git으로 첫 체크포인트를 만들고 오류 글을 돌려준다
async fn refused(email: &str, refusal: &str) -> String {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path().canonicalize().unwrap();
    let root = base.join("work");
    std::fs::create_dir(&root).unwrap();
    std::fs::write(root.join("a.txt"), "a\n").unwrap();
    let bin = base.join("git.sh");
    std::fs::write(&bin, format!("#!/bin/sh\ncase \" $* \" in *\" commit \"*) {refusal} >&2; exit 1;; esac\nexec git \"$@\"\n")).unwrap();
    std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();

    let input = json!({ "root": root, "gitBin": bin, "authorEmail": email, "authorName": "n", "message": "세션 시작" });
    let answer: Value = serde_json::from_str(&run("init", &input.to_string(), None, ProcessEnv::read()).await).unwrap();
    assert_eq!(answer["ok"], json!(false), "{answer}");
    answer.to_string()
}

#[tokio::test]
async fn 훅이_기본_작성자를_막으면_작성자를_정하는_법을_덧붙인다() {
    let text = refused(DEFAULT, "echo \"[차단] $GIT_AUTHOR_EMAIL\"").await;
    assert!(text.contains(&format!("[차단] {DEFAULT}")), "훅의 글도 남는다: {text}");
    assert!(text.contains("JANGSEUNG_GIT_AUTHOR_NAME") && text.contains("JANGSEUNG_GIT_AUTHOR_EMAIL"), "{text}");
}

#[tokio::test]
async fn 작성자를_정했거나_다른_까닭의_실패에는_덧붙이지_않는다() {
    for (email, refusal) in [("me@example.com", "echo \"[차단] $GIT_AUTHOR_EMAIL\""), (DEFAULT, "echo 'No space left on device'")] {
        let text = refused(email, refusal).await;
        assert!(text.contains("git commit 실패"), "{text}");
        assert!(!text.contains("JANGSEUNG_GIT_AUTHOR"), "{text}");
    }
}
