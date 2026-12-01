use std::{
    collections::BTreeSet,
    net::SocketAddr,
    sync::atomic::{AtomicUsize, Ordering},
    sync::Arc,
    time::Duration,
};

use agentbridgelens_desktop::bridge::{
    BridgeConfig, BridgeEvent, BridgeManager, RelayError, ServerStatus, SourceTracer, WsRelay,
};
use axum::{routing::get, Router};
use base64::{engine::general_purpose::STANDARD, Engine};
use futures_util::{SinkExt, StreamExt};
use reqwest::{Client, Response, StatusCode};
use serde_json::{json, Value};
use tokio::{
    net::{TcpListener, TcpStream},
    time::timeout,
};
use tokio_tungstenite::{
    connect_async,
    tungstenite::{
        protocol::{frame::coding::CloseCode, Message},
        Error,
    },
    MaybeTlsStream, WebSocketStream,
};

const DEADLINE: Duration = Duration::from_secs(5);
type Browser = WebSocketStream<MaybeTlsStream<TcpStream>>;

fn free_config() -> BridgeConfig {
    let ws = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let http = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
    BridgeConfig {
        ws_port: ws.local_addr().unwrap().port(),
        http_port: http.local_addr().unwrap().port(),
        ..BridgeConfig::default()
    }
}

async fn start(config: BridgeConfig) -> (BridgeManager, SocketAddr, SocketAddr) {
    let manager = BridgeManager::new();
    let ServerStatus::Running { ws_addr, http_addr } = manager.start(config).await.unwrap() else {
        panic!("bridge did not start");
    };
    (manager, ws_addr, http_addr)
}

async fn connect(ws: SocketAddr, path: &str) -> Result<Browser, Error> {
    timeout(DEADLINE, connect_async(format!("ws://{ws}{path}")))
        .await
        .unwrap()
        .map(|(socket, _)| socket)
}

async fn send(browser: &mut Browser, value: Value) {
    browser
        .send(Message::Text(value.to_string().into()))
        .await
        .unwrap();
}

