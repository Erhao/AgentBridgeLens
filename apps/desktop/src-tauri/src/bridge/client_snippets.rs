use serde::Serialize;
use serde_json::{json, Value};
use url::Url;

use super::BridgeConfig;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientSnippets {
    pub antigravity: Value,
    pub codex: String,
    pub cursor: Value,
    pub claude_code: Value,
    pub windsurf: Value,
    pub generic_http: Value,
}

pub fn client_snippets(
    config: &BridgeConfig,
    browser_id: Option<&str>,
) -> Result<ClientSnippets, url::ParseError> {
    let host = match config.http_host.as_str() {
        "0.0.0.0" => "127.0.0.1".into(),
        "::" => "[::1]".into(),
        host if host.contains(':') => format!("[{host}]"),
        host => host.into(),
    };
    let mut url = Url::parse(&format!("http://{host}:{}/mcp", config.http_port))?;
    if let Some(id) = browser_id {
        url.query_pairs_mut().append_pair("browserId", id);
    }

    let mut cursor = json!({ "url": url.as_str() });
    let mut windsurf = json!({ "serverUrl": url.as_str() });
    let mut codex = format!(
        "[mcp_servers.agentbridgelens]\nurl = {}",
        toml_string(url.as_str())
    );
    if let Some(token) = config.token() {
        let auth = format!("Bearer {token}");
        let headers = json!({ "Authorization": auth });
        cursor["headers"] = headers.clone();
        windsurf["headers"] = headers;
        codex.push_str(&format!(
            "\nhttp_headers = {{ Authorization = {} }}",
            toml_string(&auth)
        ));
    }
    let mut http = cursor.clone();
    http["type"] = json!("http");

    Ok(ClientSnippets {
        antigravity: wrap(cursor.clone()),
        codex,
        cursor: wrap(cursor),
        claude_code: wrap(http.clone()),
        windsurf: wrap(windsurf),
        generic_http: http,
    })
}

fn toml_string(value: &str) -> String {
    serde_json::to_string(value).expect("string serialization cannot fail")
}

fn wrap(server: Value) -> Value {
    json!({ "mcpServers": { "agentbridgelens": server } })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snippets_encode_browser_ids_and_use_each_clients_http_fields() {
        let config = BridgeConfig {
            http_host: "::1".into(),
            http_port: 18888,
            token: Some("shared-token".into()),
            ..BridgeConfig::default()
        };
        let snippets = client_snippets(&config, Some("Chrome +工作 &?#")).unwrap();
        let url = "http://[::1]:18888/mcp?browserId=Chrome+%2B%E5%B7%A5%E4%BD%9C+%26%3F%23";
        let headers = json!({ "Authorization": "Bearer shared-token" });
        let http = json!({ "url": url, "type": "http", "headers": headers });
        assert_eq!(
            snippets.antigravity,
            wrap(json!({ "url": url, "headers": headers }))
        );
        assert_eq!(
            snippets.codex,
            format!(
                "[mcp_servers.agentbridgelens]\nurl = \"{url}\"\nhttp_headers = {{ Authorization = \"Bearer shared-token\" }}"
            )
        );
        assert_eq!(
            snippets.cursor,
            wrap(json!({ "url": url, "headers": headers }))
        );
        assert_eq!(snippets.claude_code, wrap(http.clone()));
        assert_eq!(
            snippets.windsurf,
            wrap(json!({ "serverUrl": url, "headers": headers }))
        );
        assert_eq!(snippets.generic_http, http);
    }

    #[test]
    fn no_browser_or_token_omits_query_and_headers_and_wildcard_uses_loopback() {
        let config = BridgeConfig {
            http_host: "0.0.0.0".into(),
            token: Some(String::new()),
            ..BridgeConfig::default()
        };
        let snippets = client_snippets(&config, None).unwrap();
        assert_eq!(
            snippets.codex,
            "[mcp_servers.agentbridgelens]\nurl = \"http://127.0.0.1:19223/mcp\""
        );
        assert_eq!(
            snippets.generic_http,
            json!({ "url": "http://127.0.0.1:19223/mcp", "type": "http" })
        );
    }
}
