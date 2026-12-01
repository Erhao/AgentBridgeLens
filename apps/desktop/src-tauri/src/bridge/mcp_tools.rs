use std::{sync::LazyLock, time::Instant};

use chrono::Utc;
use serde_json::{json, Map, Value};

use super::{utf16_length, ActivityEntry, BridgeState, SourceTracer, WsRelay};

/// Snapshot exported from the TypeScript Bridge's MCP tools/list response.
pub(super) static TOOLS: LazyLock<Vec<Value>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("browser_tools.json")).expect("valid browser tool catalog")
});

pub(super) async fn call(
    name: &str,
    arguments: &Map<String, Value>,
    bound_browser: Option<&str>,
    relay: &WsRelay,
    tracer: &SourceTracer,
    state: &BridgeState,
) -> Value {
    let start = Instant::now();
    let mut browser_id = bound_browser.map(str::to_owned);
    let result = execute(
        name,
        arguments,
        bound_browser,
        relay,
        tracer,
        &mut browser_id,
    )
    .await;
    state.record(ActivityEntry {
        timestamp: Utc::now(),
        tool: name.into(),
        browser_id,
        duration_ms: start.elapsed().as_millis() as u64,
        success: result.is_ok(),
        error_summary: result
            .as_ref()
            .err()
            .map(|error| error.chars().take(200).collect()),
    });
    match result {
        Ok(content) => json!({ "content": [content] }),
        Err(message) => {
            json!({ "content": [{ "type": "text", "text": message }], "isError": true })
        }
    }
}

async fn execute(
    name: &str,
    arguments: &Map<String, Value>,
    bound_browser: Option<&str>,
    relay: &WsRelay,
    tracer: &SourceTracer,
    browser_id: &mut Option<String>,
) -> Result<Value, String> {
    let tool = TOOLS
        .iter()
        .find(|tool| tool["name"] == name)
        .ok_or_else(|| format!("Tool {name} not found"))?;
    if name == "list_browsers" {
        *browser_id = None;
        return Ok(text_content(json!(relay.list_browsers())));
    }

    let mut arguments = parse_arguments(name, &tool["inputSchema"], arguments)?;
    let requested = arguments.remove("browserId");
    let requested = requested.as_ref().and_then(Value::as_str);
    if let (Some(bound), Some(id)) = (bound_browser, requested) {
        if bound != id {
            return Err("browserId conflicts with this MCP endpoint's browser binding.".into());
        }
    }
    let selected = bound_browser.or(requested);
    *browser_id = selected.map(str::to_owned);
    if name == "trace_error_to_source" {
        let stack = arguments["stack"]
            .as_str()
            .expect("validated stack argument");
        return Ok(text_content(tracer.trace(stack).await));
    }

    let target = relay.target(selected).map_err(|error| error.to_string())?;
    *browser_id = Some(target.browser_id.clone());
    let result = relay
        .send_to(target, name, Value::Object(arguments))
        .await
        .map_err(|error| error.to_string())?;
    if name == "capture_screenshot" {
        let url = result["dataUrl"]
            .as_str()
            .ok_or_else(|| "Browser returned no screenshot dataUrl".to_owned())?;
        let data = url.strip_prefix("data:image/png;base64,").unwrap_or(url);
        return Ok(json!({ "type": "image", "data": data, "mimeType": "image/png" }));
    }
    Ok(text_content(result))
}

fn text_content(result: Value) -> Value {
    json!({ "type": "text", "text": serde_json::to_string_pretty(&result).unwrap() })
}

fn parse_arguments(
    name: &str,
    schema: &Value,
    arguments: &Map<String, Value>,
) -> Result<Map<String, Value>, String> {
    let mut parsed = Map::new();
    let properties = schema["properties"]
        .as_object()
        .expect("tool schema properties");
    // Zod strips unrecognized keys, so only defined arguments go on the wire.
    for (key, property) in properties {
        let Some(mut value) = arguments.get(key).cloned() else {
            if schema["required"]
                .as_array()
                .is_some_and(|required| required.iter().any(|field| field == key))
            {
                return Err(format!(
                    "Input validation error: Missing '{key}' for tool {name}"
                ));
            }
            continue;
        };
        if name == "execute_js" && key == "activity" {
            if let Some(activity) = value.as_str() {
                value = Value::String(activity.trim().to_owned());
            }
        }
        if !valid_argument(&value, property) {
            return Err(format!(
                "Input validation error: Invalid '{key}' for tool {name}"
            ));
        }
        parsed.insert(key.clone(), value);
    }
    Ok(parsed)
}

fn valid_argument(value: &Value, schema: &Value) -> bool {
    match schema["type"].as_str() {
        Some("string") => value.as_str().is_some_and(|text| {
            let len = utf16_length(text) as u64;
            schema["minLength"].as_u64().is_none_or(|min| len >= min)
                && schema["maxLength"].as_u64().is_none_or(|max| len <= max)
                && schema["enum"]
                    .as_array()
                    .is_none_or(|choices| choices.contains(value))
        }),
        Some("number") => value.is_number(),
        Some("boolean") => value.is_boolean(),
        Some("array") => value.as_array().is_some_and(|values| {
            values
                .iter()
                .all(|item| valid_argument(item, &schema["items"]))
        }),
        Some("object") => value.is_object(),
        _ => false,
    }
}
