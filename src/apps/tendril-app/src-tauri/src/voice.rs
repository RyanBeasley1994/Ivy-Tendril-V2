#[tauri::command]
pub async fn cmd_global_voice(
    app: tauri::AppHandle,
    action: String,
    text: Option<String>,
) -> Result<serde_json::Value, String> {
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, action, text);
        Err("Voice mode requires the Mac app.".into())
    }
    #[cfg(target_os = "macos")]
    {
        use std::ffi::{c_char, CStr, CString};
        unsafe extern "C" {
            fn forgeVoice(command: *const c_char, message: *const c_char) -> *const c_char;
        }
        let action = CString::new(action).map_err(|e| e.to_string())?;
        let text = CString::new(text.unwrap_or_default()).map_err(|e| e.to_string())?;
        let (tx, rx) = tokio::sync::oneshot::channel();
        app.run_on_main_thread(move || {
            // The native response remains valid until the next call on the main thread.
            let ptr = unsafe { forgeVoice(action.as_ptr(), text.as_ptr()) };
            let result = if ptr.is_null() {
                Err("Voice mode returned no status".to_owned())
            } else {
                serde_json::from_slice(unsafe { CStr::from_ptr(ptr) }.to_bytes())
                    .map_err(|e| e.to_string())
            };
            let _ = tx.send(result);
        })
        .map_err(|e| e.to_string())?;
        rx.await.map_err(|e| e.to_string())?
    }
}
