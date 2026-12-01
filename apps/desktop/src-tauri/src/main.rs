#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(feature = "desktop")]
mod commands;
#[cfg(feature = "desktop")]
mod tray;

use commands::ControlPanel;
use tauri::{Manager, RunEvent, WindowEvent};

fn main() {
    let app = tauri::Builder::default()
        .manage(ControlPanel::new())
        .setup(|app| {
            tray::install(app.handle())?;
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
