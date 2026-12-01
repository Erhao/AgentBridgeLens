use std::{
    sync::Mutex as StdMutex,
    time::{Duration, Instant},
};

use agentbridgelens_desktop::bridge::{
    updater::{feed_url, should_update},
    UpdateChannel,
};
use serde::Serialize;
use tauri::{menu::MenuItem, AppHandle, Emitter, Manager, Wry};
use tauri_plugin_updater::{Error, Update, UpdaterExt};
use tokio::sync::Mutex;
use url::Url;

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

async fn find_update(app: &AppHandle, channel: UpdateChannel) -> Result<Option<Update>, Error> {
    app.updater_builder()
        .endpoints(vec![Url::parse(feed_url(channel))?])?
        .version_comparator(move |current, remote| {
            should_update(channel, &current, &remote.version)
        })
        .timeout(CHECK_TIMEOUT)
        .build()?
        .check()
        .await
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
        Ok(Some(update)) => {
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
        Ok(None) => UpdateStatus::new(app, channel, State::UpToDate, "You're up to date."),
        Err(error) => {
            // The updater folds all non-successful HTTP responses into ReleaseNotFound.
            // Confirm a 404 before treating the stable channel as unpublished.
            if channel == UpdateChannel::Stable
                && matches!(error, Error::ReleaseNotFound)
                && reqwest::Client::new()
                    .get(feed_url(channel))
                    .timeout(CHECK_TIMEOUT)
                    .send()
                    .await
                    .is_ok_and(|response| response.status() == reqwest::StatusCode::NOT_FOUND)
            {
                return UpdateStatus::new(app, channel, State::Unavailable, "The first stable release is not available yet. Switch to Dev for updates or wait for a stable release.");
            }
            UpdateStatus::new(
                app,
                channel,
                State::Error,
                format!("Could not check for updates: {error}"),
            )
        }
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
    let Some(update) = find_update(app, channel)
        .await
        .map_err(|error| error.to_string())?
    else {
        let status = UpdateStatus::new(app, channel, State::UpToDate, "You're up to date.");
        app.state::<ControlPanel>()
            .publish_update(app, &status)
            .await;
        return Ok(());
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
