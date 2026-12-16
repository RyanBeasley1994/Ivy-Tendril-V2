use axum::{
    body::{to_bytes, Body},
    http::{Request, StatusCode},
};
use serde_json::{json, Value};
use std::sync::Arc;
use tendril_server::{create_router, AppState};
use tower::ServiceExt;

#[tokio::test]
async fn manager_secrets_are_write_only_scoped_and_revocable() {
    let home = tempfile::tempdir().unwrap();
    let state = Arc::new(AppState::new(home.path().into(), "test-secret".into()));
    for id in ["manager-a", "manager-b", "regular"] {
        state
            .chat_manager
            .get_or_create_session_with_id(id, id)
            .await
            .unwrap();
    }
    let router = create_router(state);
    let call = |id: &str, token: &str, data: Value| {
        let req = Request::post(format!("/api/chat/sessions/{id}/private-input"))
            .header("authorization", format!("Bearer {token}"))
            .header("content-type", "application/json")
            .body(Body::from(data.to_string()))
            .unwrap();
        let service = router.clone();
        async move {
            let res = service.oneshot(req).await.unwrap();
            let status = res.status();
            let bytes = to_bytes(res.into_body(), 4096).await.unwrap();
            let text = String::from_utf8(bytes.to_vec()).unwrap();
            assert!(!text.contains("fixture-credential"));
            (status, text)
        }
    };
    let token = "test-secret";
    let add = json!({"action":"save","name":"Demo","value":"fixture-credential"});
    let list = json!({"action":"list"});
    let use_it = json!({"action":"use","name":"Demo","instruction":"Check"});
    assert_eq!(
        call("manager-a", "wrong", add.clone()).await.0,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        call("regular", token, add.clone()).await.0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        call("manager-a", token, add.clone()).await,
        (StatusCode::OK, r#"["Demo"]"#.into())
    );
    assert_eq!(call("manager-a", token, add).await.0, StatusCode::CONFLICT);
    assert_eq!(call("manager-b", token, list.clone()).await.1, "[]");
    assert_eq!(
        call("manager-b", token, use_it.clone()).await.0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        call("manager-a", token, json!({"action":"remove","name":"Demo"}))
            .await
            .1,
        "[]"
    );
    assert_eq!(
        call("manager-a", token, use_it).await.0,
        StatusCode::NOT_FOUND
    );
}

#[cfg(unix)]
#[tokio::test]
async fn saved_input_reuse_runs_only_on_explicit_request() {
    use tendril_core::{
        agents::providers::AgentProcessSpec, chat::execution::ChatExecutionManager,
    };
    let home = tempfile::tempdir().unwrap();
    let mut state = AppState::new(home.path().into(), "test-secret".into());
    state.chat_manager=Arc::new(ChatExecutionManager::new(home.path().into()).with_spec_builder(Arc::new(
        |_,config|AgentProcessSpec{
            command:"sh".into(),
            args:vec!["-c".into(),r#"printf '{"type":"assistant","message":{"content":[{"type":"text","text":"Using %s"}]}}\n' "$FORGE_PRIVATE_INPUT""#.into()],
            environment:Default::default(),
            working_directory:config.working_directory.clone(),
            stdin_content:None, redirect_stdin:false,temp_files:vec![]
        }
    )));
    let manager = state.chat_manager.clone();
    let id = "manager-demo";
    manager
        .get_or_create_session_with_id(id, "Manager")
        .await
        .unwrap();
    let router = create_router(Arc::new(state));
    for (index, body) in [
        json!({"action":"save","name":"Demo","value":"dummy-credential"}),
        json!({"action":"use","name":"Demo","instruction":"Try it"}),
        json!({"action":"use","name":"Demo","instruction":"Check again"}),
    ]
    .into_iter()
    .enumerate()
    {
        let req = Request::post(format!("/api/chat/sessions/{id}/private-input"))
            .header("authorization", "Bearer test-secret")
            .header("content-type", "application/json")
            .body(Body::from(body.to_string()))
            .unwrap();
        assert_eq!(
            router.clone().oneshot(req).await.unwrap().status(),
            StatusCode::OK
        );
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while manager.is_generating(id).await {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        let session = manager.get_session(id).await.unwrap();
        assert_eq!(session.messages.len(), index * 2);
        if index > 0 {
            assert_eq!(session.messages.last().unwrap().content, "Using [redacted]");
        }
    }
}
