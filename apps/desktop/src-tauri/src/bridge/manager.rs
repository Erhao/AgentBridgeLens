use std::{io, sync::Arc};

use thiserror::Error;
use tokio::{net::TcpListener, sync::Mutex, task::JoinHandle};
use tokio_util::{sync::CancellationToken, task::TaskTracker};

use super::{
    mcp_http, ws_relay, BridgeConfig, BridgeState, ConfigError, ServerStatus, SourceTracer, WsRelay,
};

#[derive(Debug, Error)]
pub enum ManagerError {
    #[error(transparent)]
    Config(#[from] ConfigError),
    #[error("Bridge is already running")]
    AlreadyRunning,
    #[error("Could not bind {service} listener on {host}:{port}: {source}")]
    Bind {
        service: &'static str,
        host: String,
        port: u16,
        source: io::Error,
    },
    #[error("Could not read listener address: {0}")]
    Address(#[from] io::Error),
    #[error("Could not initialize source tracer: {0}")]
    SourceTracer(#[from] reqwest::Error),
    #[error("Bridge server task failed: {0}")]
    Task(#[from] tokio::task::JoinError),
}

#[derive(Default)]
pub struct BridgeManager {
    state: Arc<BridgeState>,
    running: Mutex<Option<RunningBridge>>,
}

struct RunningBridge {
    relay: WsRelay,
    shutdown: CancellationToken,
    task: JoinHandle<()>,
}

impl Drop for RunningBridge {
    fn drop(&mut self) {
        self.shutdown.cancel();
    }
}

impl BridgeManager {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn state(&self) -> Arc<BridgeState> {
        Arc::clone(&self.state)
    }

    pub async fn relay(&self) -> Option<WsRelay> {
        self.running
            .lock()
            .await
            .as_ref()
            .map(|running| running.relay.clone())
    }

    pub async fn start(&self, config: BridgeConfig) -> Result<ServerStatus, ManagerError> {
        let mut running = self.running.lock().await;
        self.start_locked(&mut running, config).await
    }

    pub async fn stop(&self) -> Result<(), ManagerError> {
        Self::stop_locked(&mut *self.running.lock().await).await
    }

    pub async fn restart(&self, config: BridgeConfig) -> Result<ServerStatus, ManagerError> {
        config.validate()?;
        let mut running = self.running.lock().await;
        Self::stop_locked(&mut running).await?;
        self.start_locked(&mut running, config).await
    }

    async fn stop_locked(running: &mut Option<RunningBridge>) -> Result<(), ManagerError> {
        let Some(bridge) = running.as_mut() else {
            return Ok(());
        };
        bridge.shutdown.cancel();
        // Keep the task handle until shutdown completes, even if stop is cancelled.
        let result = (&mut bridge.task).await;
        *running = None;
        result?;
        Ok(())
    }

    async fn start_locked(
        &self,
        running: &mut Option<RunningBridge>,
        config: BridgeConfig,
    ) -> Result<ServerStatus, ManagerError> {
        if running.is_some() {
            return Err(ManagerError::AlreadyRunning);
        }
        config.validate()?;
        let tracer = SourceTracer::new()?;
        let ws = bind("WebSocket", &config.ws_host, config.ws_port).await?;
        let http = bind("MCP HTTP", &config.http_host, config.http_port).await?;
        let status = ServerStatus::Running {
            ws_addr: ws.local_addr()?,
            http_addr: http.local_addr()?,
        };

        let config = Arc::new(config);
        let shutdown = CancellationToken::new();
        let sessions = TaskTracker::new();
        let relay = WsRelay::default();
        let ws_router = ws_relay::router(
            config.clone(),
            relay.clone(),
            self.state(),
            shutdown.clone(),
            sessions.clone(),
        );
        let http_router = mcp_http::router(
            config,
            relay.clone(),
            tracer,
            self.state(),
            shutdown.clone(),
        );
        let state = self.state();
        let ws_shutdown = shutdown.clone();
        let http_shutdown = shutdown.clone();
        self.state.set_status(status);
        let task = tokio::spawn(async move {
            let (ws_result, http_result) = tokio::join!(
                axum::serve(ws, ws_router).with_graceful_shutdown(ws_shutdown.cancelled_owned()),
                axum::serve(http, http_router)
                    .with_graceful_shutdown(http_shutdown.cancelled_owned()),
            );
            sessions.close();
            sessions.wait().await;
            state.set_browsers(vec![]);
            state.set_status(ServerStatus::Stopped);
            // axum's TCP serve loop retries listener errors and only returns on shutdown.
            debug_assert!(ws_result.is_ok() && http_result.is_ok());
        });
        *running = Some(RunningBridge {
            relay,
            shutdown,
            task,
        });
        Ok(status)
    }
}

async fn bind(service: &'static str, host: &str, port: u16) -> Result<TcpListener, ManagerError> {
    TcpListener::bind((host, port))
        .await
        .map_err(|source| ManagerError::Bind {
            service,
            host: host.into(),
            port,
            source,
        })
}
