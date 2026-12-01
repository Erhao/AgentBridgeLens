use agentbridgelens_desktop::bridge::{BridgeEvent, BridgeState, ServerStatus};
use tauri::{
    image::Image,
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager,
};
use tokio::sync::broadcast::error::RecvError;

use crate::{
    commands::ControlPanel,
    updater::{self, Updates},
};

pub fn install(app: &AppHandle) -> tauri::Result<()> {
    let status = MenuItem::with_id(app, "status", "Stopped · 0 online", false, None::<&str>)?;
    let show = MenuItem::with_id(app, "show", "Show Control Panel", true, None::<&str>)?;
    let restart = MenuItem::with_id(app, "restart", "Restart Bridge", true, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    let updates = MenuItem::with_id(app, "updates", "Check for Updates", true, None::<&str>)?;
    let menu = Menu::with_items(
        app,
        &[&status, &separator, &show, &restart, &updates, &quit],
    )?;
    app.manage(Updates::new(updates));
    let tray = TrayIconBuilder::with_id("bridge")
        .icon(Image::from_bytes(include_bytes!("../icons/32x32.png"))?)
        .tooltip("AgentBridgeLens · Stopped")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "show" => show_panel(app),
            "updates" => {
                show_panel(app);
                tauri::async_runtime::spawn(updater::from_tray(app.clone()));
            }
            "restart" => {
                let app = app.clone();
                tauri::async_runtime::spawn(async move {
                    if let Err(error) = app.state::<ControlPanel>().restart().await {
                        eprintln!("Could not restart AgentBridgeLens: {error}");
                        show_panel(&app);
                    }
                    let state = app.state::<ControlPanel>().manager().state();
                    let _ = app.emit("bridge://status", state.status());
                });
            }
            "quit" => {
                let app = app.clone();
                tauri::async_runtime::spawn(async move {
                    if let Err(error) = app.state::<ControlPanel>().quit().await {
                        eprintln!("Could not stop AgentBridgeLens cleanly: {error}");
                    }
                    app.exit(0);
                });
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if matches!(
                event,
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                }
            ) {
                show_panel(tray.app_handle());
            }
        })
        .build(app)?;

    let app = app.clone();
    let state = app.state::<ControlPanel>().manager().state();
    let mut events = state.subscribe();
    tauri::async_runtime::spawn(async move {
        // Run startup alongside the event forwarder so slow binds do not block the tray.
        let startup = app.clone();
        tauri::async_runtime::spawn(async move {
            startup.state::<ControlPanel>().auto_start().await;
            let state = startup.state::<ControlPanel>().manager().state();
            let _ = startup.emit("bridge://status", state.status());
        });
        loop {
            match events.recv().await {
                Ok(BridgeEvent::ServerStatusChanged(payload)) => {
                    let _ = app.emit("bridge://status", payload);
                    refresh(&tray, &status, &state);
                }
                Ok(BridgeEvent::BrowserListChanged(payload)) => {
                    let _ = app.emit("bridge://browsers", payload);
                    refresh(&tray, &status, &state);
                }
                Ok(BridgeEvent::ActivityLogged(entry)) => {
                    let _ = app.emit("bridge://activity", Some(entry));
                }
                Ok(BridgeEvent::ActivitiesCleared) => {
                    let _ = app.emit("bridge://activity", ());
                }
                Err(RecvError::Lagged(_)) => {
                    let _ = app.emit("bridge://status", state.status());
                    let _ = app.emit("bridge://browsers", state.browsers());
                    let _ = app.emit("bridge://activity", ());
                    refresh(&tray, &status, &state);
                }
                Err(RecvError::Closed) => break,
            }
        }
    });
    Ok(())
}

fn refresh(tray: &TrayIcon, item: &MenuItem<tauri::Wry>, state: &BridgeState) {
    let label = match state.status() {
        ServerStatus::Running { .. } => "Running",
        ServerStatus::Stopped => "Stopped",
    };
    let online = state
        .browsers()
        .iter()
        .filter(|browser| browser.connected)
        .count();
    let _ = item.set_text(format!("{label} · {online} online"));
    let _ = tray.set_tooltip(Some(format!("AgentBridgeLens · {label}")));
}

pub fn show_panel(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}
