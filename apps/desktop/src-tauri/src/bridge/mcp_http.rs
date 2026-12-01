use std::sync::{Arc, LazyLock};

use axum::{
    body::to_bytes,
    extract::{Request, State},
    http::{header, HeaderMap, HeaderValue, Method, StatusCode},
    response::{IntoResponse, Response},
    Json, Router,
};
use serde_json::{json, Map, Value};
use tokio_util::sync::CancellationToken;

use super::{
    bearer_authorized, mcp_tools, utf16_length, BridgeConfig, BridgeState, SourceTracer, WsRelay,
};

const PROTOCOL_VERSIONS: &[&str] = &[
    "2025-11-25",
    "2025-06-18",
    "2025-03-26",
    "2024-11-05",
    "2024-10-07",
];
const MAX_BODY: usize = 4 * 1024 * 1024;

#[derive(Clone)]
struct McpHttpServer {
    config: Arc<BridgeConfig>,
    relay: WsRelay,
    tracer: SourceTracer,
    state: Arc<BridgeState>,
    shutdown: CancellationToken,
}

pub(super) fn router(
    config: Arc<BridgeConfig>,
    relay: WsRelay,
    tracer: SourceTracer,
    state: Arc<BridgeState>,
    shutdown: CancellationToken,
) -> Router {
    Router::new().fallback(request).with_state(McpHttpServer {
        config,
        relay,
        tracer,
        state,
        shutdown,
    })
}

async fn request(State(service): State<McpHttpServer>, request: Request) -> Response {
    if request.uri().path() != "/mcp" {
        return http_error(StatusCode::NOT_FOUND, "Not found");
    }

    let mut origins = request.headers().get_all(header::ORIGIN).iter();
    let origin = origins.next().cloned();
    if origins.next().is_some()
        || origin.as_ref().is_some_and(|origin| {
            !service
                .config
                .allowed_origins
                .iter()
                .any(|allowed| allowed.as_bytes() == origin.as_bytes())
        })
    {
        return http_error(StatusCode::FORBIDDEN, "Origin not allowed");
    }

    let mut response = tokio::select! {
        biased;
        _ = service.shutdown.cancelled() => http_error(StatusCode::SERVICE_UNAVAILABLE, "Bridge stopping"),
        response = serve(&service, request) => response,
    };

    if let Some(origin) = origin {
        let headers = response.headers_mut();
        headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin);
        headers.insert(header::VARY, HeaderValue::from_static("Origin"));
        headers.insert(
            header::ACCESS_CONTROL_ALLOW_METHODS,
            HeaderValue::from_static("POST, OPTIONS"),
        );
        headers.insert(header::ACCESS_CONTROL_ALLOW_HEADERS, HeaderValue::from_static(
            "Authorization, Content-Type, Accept, MCP-Protocol-Version, MCP-Session-Id, Last-Event-ID",
        ));
    }
    response
}

async fn serve(service: &McpHttpServer, request: Request) -> Response {
    if request.method() == Method::OPTIONS {
        return StatusCode::NO_CONTENT.into_response();
    }
    if !bearer_authorized(service.config.token(), request.headers()) {
        let mut response = http_error(StatusCode::UNAUTHORIZED, "Unauthorized");
        response.headers_mut().insert(
            header::WWW_AUTHENTICATE,
            HeaderValue::from_static("Bearer realm=\"AgentBridgeLens\""),
        );
        return response;
    }
    if request.method() != Method::POST {
        let mut response = http_error(
            StatusCode::METHOD_NOT_ALLOWED,
            "Standalone SSE streams and sessions are not supported",
        );
        response
            .headers_mut()
            .insert(header::ALLOW, HeaderValue::from_static("POST, OPTIONS"));
        return response;
    }

    let mut ids = url::form_urlencoded::parse(request.uri().query().unwrap_or_default().as_bytes())
        .filter(|(key, _)| key == "browserId")
        .map(|(_, id)| id);
    let id = ids.next().map(std::borrow::Cow::into_owned);
    if ids.next().is_some()
        || id
            .as_deref()
            .is_some_and(|id| id.is_empty() || utf16_length(id) > 200)
    {
        return http_error(StatusCode::BAD_REQUEST, "Invalid browserId binding");
    }
    let configured = service.config.bound_browser_id.as_deref();
    if let (Some(configured), Some(id)) = (configured, id.as_deref()) {
        if configured != id {
            return http_error(
                StatusCode::BAD_REQUEST,
                "browserId conflicts with the server browser binding",
            );
        }
    }

    if let Err((status, message)) = validate_headers(request.headers()) {
        return http_error(status, message);
    }
    let bytes = match to_bytes(request.into_body(), MAX_BODY).await {
        Ok(bytes) => bytes,
        Err(_) => return http_error(StatusCode::BAD_REQUEST, "Unable to read MCP request body"),
    };
    let message: Value = match serde_json::from_slice(&bytes) {
        Ok(message) => message,
        Err(_) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(rpc_error(Value::Null, -32700, "Parse error")),
            )
                .into_response()
        }
    };
    let bound_browser = configured.or(id.as_deref());
    if let Some(batch) = message.as_array().filter(|batch| !batch.is_empty()) {
        let mut responses = Vec::new();
        for message in batch {
            if let Some(response) = dispatch(service, message, bound_browser).await {
                responses.push(response);
            }
        }
        return if responses.is_empty() {
            StatusCode::ACCEPTED.into_response()
        } else {
            Json(responses).into_response()
        };
    }
    match dispatch(service, &message, bound_browser).await {
        None => StatusCode::ACCEPTED.into_response(),
        Some(response) if response["error"]["code"] == -32600 => {
            (StatusCode::BAD_REQUEST, Json(response)).into_response()
        }
        Some(response) => Json(response).into_response(),
    }
}

