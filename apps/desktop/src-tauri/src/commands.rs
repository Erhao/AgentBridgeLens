use agentbridgelens_desktop::bridge::{
    client_snippets, ActivityEntry, BridgeConfig, BridgeManager, BrowserInfo, ClientSnippets,
    ServerStatus, UpdateChannel,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::Mutex;

use crate::updater::{self, UpdateStatus, Updates};

pub struct ControlPanel {
    manager: BridgeManager,
    settings: Mutex<Settings>,
}

struct Settings {
    config: BridgeConfig,
    error: Option<String>,
    exiting: bool,
}

impl ControlPanel {
    pub fn new() -> Self {
        let (config, error) = match BridgeConfig::load() {
            Ok(config) => (config, None),
            Err(error) => (
                BridgeConfig::default(),
                Some(format!(
                    "Could not load saved settings: {error}. Review and save settings to recover."
                )),
            ),
        };
        Self {
            manager: BridgeManager::new(),
            settings: Mutex::new(Settings {
                config,
                error,
                exiting: false,
            }),
        }
    }

    pub fn manager(&self) -> &BridgeManager {
        &self.manager
    }

    pub async fn auto_start(&self) {
        let mut settings = self.settings.lock().await;
        if !settings.exiting && settings.error.is_none() && settings.config.auto_start_bridge {
            if let Err(error) = self.manager.start(settings.config.clone()).await {
                settings.error = Some(error.to_string());
            }
        }
    }

    pub async fn quit(&self) -> Result<(), String> {
        let mut settings = self.settings.lock().await;
        settings.exiting = true;
        self.manager.stop().await.map_err(|error| error.to_string())
    }

    pub async fn restart(&self) -> Result<ServerStatus, String> {
        let mut settings = self.settings.lock().await;
        settings.ensure_active()?;
        let result = self.manager.restart(settings.config.clone()).await;
        settings.error = result.as_ref().err().map(ToString::to_string);
        result.map_err(|error| error.to_string())
    }

    pub async fn update_preferences(&self) -> (UpdateChannel, bool) {
        let settings = self.settings.lock().await;
        (
            settings.config.update_channel,
            settings.config.auto_check_updates && !settings.exiting,
        )
    }

    pub async fn publish_update(&self, app: &AppHandle, status: &UpdateStatus) {
        let settings = self.settings.lock().await;
        if status.channel == settings.config.update_channel && !settings.exiting {
            app.state::<Updates>().set_available(Some(status));
            let _ = app.emit("app://update", status);
        }
    }

    #[cfg(windows)]
    pub async fn quit_for_update(&self) -> Result<bool, String> {
        let mut settings = self.settings.lock().await;
        settings.ensure_active()?;
        let was_running = matches!(self.manager.state().status(), ServerStatus::Running { .. });
        self.manager
            .stop()
            .await
            .map_err(|error| error.to_string())?;
        settings.exiting = true;
        Ok(was_running)
    }

    #[cfg(windows)]
    pub async fn resume_after_failed_update(&self, was_running: bool) {
        let mut settings = self.settings.lock().await;
        settings.exiting = false;
        if was_running {
            settings.error = self
                .manager
                .start(settings.config.clone())
                .await
                .err()
                .map(|error| error.to_string());
        }
    }

    fn snapshot(&self, settings: &Settings, app: &AppHandle) -> Snapshot {
        let state = self.manager.state();
        Snapshot {
            config: settings.config.clone(),
            status: state.status(),
            browsers: state.browsers(),
            activities: state.activity(),
            version: app.package_info().version.to_string(),
            available_update: app.state::<Updates>().available(),
            error: settings.error.clone(),
        }
    }
}

impl Settings {
    fn ensure_active(&self) -> Result<(), String> {
        if self.exiting {
            return Err("AgentBridgeLens is quitting".into());
        }
        Ok(())
    }
}

#[derive(Serialize)]
pub struct Snapshot {
    config: BridgeConfig,
    status: ServerStatus,
    browsers: Vec<BrowserInfo>,
    activities: Vec<ActivityEntry>,
    version: String,
    available_update: Option<UpdateStatus>,
    error: Option<String>,
}

#[tauri::command]
pub async fn get_snapshot(
    app: AppHandle,
    panel: State<'_, ControlPanel>,
) -> Result<Snapshot, String> {
    let settings = panel.settings.lock().await;
    Ok(panel.snapshot(&settings, &app))
}

#[tauri::command]
pub async fn save_config(
    app: AppHandle,
    panel: State<'_, ControlPanel>,
    config: BridgeConfig,
) -> Result<Snapshot, String> {
    config.validate().map_err(|error| error.to_string())?;
    let mut settings = panel.settings.lock().await;
    settings.ensure_active()?;
    let was_running = matches!(panel.manager.state().status(), ServerStatus::Running { .. });
    let mut bridge_config = config.clone();
    bridge_config.update_channel = settings.config.update_channel;
    bridge_config.auto_check_updates = settings.config.auto_check_updates;
    let restart = was_running && settings.config != bridge_config;
    let result = async {
        if restart {
            panel
                .manager
                .restart(config.clone())
                .await
                .map_err(|error| error.to_string())?;
        }
        config.save().map_err(|error| error.to_string())
    }
    .await;

    if let Err(error) = result {
        if restart {
            if let Err(rollback) = panel.manager.restart(settings.config.clone()).await {
                let message = format!("{error}. Could not restore the previous Bridge: {rollback}");
                settings.error = Some(message.clone());
                return Err(message);
            }
        }
        return Err(error);
    }

    if settings.config.update_channel != config.update_channel {
        app.state::<Updates>().set_available(None);
    }
    settings.config = config;
    settings.error = None;
    Ok(panel.snapshot(&settings, &app))
}

#[tauri::command]
pub async fn start_bridge(panel: State<'_, ControlPanel>) -> Result<ServerStatus, String> {
    let mut settings = panel.settings.lock().await;
    settings.ensure_active()?;
    let status = panel.manager.state().status();
    if matches!(status, ServerStatus::Running { .. }) {
        return Ok(status);
    }
    let result = panel.manager.start(settings.config.clone()).await;
    settings.error = result.as_ref().err().map(ToString::to_string);
    result.map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn stop_bridge(panel: State<'_, ControlPanel>) -> Result<ServerStatus, String> {
    let mut settings = panel.settings.lock().await;
    settings.ensure_active()?;
    panel
        .manager
        .stop()
        .await
        .map_err(|error| error.to_string())?;
    settings.error = None;
    Ok(panel.manager.state().status())
}

#[tauri::command]
pub async fn restart_bridge(panel: State<'_, ControlPanel>) -> Result<ServerStatus, String> {
    panel.restart().await
}

#[tauri::command]
pub fn clear_activities(panel: State<'_, ControlPanel>) {
    panel.manager.state().clear_activities();
}

#[tauri::command]
pub fn generate_token() -> Result<String, String> {
    let mut bytes = [0; 32];
    getrandom::fill(&mut bytes).map_err(|error| error.to_string())?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

#[tauri::command]
pub async fn get_client_snippets(
    panel: State<'_, ControlPanel>,
    browser_id: Option<String>,
) -> Result<ClientSnippets, String> {
    let settings = panel.settings.lock().await;
    client_snippets(&settings.config, browser_id.as_deref()).map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn check_for_updates(
    app: AppHandle,
    panel: State<'_, ControlPanel>,
    channel: Option<UpdateChannel>,
) -> Result<UpdateStatus, String> {
    let channel = channel.unwrap_or(panel.update_preferences().await.0);
    Ok(updater::check(&app, channel).await)
}

#[tauri::command]
pub async fn install_update(
    app: AppHandle,
    panel: State<'_, ControlPanel>,
    channel: Option<UpdateChannel>,
) -> Result<(), String> {
    let channel = channel.unwrap_or(panel.update_preferences().await.0);
    let result = updater::install(&app, channel).await;
    if let Err(error) = &result {
        let _ = app.emit(
            "app://update-error",
            format!("Could not install the update: {error}"),
        );
    }
    result
}
