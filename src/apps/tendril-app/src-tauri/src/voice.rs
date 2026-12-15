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

/// Only a local, tool-free response. No daemon, file or command access.
#[tauri::command]
pub async fn cmd_voice_reply(prompt: String) -> Result<String, String> {
    #[cfg(not(target_os = "macos"))]
    {
        let _ = prompt;
        Ok(String::new())
    }
    #[cfg(target_os = "macos")]
    {
        use std::ffi::{c_char, CStr, CString};
        use tokio::sync::oneshot;
        unsafe extern "C" {
            fn forgeVoiceReply(
                context: usize,
                input: *const c_char,
                finish: extern "C" fn(usize, *const c_char),
            );
        }
        extern "C" fn finish(context: usize, value: *const c_char) {
            // Swift calls this once, even on failure. The string is borrowed only here.
            let sender = unsafe { Box::from_raw(context as *mut oneshot::Sender<String>) };
            let answer = unsafe { CStr::from_ptr(value) }
                .to_string_lossy()
                .into_owned();
            let _ = sender.send(answer);
        }
        let input = CString::new(prompt.chars().take(2400).collect::<String>())
            .map_err(|e| e.to_string())?;
        let (sender, receiver) = oneshot::channel::<String>();
        // Swift copies input synchronously and owns the completion until it fires.
        unsafe {
            forgeVoiceReply(
                Box::into_raw(Box::new(sender)) as usize,
                input.as_ptr(),
                finish,
            );
        }
        receiver.await.map_err(|e| e.to_string())
    }
}
