use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{
    extract::{
        ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade},
        FromRequestParts, Request, State,
    },
    http::{header, Method, StatusCode},
    response::{IntoResponse, Response},
    Json, Router,
};
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use thiserror::Error;
use tokio::{
    sync::{mpsc, oneshot},
    time::{self, Instant, MissedTickBehavior},
};
use tokio_util::{sync::CancellationToken, task::TaskTracker};
use uuid::Uuid;

use super::{bearer_authorized, matches_token, utf16_length, BridgeConfig, BridgeState};

const HEARTBEAT: Duration = Duration::from_secs(20);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(120);
const MAX_MESSAGE_SIZE: usize = 24 * 1024 * 1024;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserInfo {
    pub browser_id: String,
    pub name: String,
    pub registered: bool,
    pub connected: bool,
}

#[derive(Debug, Error)]
pub enum RelayError {
    #[error("Chrome extension not connected or browserId required. Call list_browsers and select a browserId.")]
    NoDefault,
    #[error("browserId required. Call list_browsers; multiple browsers must never share a default target.")]
    AmbiguousDefault,
    #[error("Browser '{0}' is offline or unknown; no other browser was selected.")]
    BrowserUnavailable(String),
    #[error("Browser '{0}' disconnected during this call; observe before retrying.")]
    TargetChanged(String),
    #[error("Extension disconnected")]
    Disconnected,
    #[error("Tool '{0}' timed out after 120s; its outcome may be unknown.")]
    TimedOut(String),
    #[error("Browser connection is busy")]
    Busy,
    #[error("{message}")]
    Browser {
        message: String,
        code: Option<String>,
    },
}

type PendingKey = (Uuid, Uuid);
type PendingReply = oneshot::Sender<Result<Value, RelayError>>;

#[derive(Default)]
struct Connections {
    browsers: IndexMap<String, Browser>,
    legacy_id: Option<String>,
    pending: HashMap<PendingKey, PendingReply>,
}

struct Browser {
    name: String,
    registered: bool,
    connection: Option<Connection>,
}

struct Connection {
    id: Uuid,
    outgoing: mpsc::Sender<String>,
}

pub(crate) struct Target {
    pub browser_id: String,
    connection_id: Uuid,
}

#[derive(Clone, Default)]
pub struct WsRelay {
    connections: Arc<Mutex<Connections>>,
}

impl Connections {
    fn list(&self) -> Vec<BrowserInfo> {
        self.browsers
            .iter()
            .map(|(id, browser)| BrowserInfo {
                browser_id: id.clone(),
                name: browser.name.clone(),
                registered: browser.registered,
                connected: browser.connection.is_some(),
            })
            .collect()
    }
}

impl WsRelay {
    pub fn list_browsers(&self) -> Vec<BrowserInfo> {
        self.connections.lock().unwrap().list()
    }

    pub async fn send(
        &self,
        browser_id: Option<&str>,
        tool: &str,
        params: Value,
    ) -> Result<Value, RelayError> {
        let target = self.target(browser_id)?;
        self.send_to(target, tool, params).await
    }

    pub(crate) fn target(&self, browser_id: Option<&str>) -> Result<Target, RelayError> {
        let connections = self.connections.lock().unwrap();
        let selected = browser_id.or(connections.legacy_id.as_deref());
        let Some((id, browser, connection)) = selected.and_then(|id| {
            let browser = connections.browsers.get(id)?;
            Some((id, browser, browser.connection.as_ref()?))
        }) else {
            return Err(browser_id.map_or(RelayError::NoDefault, |id| {
                RelayError::BrowserUnavailable(id.to_owned())
            }));
        };
        if browser_id.is_none()
            && (browser.registered
                || connections
                    .browsers
                    .values()
                    .filter(|browser| browser.connection.is_some())
                    .count()
                    != 1)
        {
            return Err(RelayError::AmbiguousDefault);
        }
        Ok(Target {
            browser_id: id.to_owned(),
            connection_id: connection.id,
        })
    }

