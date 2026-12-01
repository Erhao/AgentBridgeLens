#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(feature = "desktop")]
mod commands;
#[cfg(feature = "desktop")]
mod tray;
#[cfg(feature = "desktop")]
mod updater;

use commands::ControlPanel;
use tauri::{Manager, RunEvent, WindowEvent};

fn main() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .manage(ControlPanel::new())
        .setup(|app| {
            tray::install(app.handle())?;
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_secs(5)).await;
                let (channel, auto_check) =
                    handle.state::<ControlPanel>().update_preferences().await;
                if auto_check {
                    updater::check(&handle, channel).await;
                }
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_snapshot,
            commands::save_config,
            commands::start_bridge,
            commands::stop_bridge,
            commands::restart_bridge,
            commands::clear_activities,
            commands::generate_token,
            commands::get_client_snippets,
            commands::check_for_updates,
            commands::install_update,
        ])
        .on_window_event(|window, event| {
            if window.label() == "main" {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("could not build AgentBridgeLens desktop application");

    app.run(|app, event| match event {
        RunEvent::Exit => {
            let panel = app.state::<ControlPanel>();
            if let Err(error) = tauri::async_runtime::block_on(panel.quit()) {
                eprintln!("Could not stop AgentBridgeLens cleanly: {error}");
            }
        }
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => tray::show_panel(app),
        _ => {}
    });
}
