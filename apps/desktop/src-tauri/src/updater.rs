use std::{
    sync::Mutex as StdMutex,
    time::{Duration, Instant},
};

use agentbridgelens_desktop::bridge::{
    updater::{expected_download, feed_url, index_url, latest_on_page, should_update},
    UpdateChannel,
};
use serde::Serialize;
use tauri::{menu::MenuItem, AppHandle, Emitter, Manager, Wry};
use tauri_plugin_updater::{Update, UpdaterExt};
use tokio::sync::Mutex;

use crate::commands::ControlPanel;

const CHECK_TIMEOUT: Duration = Duration::from_secs(15);
const CHECK_LABEL: &str = "Check for Updates";

pub struct Updates {
    operation: Mutex<()>,
    available: StdMutex<Option<UpdateStatus>>,
    menu: MenuItem<Wry>,
}

impl Updates {
    pub fn new(menu: MenuItem<Wry>) -> Self {
        Self {
            operation: Mutex::new(()),
            available: StdMutex::new(None),
            menu,
        }
    }

    pub fn available(&self) -> Option<UpdateStatus> {
        self.available.lock().unwrap().clone()
    }

    pub fn set_available(&self, status: Option<&UpdateStatus>) {
        let available = status.filter(|status| status.state == State::Available);
        *self.available.lock().unwrap() = available.cloned();
        let label = match available.and_then(|status| status.latest_version.as_deref()) {
            Some(version) => format!("Update Available (v{version})"),
            None => CHECK_LABEL.into(),
        };
        let _ = self.menu.set_text(label);
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum State {
    Available,
    UpToDate,
    Unavailable,
    Error,
}

#[derive(Clone, Serialize)]
pub struct UpdateStatus {
    state: State,
    pub channel: UpdateChannel,
    current_version: String,
    latest_version: Option<String>,
    notes: Option<String>,
    pub_date: Option<String>,
    message: String,
}

impl UpdateStatus {
    fn new(
        app: &AppHandle,
        channel: UpdateChannel,
        state: State,
        message: impl Into<String>,
    ) -> Self {
        Self {
            state,
            channel,
            current_version: app.package_info().version.to_string(),
            latest_version: None,
            notes: None,
            pub_date: None,
            message: message.into(),
        }
    }
}

enum Lookup {
    Available(Box<Update>),
    UpToDate,
    Unavailable(&'static str),
}

async fn find_update(
    app: &AppHandle,
    channel: UpdateChannel,
) -> Result<Lookup, Box<dyn std::error::Error + Send + Sync>> {
    let mut headers = reqwest::header::HeaderMap::new();
    if channel == UpdateChannel::Dev {
        let Some(token) = std::env::var("ABL_GITEA_PACKAGES_TOKEN")
            .ok()
            .filter(|s| !s.trim().is_empty())
        else {
            return Ok(Lookup::Unavailable("Dev builds are on Gitea. Install one from the signed-in package registry, or set ABL_GITEA_PACKAGES_TOKEN for automatic Dev updates."));
        };
        let mut value = reqwest::header::HeaderValue::from_str(&format!("token {token}"))?;
        value.set_sensitive(true);
        headers.insert(reqwest::header::AUTHORIZATION, value);
    }
    let client = reqwest::Client::builder()
        .user_agent("AgentBridgeLens-Desktop")
        .timeout(CHECK_TIMEOUT)
        .build()?;
    let mut latest = None;
    for page in 1.. {
        let response = client
            .get(index_url(channel, page))
            .headers(headers.clone())
            .send()
            .await?
            .error_for_status()?;
        // Use the service's pagination signal, but construct each URL locally.
        let more = channel == UpdateChannel::Dev
            && response
                .headers()
                .get(reqwest::header::LINK)
                .and_then(|h| h.to_str().ok())
                .is_some_and(|links| links.contains("rel=\"next\""));
        latest = latest.max(latest_on_page(channel, &response.bytes().await?)?);
        if !more {
            break;
        }
    }
    let Some(version) = latest else {
        return Ok(Lookup::Unavailable(match channel {
            UpdateChannel::Stable => "The first stable desktop release is not available yet.",
            UpdateChannel::Dev => "No verified development build is available on Gitea yet.",
        }));
    };
    if !should_update(channel, &app.package_info().version, &version) {
        return Ok(Lookup::UpToDate);
    }
    let selected = version.clone();
    let update = app
        .updater_builder()
        .endpoints(vec![feed_url(channel, &version).parse()?])?
        .headers(headers)
        .version_comparator(move |current, remote| {
            remote.version == selected && should_update(channel, &current, &remote.version)
        })
        .timeout(CHECK_TIMEOUT)
        .build()?
        .check()
        .await?;
    let Some(update) = update else {
        return Err("The update manifest does not match the selected version.".into());
    };
    // The updater reuses its headers when downloading. Keep the Gitea read token on its registry.
    if !expected_download(channel, &version, &update.download_url) {
        return Err("Unexpected update download location.".into());
    }
    Ok(Lookup::Available(Box::new(update)))
}

pub async fn check(app: &AppHandle, channel: UpdateChannel) -> UpdateStatus {
    let updates = app.state::<Updates>();
    let Ok(_operation) = updates.operation.try_lock() else {
        return UpdateStatus::new(
            app,
            channel,
            State::Error,
            "An update check or installation is already running.",
        );
    };
    #[cfg(target_os = "linux")]
    let result = if app.env().appimage.is_none() {
        UpdateStatus::new(app, channel, State::Unavailable, "Automatic updates on Linux require the AppImage. Download the latest DEB to update this installation.")
    } else {
        check_feed(app, channel).await
    };
    #[cfg(not(target_os = "linux"))]
    let result = check_feed(app, channel).await;

    app.state::<ControlPanel>()
        .publish_update(app, &result)
        .await;
    result
}

async fn check_feed(app: &AppHandle, channel: UpdateChannel) -> UpdateStatus {
    match find_update(app, channel).await {
        Ok(Lookup::Available(update)) => {
            let mut status = UpdateStatus::new(
                app,
                channel,
                State::Available,
                format!("Version {} is available.", update.version),
            );
            status.latest_version = Some(update.version);
            status.notes = update.body;
            status.pub_date = update.raw_json["pub_date"].as_str().map(str::to_owned);
            status
        }
        Ok(Lookup::UpToDate) => {
            UpdateStatus::new(app, channel, State::UpToDate, "You're up to date.")
        }
        Ok(Lookup::Unavailable(reason)) => {
            UpdateStatus::new(app, channel, State::Unavailable, reason)
        }
        Err(error) => UpdateStatus::new(
            app,
            channel,
            State::Error,
            format!("Could not check for updates: {error}"),
        ),
    }
}

#[derive(Clone, Copy, Serialize)]
struct Progress {
    downloaded: u64,
    total: Option<u64>,
}

pub async fn install(app: &AppHandle, channel: UpdateChannel) -> Result<(), String> {
    let updates = app.state::<Updates>();
    let _operation = updates
        .operation
        .try_lock()
        .map_err(|_| "An update check or installation is already running.")?;
    #[cfg(target_os = "linux")]
    if app.env().appimage.is_none() {
        return Err("Automatic updates on Linux require the AppImage.".into());
    }

    let _ = app.emit(
        "app://update-progress",
        Progress {
            downloaded: 0,
            total: None,
        },
    );
    let update = match find_update(app, channel)
        .await
        .map_err(|error| error.to_string())?
    {
        Lookup::Available(update) => update,
        Lookup::Unavailable(reason) => return Err(reason.into()),
        Lookup::UpToDate => {
            let status = UpdateStatus::new(app, channel, State::UpToDate, "You're up to date.");
            app.state::<ControlPanel>()
                .publish_update(app, &status)
                .await;
            return Ok(());
        }
    };
    let mut progress = Progress {
        downloaded: 0,
        total: None,
    };
    let mut last_emit = None::<Instant>;
    let bytes = update
        .download(
            |chunk, total| {
                progress.downloaded += chunk as u64;
                progress.total = total;
                if last_emit.is_none_or(|time| time.elapsed() >= Duration::from_millis(100))
                    || total == Some(progress.downloaded)
                {
                    let _ = app.emit("app://update-progress", progress);
                    last_emit = Some(Instant::now());
                }
            },
            || {},
        )
        .await
        .map_err(|error| error.to_string())?;
    progress.total = Some(progress.downloaded);
    let _ = app.emit("app://update-progress", progress);

    let panel = app.state::<ControlPanel>();
    // The Windows plugin launches the installer (which relaunches the app) and exits in install().
    #[cfg(windows)]
    let was_running = panel.quit_for_update().await?;

    let installed = tauri::async_runtime::spawn_blocking(move || update.install(bytes))
        .await
        .map_err(|error| error.to_string())
        .and_then(|result| result.map_err(|error| error.to_string()));
    #[cfg(windows)]
    if installed.is_err() {
        panel.resume_after_failed_update(was_running).await;
    }
    installed?;
    panel.quit().await?;
    app.restart();
}

pub async fn from_tray(app: AppHandle) {
    let channel = app.state::<ControlPanel>().update_preferences().await.0;
    let _ = app.emit("app://show-updates", ());
    if app
        .state::<Updates>()
        .available()
        .is_some_and(|status| status.channel == channel)
    {
        if let Err(error) = install(&app, channel).await {
            let _ = app.emit(
                "app://update-error",
                format!("Could not install the update: {error}"),
            );
        }
    } else {
        check(&app, channel).await;
    }
}
