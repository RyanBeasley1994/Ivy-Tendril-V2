//! A managed desktop reports readiness only once the React shell mounted.
//! The supervisor can request a clean exit but cannot supply commands or binaries.
#[tauri::command]
pub async fn cmd_managed_heartbeat(window: tauri::WebviewWindow, idle: bool) -> bool {
    let Ok(port) = std::env::var("TENDRIL_DESKTOP_PORT")
        .and_then(|v| v.parse::<u16>().map_err(|_| std::env::VarError::NotPresent))
    else {
        return false;
    };
    let Ok(token) = std::env::var("TENDRIL_DESKTOP_TOKEN") else {
        return false;
    };
    let Ok(client) = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(3))
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()
    else {
        return true;
    };
    if let Ok(response) = client
        .post(format!("http://127.0.0.1:{port}/heartbeat"))
        .bearer_auth(token)
        .json(&serde_json::json!({"pid":std::process::id(), "idle":idle}))
        .send()
        .await
    {
        if idle
            && response.status() == reqwest::StatusCode::ACCEPTED
            && matches!(window.is_focused(), Ok(false))
        {
            use tauri::Manager;
            window.app_handle().exit(0);
        }
    }
    true
}