    pub(crate) async fn send_to(
        &self,
        target: Target,
        tool: &str,
        params: Value,
    ) -> Result<Value, RelayError> {
        let id = Uuid::new_v4();
        let key = (target.connection_id, id);
        let (tx, rx) = oneshot::channel();
        let wire = json!({"id": id.to_string(), "tool": tool, "params": params}).to_string();
        {
            let mut connections = self.connections.lock().unwrap();
            let connection = connections
                .browsers
                .get(&target.browser_id)
                .and_then(|browser| browser.connection.as_ref())
                .filter(|connection| connection.id == target.connection_id)
                .ok_or(RelayError::TargetChanged(target.browser_id))?;

            connection
                .outgoing
                .try_send(wire)
                .map_err(|error| match error {
                    mpsc::error::TrySendError::Full(_) => RelayError::Busy,
                    mpsc::error::TrySendError::Closed(_) => RelayError::Disconnected,
                })?;
            connections.pending.insert(key, tx);
        }

        // Clear pending entries when the HTTP caller drops the future as well as on timeout.
        let _pending = PendingRequest { relay: self, key };
        time::timeout(REQUEST_TIMEOUT, rx)
            .await
            .map_err(|_| RelayError::TimedOut(tool.to_owned()))?
            .unwrap_or(Err(RelayError::Disconnected))
    }

    fn settle(&self, connection_id: Uuid, message: BrowserResponse) {
        let Ok(id) = Uuid::parse_str(&message.id) else {
            return;
        };
        if message.id != id.to_string() {
            return;
        }
        if let Some(reply) = self
            .connections
            .lock()
            .unwrap()
            .pending
            .remove(&(connection_id, id))
        {
            let result = match message.error {
                Some(error) => Err(RelayError::Browser {
                    message: error.message,
                    code: error.code,
                }),
                None => Ok(message.result),
            };
            let _ = reply.send(result);
        }
    }
}

struct PendingRequest<'a> {
    relay: &'a WsRelay,
    key: PendingKey,
}

impl Drop for PendingRequest<'_> {
    fn drop(&mut self) {
        self.relay
            .connections
            .lock()
            .unwrap()
            .pending
            .remove(&self.key);
    }
}

#[derive(Clone)]
struct RelayService {
    config: Arc<BridgeConfig>,
    relay: WsRelay,
    state: Arc<BridgeState>,
    shutdown: CancellationToken,
    sessions: TaskTracker,
}

impl RelayService {
    fn update_browsers<T>(&self, update: impl FnOnce(&mut Connections) -> T) -> T {
        let mut connections = self.relay.connections.lock().unwrap();
        let value = update(&mut connections);
        self.state.set_browsers(connections.list());
        value
    }

    async fn connect(self, mut socket: WebSocket) {
        let connection_id = Uuid::new_v4();
        let mut browser_id = format!("legacy-{connection_id}");
        let (outgoing, mut requests) = mpsc::channel(32);
        self.update_browsers(|connections| {
            connections
                .legacy_id
                .get_or_insert_with(|| browser_id.clone());
            connections.browsers.insert(
                browser_id.clone(),
                Browser {
                    name: "Legacy Chrome (unregistered)".into(),
                    registered: false,
                    connection: Some(Connection {
                        id: connection_id,
                        outgoing,
                    }),
                },
            );
        });

        tokio::select! {
            biased;
            _ = self.shutdown.cancelled() => {}
            _ = self.run_socket(&mut socket, &mut requests, connection_id, &mut browser_id) => {}
        }
        self.update_browsers(|connections| {
            if let Some(browser) = connections.browsers.get_mut(&browser_id) {
                debug_assert!(browser
                    .connection
                    .as_ref()
                    .is_some_and(|item| item.id == connection_id));
                if browser.registered || connections.legacy_id.as_ref() == Some(&browser_id) {
                    browser.connection = None;
                } else {
                    connections.browsers.shift_remove(&browser_id);
                }
            }
            connections
                .pending
                .retain(|(owner, _), _| *owner != connection_id);
        });
    }