fn validate_headers(headers: &HeaderMap) -> Result<(), (StatusCode, &'static str)> {
    if headers.get("mcp-protocol-version").is_some_and(|version| {
        version
            .to_str()
            .map_or(true, |version| !PROTOCOL_VERSIONS.contains(&version))
    }) {
        return Err((StatusCode::BAD_REQUEST, "Unsupported MCP protocol version"));
    }
    // Ordinary MCP clients send both JSON and SSE in Accept. Honor JSON-only
    // clients as this endpoint always returns JSON for requests.
    if headers.contains_key(header::ACCEPT)
        && !headers.get_all(header::ACCEPT).iter().any(|value| {
            value.to_str().is_ok_and(|value| {
                value.split(',').any(|range| {
                    let mut parts = range.split(';');
                    let kind = parts.next().unwrap_or_default().trim();
                    let accepts_json = matches!(kind, "application/json" | "application/*" | "*/*");
                    accepts_json
                        && parts.all(|param| {
                            param
                                .trim()
                                .strip_prefix("q=")
                                .is_none_or(|q| q.parse::<f32>().is_ok_and(|q| q > 0.0 && q <= 1.0))
                        })
                })
            })
        })
    {
        return Err((
            StatusCode::NOT_ACCEPTABLE,
            "Client must accept application/json",
        ));
    }
    if headers.get(header::CONTENT_TYPE).is_some_and(|value| {
        !value.to_str().is_ok_and(|value| {
            value
                .split(';')
                .next()
                .unwrap_or_default()
                .trim()
                .eq_ignore_ascii_case("application/json")
        })
    }) {
        return Err((
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "Content-Type must be application/json",
        ));
    }
    Ok(())
}

async fn dispatch(
    service: &McpHttpServer,
    message: &Value,
    bound_browser: Option<&str>,
) -> Option<Value> {
    let id = message.get("id");
    let method = message["method"].as_str();
    if message["jsonrpc"] != "2.0"
        || method.is_none()
        || id.is_some_and(|id| !(id.is_string() || id.is_number()))
        || message
            .get("params")
            .is_some_and(|params| !params.is_object())
    {
        return Some(rpc_error(Value::Null, -32600, "Invalid Request"));
    }
    let id = id?.clone(); // JSON-RPC notifications receive no response.
    let params = &message["params"];
    let result = match method.unwrap() {
        "initialize" => {
            let Some(requested) = params["protocolVersion"].as_str() else {
                return Some(rpc_error(id, -32602, "Missing initialize protocolVersion"));
            };
            let version = PROTOCOL_VERSIONS
                .iter()
                .copied()
                .find(|version| *version == requested)
                .unwrap_or(PROTOCOL_VERSIONS[0]);
            json!({
                "protocolVersion": version,
                "capabilities": { "tools": { "listChanged": true } },
                "serverInfo": { "name": "AgentBridgeLens", "version": env!("CARGO_PKG_VERSION") }
            })
        }
        "ping" => json!({}),
        "tools/list" => json!({ "tools": &*mcp_tools::TOOLS }),
        "tools/call" => {
            static EMPTY: LazyLock<Map<String, Value>> = LazyLock::new(Map::new);
            let Some(name) = params["name"].as_str() else {
                return Some(rpc_error(id, -32602, "Missing tool name"));
            };
            let arguments = match params.get("arguments") {
                None => &*EMPTY,
                Some(Value::Object(arguments)) => arguments,
                _ => return Some(rpc_error(id, -32602, "Tool arguments must be an object")),
            };
            mcp_tools::call(
                name,
                arguments,
                bound_browser,
                &service.relay,
                &service.tracer,
                &service.state,
            )
            .await
        }
        _ => return Some(rpc_error(id, -32601, "Method not found")),
    };
    Some(json!({ "jsonrpc": "2.0", "id": id, "result": result }))
}

fn rpc_error(id: Value, code: i32, message: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
}

fn http_error(status: StatusCode, message: &str) -> Response {
    (status, Json(rpc_error(Value::Null, -32000, message))).into_response()
}
