mod client_snippets;
mod config;
mod manager;
mod mcp_http;
mod mcp_tools;
mod source_tracer;
mod state;
pub mod updater;
mod ws_relay;

pub use client_snippets::{client_snippets, ClientSnippets};
pub use config::{BridgeConfig, ConfigError, UpdateChannel};
pub use manager::{BridgeManager, ManagerError};
pub use source_tracer::SourceTracer;
pub use state::{ActivityEntry, BridgeEvent, BridgeState, ServerStatus};
pub use ws_relay::{BrowserInfo, RelayError, WsRelay};

fn matches_token(expected: &str, actual: &[u8]) -> bool {
    use subtle::ConstantTimeEq;
    bool::from(expected.as_bytes().ct_eq(actual))
}

fn bearer_authorized(token: Option<&str>, headers: &axum::http::HeaderMap) -> bool {
    token.is_none_or(|token| {
        let expected = format!("Bearer {token}");
        let mut values = headers.get_all(axum::http::header::AUTHORIZATION).iter();
        let actual = values.next().map_or(&[][..], |value| value.as_bytes());
        matches_token(&expected, actual) && values.next().is_none()
    })
}

fn utf16_length(value: &str) -> usize {
    value.encode_utf16().count()
}