    async fn run_socket(
        &self,
        socket: &mut WebSocket,
        requests: &mut mpsc::Receiver<String>,
        connection_id: Uuid,
        browser_id: &mut String,
    ) {
        let mut heartbeat = time::interval_at(Instant::now() + HEARTBEAT, HEARTBEAT);
        heartbeat.set_missed_tick_behavior(MissedTickBehavior::Skip);
        loop {
            let result = tokio::select! {
                _ = heartbeat.tick() => socket.send(Message::Text(r#"{"t":"ping"}"#.into())).await,
                Some(wire) = requests.recv() => socket.send(Message::Text(wire.into())).await,
                incoming = socket.recv() => {
                    let bytes = match incoming {
                        Some(Ok(Message::Text(text))) => text.into(),
                        Some(Ok(Message::Binary(bytes))) => bytes,
                        Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
                        _ => break,
                    };
                    match self.handle_message(&bytes, connection_id, browser_id) {
                        Ok(Some(ack)) => socket.send(Message::Text(ack.to_string().into())).await,
                        Ok(None) => continue,
                        Err(reason) => {
                            let _ = socket.send(Message::Close(Some(CloseFrame {
                                code: 1008,
                                reason: reason.into(),
                            }))).await;
                            break;
                        }
                    }
                }
            };
            if result.is_err() {
                break;
            }
        }
    }

    fn handle_message(
        &self,
        bytes: &[u8],
        connection_id: Uuid,
        browser_id: &mut String,
    ) -> Result<Option<Value>, &'static str> {
        let message: Value = serde_json::from_slice(bytes).map_err(|_| "Invalid browser JSON")?;
        if message["t"] == "register_browser" {
            return self.register(message, browser_id).map(Some);
        }

        if !message
            .as_object()
            .is_some_and(|fields| fields.contains_key("result") || fields.contains_key("error"))
        {
            return Err("Invalid browser response");
        }
        let response: BrowserResponse =
            serde_json::from_value(message).map_err(|_| "Invalid browser response")?;
        if response.id.is_empty() || utf16_length(&response.id) > 200 {
            return Err("Invalid browser response");
        }
        self.relay.settle(connection_id, response);
        Ok(None)
    }

    fn register(&self, message: Value, browser_id: &mut String) -> Result<Value, &'static str> {
        let hello: Registration =
            serde_json::from_value(message).map_err(|_| "Invalid browser registration")?;
        let name = hello.name.trim();
        if hello.protocol_version != 2
            || hello.browser_id.is_empty()
            || utf16_length(&hello.browser_id) > 200
            || name.is_empty()
        {
            return Err("Invalid browser registration");
        }

        let mut connections = self.relay.connections.lock().unwrap();
        if connections.browsers[browser_id.as_str()].registered {
            return Err("Invalid browser registration");
        }
        if connections
            .browsers
            .get(&hello.browser_id)
            .is_some_and(|browser| browser.connection.is_some())
        {
            return Err("Browser ID already connected");
        }

        // Never give the implicit legacy route to a later socket.
        let connection = connections
            .browsers
            .shift_remove(browser_id.as_str())
            .unwrap()
            .connection;
        *browser_id = hello.browser_id;
        connections.browsers.insert(
            browser_id.clone(),
            Browser {
                name: name.into(),
                registered: true,
                connection,
            },
        );
        self.state.set_browsers(connections.list());
        Ok(json!({"t": "browser_registered", "protocolVersion": 2, "browserId": browser_id}))
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Registration {
    protocol_version: u32,
    browser_id: String,
    name: String,
}

#[derive(Deserialize)]
struct BrowserResponse {
    id: String,
    #[serde(default)]
    result: Value,
    #[serde(default, deserialize_with = "deserialize_present")]
    error: Option<BrowserError>,
}

fn deserialize_present<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    T::deserialize(deserializer).map(Some)
}

#[derive(Deserialize)]
struct BrowserError {
    message: String,
    #[serde(default, deserialize_with = "deserialize_present")]
    code: Option<String>,
}

pub(crate) fn router(
    config: Arc<BridgeConfig>,
    relay: WsRelay,
    state: Arc<BridgeState>,
    shutdown: CancellationToken,
    sessions: TaskTracker,
) -> Router {
    Router::new()
        .fallback(connection_request)
        .with_state(RelayService {
            config,
            relay,
            state,
            shutdown,
            sessions,
        })
}

async fn connection_request(State(service): State<RelayService>, request: Request) -> Response {
    if request.method() == Method::GET && request.uri() == "/health" {
        let (status, body) = if bearer_authorized(service.config.token(), request.headers()) {
            (
                StatusCode::OK,
                json!({"service": "AgentBridgeLens", "status": "ok"}),
            )
        } else {
            (StatusCode::UNAUTHORIZED, json!({"error": "Unauthorized"}))
        };
        return (status, [(header::CACHE_CONTROL, "no-store")], Json(body)).into_response();
    }
    let token = url::form_urlencoded::parse(request.uri().query().unwrap_or_default().as_bytes())
        .find(|(name, _)| name == "token")
        .map(|(_, token)| token);
    if request.uri().path() != "/" && token.is_none() {
        return (StatusCode::NOT_FOUND, Json(json!({"error": "Not found"}))).into_response();
    }
    let authorized = service.config.token().is_none_or(|expected| {
        token.is_some_and(|actual| matches_token(expected, actual.as_bytes()))
    });
    let (mut parts, _) = request.into_parts();
    let Ok(upgrade) = WebSocketUpgrade::from_request_parts(&mut parts, &()).await else {
        return (StatusCode::NOT_FOUND, Json(json!({"error": "Not found"}))).into_response();
    };
    if !authorized {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({"error": "Unauthorized"})),
        )
            .into_response();
    }

    // Count the handshake before axum spawns the upgraded socket task.
    let session = service.sessions.token();
    upgrade
        .max_message_size(MAX_MESSAGE_SIZE)
        .max_frame_size(MAX_MESSAGE_SIZE)
        .on_upgrade(move |socket| async move {
            let _session = session;
            service.connect(socket).await;
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn timeout_and_caller_cancellation_remove_pending_requests() {
        let relay = WsRelay::default();
        let (outgoing, mut requests) = mpsc::channel(1);
        relay.connections.lock().unwrap().browsers.insert(
            "browser".into(),
            Browser {
                name: "Test browser".into(),
                registered: true,
                connection: Some(Connection {
                    id: Uuid::new_v4(),
                    outgoing,
                }),
            },
        );

        let start = Instant::now();
        let (result, wire) = tokio::join!(
            relay.send(Some("browser"), "get_page_info", json!({})),
            requests.recv(),
        );
        assert!(wire.is_some());
        assert_eq!(start.elapsed(), REQUEST_TIMEOUT);
        assert!(matches!(result, Err(RelayError::TimedOut(tool)) if tool == "get_page_info"));
        assert!(relay.connections.lock().unwrap().pending.is_empty());

        let call = relay.send(Some("browser"), "get_page_info", json!({}));
        let mut call = Box::pin(call);
        tokio::select! {
            result = &mut call => panic!("call completed before it was cancelled: {result:?}"),
            wire = requests.recv() => assert!(wire.is_some()),
        }
        assert_eq!(relay.connections.lock().unwrap().pending.len(), 1);
        drop(call);
        assert!(relay.connections.lock().unwrap().pending.is_empty());
    }
}