async fn receive(browser: &mut Browser) -> Message {
    timeout(DEADLINE, browser.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap()
}

async fn receive_json(browser: &mut Browser) -> Value {
    serde_json::from_str(receive(browser).await.to_text().unwrap()).unwrap()
}

async fn register(browser: &mut Browser, id: &str, name: &str) {
    send_hello(browser, id, name, 2).await;
    assert_eq!(
        receive_json(browser).await,
        json!({"t":"browser_registered", "protocolVersion":2, "browserId":id})
    );
}

async fn send_hello(browser: &mut Browser, id: &str, name: &str, version: u32) {
    send(
        browser,
        json!({"t":"register_browser", "protocolVersion":version, "browserId":id, "name":name}),
    )
    .await;
}

async fn wait_until(mut predicate: impl FnMut() -> bool) {
    timeout(DEADLINE, async {
        while !predicate() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();
}

fn rpc(method: &str, params: Value) -> Value {
    json!({"jsonrpc":"2.0", "id":"request", "method":method, "params":params})
}

fn tool(name: &str, arguments: Value) -> Value {
    rpc("tools/call", json!({"name": name, "arguments": arguments}))
}

async fn post(http: SocketAddr, query: &str, token: Option<&str>, body: Value) -> Response {
    let request = Client::new()
        .post(format!("http://{http}/mcp{query}"))
        .header("Accept", "application/json, text/event-stream")
        .json(&body)
        .timeout(DEADLINE);
    match token {
        Some(token) => request.bearer_auth(token),
        None => request,
    }
    .send()
    .await
    .unwrap()
}

fn text_result(reply: &Value) -> &str {
    reply["result"]["content"][0]["text"].as_str().unwrap()
}

#[test]
fn validates_and_persists_config() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("config/bridge.json");
    let defaults = BridgeConfig::load_from(&path).unwrap();
    assert_eq!(defaults, BridgeConfig::default());
    assert_eq!((defaults.ws_port, defaults.http_port), (19222, 19223));
    let mut config = BridgeConfig {
        http_host: "0.0.0.0".into(),
        ..defaults.clone()
    };
    assert!(config.validate().is_err());
    config.token = Some("  ".into());
    assert!(config.validate().is_err());
    config.token = Some("local-config-test".into());
    config.auto_start_bridge = false;
    config.save_to(&path).unwrap();
    assert_eq!(BridgeConfig::load_from(&path).unwrap(), config);
    config.http_port = 0;
    assert!(config.save_to(&path).is_err());
    assert_eq!(BridgeConfig::load_from(&path).unwrap().http_port, 19223);
    std::fs::write(&path, r#"{"ws_port":65536}"#).unwrap();
    assert!(BridgeConfig::load_from(&path).is_err());
    std::fs::write(&path, r#"{"ws_port":19250}"#).unwrap();
    assert_eq!(BridgeConfig::load_from(&path).unwrap().ws_port, 19250);
}

#[tokio::test]
async fn health_and_websocket_authentication() {
    for token in [None, Some("test token+")] {
        let (manager, ws, _) = start(BridgeConfig {
            token: token.map(str::to_owned),
            ..free_config()
        })
        .await;
        let url = format!("http://{ws}/health");
        let client = Client::new();
        let mut request = client.get(&url);
        if let Some(token) = token {
            let denied = client.get(&url).send().await.unwrap();
            assert_eq!(denied.status(), 401);
            assert_eq!(denied.headers()["cache-control"], "no-store");
            assert_eq!(
                denied.json::<Value>().await.unwrap(),
                json!({"error":"Unauthorized"})
            );
            for path in ["/", "/?token=wrong", "/other?token=wrong"] {
                assert!(
                    matches!(connect(ws, path).await, Err(Error::Http(response)) if response.status() == 401)
                );
            }
            request = request.bearer_auth(token);
        }
        let health = request.send().await.unwrap();
        assert_eq!(health.status(), 200);
        assert_eq!(health.headers()["cache-control"], "no-store");
        assert_eq!(
            health.json::<Value>().await.unwrap(),
            json!({"service":"AgentBridgeLens","status":"ok"})
        );
        let path = if token.is_some() {
            "/custom?token=test%20token%2B"
        } else {
            "/"
        };
        let mut browser = connect(ws, path).await.unwrap();
        register(&mut browser, "first", "Chrome A").await;
        manager.stop().await.unwrap();
    }
}

#[tokio::test]
async fn websocket_routes_by_browser_and_connection() {
    let (manager, ws, _) = start(free_config()).await;
    let relay = manager.relay().await.unwrap();
    let mut first = connect(ws, "/").await.unwrap();
    register(&mut first, "first", " Chrome A ").await;
    assert!(matches!(
        relay.send(None, "get_page_info", json!({})).await,
        Err(RelayError::NoDefault)
    ));
    assert_eq!(relay.list_browsers()[0].name, "Chrome A");

    let mut second = connect(ws, "/").await.unwrap();
    register(&mut second, "second", "Chrome B").await;
    let mut duplicate = connect(ws, "/").await.unwrap();
    send_hello(&mut duplicate, "first", "Duplicate", 2).await;
    let Message::Close(Some(close)) = receive(&mut duplicate).await else {
        panic!("expected a policy close")
    };
    assert_eq!(close.code, CloseCode::Policy);
    assert_eq!(close.reason, "Browser ID already connected");

    let peer = async {
        let request = receive_json(&mut first).await;
        assert_eq!(request["tool"], "get_page_info");
        send(
            &mut second,
            json!({"id":request["id"], "result":"wrong socket"}),
        )
        .await;
        // A follow-up policy close proves the second browser's messages were read.
        send(&mut second, json!({"id":"invalid"})).await;
        assert!(matches!(receive(&mut second).await, Message::Close(_)));
        send(
            &mut first,
            json!({"id":request["id"], "result":"right socket"}),
        )
        .await;
    };
    let (response, ()) = tokio::join!(
        relay.send(Some("first"), "get_page_info", json!({"tabId":42})),
        peer
    );
    assert_eq!(response.unwrap(), "right socket");

    let disconnect = async {
        receive_json(&mut first).await;
        first.close(None).await.unwrap();
    };
    let (pending, ()) = tokio::join!(
        relay.send(Some("first"), "get_page_info", json!({})),
        disconnect
    );
    assert!(matches!(pending, Err(RelayError::Disconnected)));
    assert!(relay
        .list_browsers()
        .iter()
        .any(|item| item.browser_id == "first" && item.registered && !item.connected));
    assert!(matches!(
        relay.send(Some("first"), "get_page_info", json!({})).await,
        Err(RelayError::BrowserUnavailable(_))
    ));

    let mut reconnect = connect(ws, "/").await.unwrap();
    register(&mut reconnect, "first", "Chrome A again").await;
    let (response, ()) = tokio::join!(
        relay.send(Some("first"), "get_page_info", json!({})),
        async {
            let request = receive_json(&mut reconnect).await;
            send(
                &mut reconnect,
                json!({"id":request["id"], "error":{"message":"Tab closed", "code":"TAB_CLOSED"}}),
            )
            .await;
        }
    );
    assert!(
        matches!(response, Err(RelayError::Browser { message, code: Some(code) }) if message == "Tab closed" && code == "TAB_CLOSED")
    );
    assert_eq!(
        relay
            .list_browsers()
            .iter()
            .filter(|browser| browser.browser_id == "first")
            .count(),
        1
    );
    manager.stop().await.unwrap();
}

#[tokio::test]
async fn websocket_only_uses_the_first_legacy_connection_as_default() {
    let (manager, ws, _) = start(free_config()).await;
    let relay = manager.relay().await.unwrap();
    let mut legacy = connect(ws, "/").await.unwrap();
    wait_until(|| relay.list_browsers().len() == 1).await;
    let legacy_id = relay.list_browsers()[0].browser_id.clone();
    assert!(legacy_id.starts_with("legacy-"));
    let (result, ()) = tokio::join!(relay.send(None, "get_page_info", json!({})), async {
        let request = receive_json(&mut legacy).await;
        send(&mut legacy, json!({"id":request["id"], "result":null})).await;
    });
    assert_eq!(result.unwrap(), Value::Null);

    let mut next = connect(ws, "/").await.unwrap();
    wait_until(|| relay.list_browsers().len() == 2).await;
    assert!(matches!(
        relay.send(None, "get_page_info", json!({})).await,
        Err(RelayError::AmbiguousDefault)
    ));
    legacy.close(None).await.unwrap();
    wait_until(|| {
        relay
            .list_browsers()
            .iter()
            .any(|item| item.browser_id == legacy_id && !item.connected)
    })
    .await;
    assert!(matches!(
        relay.send(None, "get_page_info", json!({})).await,
        Err(RelayError::NoDefault)
    ));
    next.close(None).await.unwrap();
    wait_until(|| relay.list_browsers().len() == 1).await;
    manager.stop().await.unwrap();
}

#[tokio::test]
async fn rejects_invalid_browser_registrations() {
    let (manager, ws, _) = start(free_config()).await;
    for (id, name, version) in [
        ("browser".into(), "Chrome", 1),
        ("".into(), "Chrome", 2),
        ("x".repeat(201), "Chrome", 2),
        ("browser".into(), " ", 2),
    ] {
        let mut browser = connect(ws, "/").await.unwrap();
        send_hello(&mut browser, &id, name, version).await;
        assert!(
            matches!(receive(&mut browser).await, Message::Close(Some(frame)) if frame.code == CloseCode::Policy)
        );
    }
    manager.stop().await.unwrap();
}

#[tokio::test]
async fn mcp_initializes_lists_all_tools_and_follows_json_rpc() {
    let (manager, _, http) = start(free_config()).await;
    for (requested, expected) in [("2025-03-26", "2025-03-26"), ("unknown", "2025-11-25")] {
        let initialize = post(http, "", None, rpc("initialize", json!({
            "protocolVersion":requested, "capabilities":{}, "clientInfo":{"name":"test","version":"1"}
        }))).await;
        assert_eq!(initialize.status(), 200);
        assert_eq!(initialize.headers()["content-type"], "application/json");
        assert_eq!(
            initialize.json::<Value>().await.unwrap(),
            json!({
                "jsonrpc":"2.0", "id":"request", "result":{
                    "protocolVersion":expected, "capabilities":{"tools":{"listChanged":true}},
                    "serverInfo":{"name":"AgentBridgeLens", "version":env!("CARGO_PKG_VERSION")}
                }
            })
        );
    }
    assert_eq!(
        post(
            http,
            "",
            None,
            json!({"jsonrpc":"2.0", "method":"notifications/initialized"})
        )
        .await
        .status(),
        202
    );
    let ping = post(http, "", None, rpc("ping", json!({})))
        .await
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(ping, json!({"jsonrpc":"2.0", "id":"request", "result":{}}));
    let unknown = post(http, "", None, rpc("unknown", json!({})))
        .await
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(unknown["error"]["code"], -32601);
    let result = post(http, "", None, rpc("tools/list", json!({})))
        .await
        .json::<Value>()
        .await
        .unwrap();
    let tools = result["result"]["tools"].as_array().unwrap();
    let actual: BTreeSet<_> = tools
        .iter()
        .map(|tool| tool["name"].as_str().unwrap())
        .collect();
    let expected = BTreeSet::from([
        "list_browsers",
        "list_tabs",
        "set_target_tab",
        "get_target_tab",
        "clear_target_tab",
        "get_page_info",
        "capture_screenshot",
        "execute_js",
        "get_dom_snapshot",
        "inspect_element",
        "get_accessibility_tree",
        "get_performance_metrics",
        "trace_element_to_source",
        "trace_style_to_source",
        "trace_error_to_source",
        "get_console_logs",
        "get_errors",
        "get_network_requests",
        "start_cdp_network",
        "stop_cdp_network",
        "get_cdp_network",
        "highlight_element",
        "clear_highlights",
        "mark_elements",
        "visualize_layout",
        "show_responsive_frame",
        "clear_overlays",
        "start_recording",
        "stop_recording",
        "replay_actions",
        "show_hud",
        "hide_hud",
        "update_hud",
        "request_user_confirmation",
    ]);
    assert_eq!(tools.len(), 34);
    assert_eq!(actual, expected);
    for tool in tools {
        assert_eq!(tool["inputSchema"]["type"], "object");
        assert_eq!(
            tool["inputSchema"]["properties"].get("browserId").is_some(),
            tool["name"] != "list_browsers"
        );
    }
    manager.stop().await.unwrap();
}

#[tokio::test]
async fn mcp_relays_page_and_screenshot_calls_to_bound_browser() {
    let (manager, ws, http) = start(free_config()).await;
    let state = manager.state();
    let mut events = state.subscribe();
    let mut browser = connect(ws, "/").await.unwrap();
    register(&mut browser, "a", "Chrome A").await;
    assert!(matches!(
        events.recv().await.unwrap(),
        BridgeEvent::BrowserListChanged(_)
    ));
    assert!(
        matches!(events.recv().await.unwrap(), BridgeEvent::BrowserListChanged(entries)
        if entries.len() == 1 && entries[0].registered)
    );

    let list = post(http, "", None, tool("list_browsers", json!({})))
        .await
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(text_result(&list)).unwrap(),
        json!([
            {"browserId":"a", "name":"Chrome A", "registered":true, "connected":true}
        ])
    );
    let no_route = post(http, "", None, tool("get_page_info", json!({})))
        .await
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(no_route["result"]["isError"], true);
    assert!(text_result(&no_route).contains("browserId required"));

    let invalid = post(
        http,
        "?browserId=a",
        None,
        tool("get_page_info", json!({"tabId":"wrong"})),
    )
    .await
    .json::<Value>()
    .await
    .unwrap();
    assert_eq!(invalid["result"]["isError"], true);
    assert!(text_result(&invalid).contains("Input validation error"));

    let (page, ()) = tokio::join!(
        post(
            http,
            "?browserId=a",
            None,
            tool("get_page_info", json!({"tabId":7,"unknown":true}))
        ),
        async {
            let request = receive_json(&mut browser).await;
            assert_eq!(request["tool"], "get_page_info");
            assert_eq!(request["params"], json!({"tabId":7}));
            send(
                &mut browser,
                json!({"id":request["id"],"result":{"title":"Test page"}}),
            )
            .await;
        }
    );
    let page = page.json::<Value>().await.unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(text_result(&page)).unwrap()["title"],
        "Test page"
    );

    let (screenshot, ()) = tokio::join!(
        post(
            http,
            "",
            None,
            tool("capture_screenshot", json!({"browserId":"a"}))
        ),
        async {
            let request = receive_json(&mut browser).await;
            assert_eq!(request["tool"], "capture_screenshot");
            assert_eq!(request["params"], json!({}));
            send(
                &mut browser,
                json!({"id":request["id"],"result":{"dataUrl":"data:image/png;base64,AQID"}}),
            )
            .await;
        }
    );
    let screenshot = screenshot.json::<Value>().await.unwrap();
    assert_eq!(
        screenshot["result"]["content"],
        json!([{"type":"image","data":"AQID","mimeType":"image/png"}])
    );
    let entries = state.activity();
    assert_eq!(entries.len(), 5);
    assert!(!entries[1].success && entries[1].error_summary.is_some());
    assert_eq!(entries[4].browser_id.as_deref(), Some("a"));
    assert!(entries[4].success);
    manager.stop().await.unwrap();
}

#[tokio::test]
async fn mcp_http_enforces_cors_auth_methods_and_browser_binding() {
    let config = BridgeConfig {
        token: Some("bridge-test".into()),
        allowed_origins: vec!["https://app.example".into()],
        bound_browser_id: Some("configured".into()),
        ..free_config()
    };
    let (manager, _, http) = start(config).await;
    let url = format!("http://{http}/mcp");
    let client = Client::new();
    for origin in ["https://other.example", "https://app.example.evil"] {
        let blocked = client
            .request(reqwest::Method::OPTIONS, &url)
            .header("Origin", origin)
            .send()
            .await
            .unwrap();
        assert_eq!(blocked.status(), 403);
        assert!(!blocked
            .headers()
            .contains_key("access-control-allow-origin"));
    }
    let allowed = client
        .request(reqwest::Method::OPTIONS, &url)
        .header("Origin", "https://app.example")
        .send()
        .await
        .unwrap();
    assert_eq!(allowed.status(), 204);
    assert_eq!(
        allowed.headers()["access-control-allow-origin"],
        "https://app.example"
    );

    let unknown = client
        .get(format!("http://{http}/other"))
        .send()
        .await
        .unwrap();
    assert_eq!(unknown.status(), 404);
    let denied = post(http, "", Some("wrong"), rpc("ping", json!({}))).await;
    assert_eq!(denied.status(), 401);
    assert_eq!(
        denied.headers()["www-authenticate"],
        "Bearer realm=\"AgentBridgeLens\""
    );
    let wrong_method = client
        .get(&url)
        .bearer_auth("bridge-test")
        .send()
        .await
        .unwrap();
    assert_eq!(wrong_method.status(), 405);
    assert_eq!(wrong_method.headers()["allow"], "POST, OPTIONS");

    for invalid in [
        "?browserId=".into(),
        "?browserId=configured&browserId=configured".into(),
        "?browserId=another".into(),
        format!("?browserId={}", "x".repeat(201)),
    ] {
        assert_eq!(
            post(http, &invalid, Some("bridge-test"), rpc("ping", json!({})))
                .await
                .status(),
            400
        );
    }
    let compatible = post(
        http,
        "?browserId=configured",
        Some("bridge-test"),
        rpc("ping", json!({})),
    )
    .await;
    assert_eq!(compatible.status(), 200);
    let conflict = post(
        http,
        "",
        Some("bridge-test"),
        tool("get_page_info", json!({"browserId":"other"})),
    )
    .await
    .json::<Value>()
    .await
    .unwrap();
    assert_eq!(conflict["result"]["isError"], true);
    assert!(text_result(&conflict).contains("conflicts"));
    manager.stop().await.unwrap();
}

#[tokio::test]
async fn source_trace_resolves_inline_and_external_maps_without_a_browser() {
    const MAP: &str =
        r#"{"version":3,"sources":["src/main.ts"],"names":["fnName"],"mappings":"AAEGA"}"#;
    let hits = Arc::new(AtomicUsize::new(0));
    let inline = {
        let hits = hits.clone();
        get(move || {
            hits.fetch_add(1, Ordering::Relaxed);
            async {
                format!(
                    "throw new Error();\n//# sourceMappingURL=data:application/json;base64,{}",
                    STANDARD.encode(MAP)
                )
            }
        })
    };
    let bundle = Router::new()
        .route("/inline.js", inline)
        .route(
            "/encoded.js",
            get(|| async {
                format!(
                    "//@ sourceMappingURL=data:application/json,{}",
                    percent_encoding::utf8_percent_encode(MAP, percent_encoding::NON_ALPHANUMERIC)
                )
            }),
        )
        .route(
            "/js/external.js",
            get(|| async { "//# sourceMappingURL=../maps/external.map" }),
        )
        .route("/maps/external.map", get(|| async { MAP }));
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let assets = listener.local_addr().unwrap();
    let mock = tokio::spawn(async move { axum::serve(listener, bundle).await.unwrap() });
    let (bridge, _, http) = start(free_config()).await;
    let stack = format!("Error\n at inline (http://{assets}/inline.js:1:1)\n at inline (http://{assets}/inline.js:2:1)\n at external (http://{assets}/js/external.js:1:1)\n at encoded (http://{assets}/encoded.js:1:1)\nhttp://{assets}/missing.js:1:1");
    let body = post(
        http,
        "?browserId=offline",
        None,
        tool("trace_error_to_source", json!({"stack":stack})),
    )
    .await
    .json::<Value>()
    .await
    .unwrap();
    let traced: Value = serde_json::from_str(text_result(&body)).unwrap();
    let frames = traced["frames"].as_array().unwrap();
    assert_eq!(frames.len(), 5);
    for index in [0, 2, 3] {
        assert_eq!(frames[index]["source"], "src/main.ts");
        assert_eq!(frames[index]["line"], 3);
        assert_eq!(frames[index]["column"], 3);
        assert_eq!(frames[index]["name"], "fnName");
    }
    assert!(frames[1]["source"].is_null());
    assert_eq!(frames[4]["url"], format!("http://{assets}/missing.js"));
    assert!(frames[4]["note"].is_string());
    assert_eq!(hits.load(Ordering::Relaxed), 1);
    let conflict = post(
        http,
        "?browserId=offline",
        None,
        tool(
            "trace_error_to_source",
            json!({"stack": stack, "browserId":"other"}),
        ),
    )
    .await
    .json::<Value>()
    .await
    .unwrap();
    assert_eq!(conflict["result"]["isError"], true);
    let no_stack = SourceTracer::new()
        .unwrap()
        .trace("Error without frames")
        .await;
    assert!(no_stack["error"].is_string() && no_stack["hint"].is_string());
    bridge.stop().await.unwrap();
    mock.abort();
}

#[tokio::test]
async fn manager_stops_active_requests_and_reuses_both_ports() {
    let config = free_config();
    let manager = BridgeManager::new();
    let mut events = manager.state().subscribe();
    let status = manager.start(config.clone()).await.unwrap();
    let ServerStatus::Running { ws_addr, http_addr } = status else {
        unreachable!()
    };
    assert!(
        matches!(events.recv().await.unwrap(), BridgeEvent::ServerStatusChanged(status) if matches!(status, ServerStatus::Running { .. }))
    );
    let mut browser = connect(ws_addr, "/").await.unwrap();
    register(&mut browser, "started", "Chrome").await;
    let relay: WsRelay = manager.relay().await.unwrap();
    let http_call = tokio::spawn(post(
        http_addr,
        "?browserId=started",
        None,
        tool("get_page_info", json!({})),
    ));
    assert_eq!(receive_json(&mut browser).await["tool"], "get_page_info");
    timeout(DEADLINE, manager.stop()).await.unwrap().unwrap();
    assert_eq!(
        http_call.await.unwrap().status(),
        StatusCode::SERVICE_UNAVAILABLE
    );
    assert_eq!(manager.state().status(), ServerStatus::Stopped);
    assert!(relay
        .list_browsers()
        .iter()
        .all(|browser| !browser.connected));
    assert!(connect(ws_addr, "/").await.is_err());
    assert!(TcpStream::connect(http_addr).await.is_err());
    while !matches!(
        events.try_recv().unwrap(),
        BridgeEvent::ServerStatusChanged(ServerStatus::Stopped)
    ) {}
    assert_eq!(manager.start(config.clone()).await.unwrap(), status);
    assert_eq!(manager.restart(config).await.unwrap(), status);
    assert_eq!(
        post(http_addr, "", None, rpc("ping", json!({})))
            .await
            .status(),
        200
    );
    manager.stop().await.unwrap();
}

#[tokio::test]
async fn manager_releases_ws_port_if_http_bind_fails() {
    let busy = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let config = BridgeConfig {
        http_port: busy.local_addr().unwrap().port(),
        ..free_config()
    };
    let manager = BridgeManager::new();
    assert!(manager.start(config.clone()).await.is_err());
    assert_eq!(manager.state().status(), ServerStatus::Stopped);
    let rebound = TcpListener::bind((config.ws_host.as_str(), config.ws_port))
        .await
        .unwrap();
    drop(rebound);
    drop(busy);
    manager.start(config).await.unwrap();
    manager.stop().await.unwrap();
}

#[tokio::test]
async fn websocket_sends_application_heartbeat() {
    let (manager, ws, _) = start(free_config()).await;
    let mut browser = connect(ws, "/").await.unwrap();
    register(&mut browser, "heartbeat", "Chrome").await;
    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(20)).await;
    tokio::time::resume();
    assert_eq!(receive_json(&mut browser).await, json!({"t":"ping"}));
    manager.stop().await.unwrap();
}
