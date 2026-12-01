use std::{collections::HashMap, sync::LazyLock, time::Duration};

use base64::{
    engine::general_purpose::{STANDARD, STANDARD_NO_PAD},
    Engine,
};
use regex::Regex;
use reqwest::{Client, Url};
use serde_json::{json, Value};
use sourcemap::{DecodedMap, SourceMap};

static STACK_FRAME: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(https?://[^\s)]+?):([0-9]+):([0-9]+)").unwrap());
static MAP_DIRECTIVE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?m)//[#@][ \t]*sourceMappingURL=(.+?)[ \t\r]*$").unwrap());
static SOURCE_ORIGIN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:[a-zA-Z][a-zA-Z0-9+.-]*:)?//[^/]*").unwrap());
const MAX_DOWNLOAD_SIZE: usize = 24 * 1024 * 1024;

#[derive(Clone)]
pub struct SourceTracer(Client);

impl SourceTracer {
    pub fn new() -> Result<Self, reqwest::Error> {
        let client = Client::builder().timeout(Duration::from_secs(15)).build()?;
        Ok(Self(client))
    }

    pub async fn trace(&self, stack: &str) -> Value {
        let mut cache = HashMap::new();
        let mut frames = Vec::new();
        for raw in stack.lines() {
            let Some(captures) = STACK_FRAME.captures(raw) else {
                continue;
            };
            let (_, [url, line, column]) = captures.extract();
            let (Ok(line), Ok(column)) = (line.parse::<u32>(), column.parse::<u32>()) else {
                continue;
            };
            let raw = raw.trim();

            if !cache.contains_key(url) {
                cache.insert(url, self.load_map(url).await);
            }
            let frame = match &cache[url] {
                Some(map) => {
                    // The TypeScript implementation passes the stack column through
                    // unchanged. Source map lines are zero-indexed in Rust.
                    let position = line
                        .checked_sub(1)
                        .and_then(|generated_line| {
                            map.lookup_token(generated_line, column)
                                .filter(|token| token.get_dst_line() == generated_line)
                        })
                        .and_then(|token| {
                            Some((
                                token.get_source()?,
                                u64::from(token.get_src_line()) + 1,
                                token.get_src_col(),
                                token.get_name(),
                            ))
                        });
                    match position {
                        Some((source, line, column, name)) => {
                            json!({ "raw": raw, "source": source, "line": line, "column": column, "name": name })
                        }
                        None => {
                            json!({ "raw": raw, "source": null, "line": null, "column": null, "name": null })
                        }
                    }
                }
                None => json!({
                    "raw": raw,
                    "note": "无 source map（生产构建未发布 .map，或文件不可访问）",
                    "url": url,
                    "line": line,
                    "column": column
                }),
            };
            frames.push(frame);
        }
        if frames.is_empty() {
            return json!({
                "error": "未从堆栈中解析出 url:line:column 形式的帧",
                "hint": "请传入包含完整 URL 的堆栈（如 Chrome 控制台里 Error.stack 的内容）"
            });
        }
        json!({ "frames": frames })
    }

    async fn load_map(&self, js_url: &str) -> Option<SourceMap> {
        let url = Url::parse(js_url).ok()?;
        let javascript = self.download(url.clone()).await?;
        let javascript = String::from_utf8_lossy(&javascript);
        let reference = MAP_DIRECTIVE.captures(&javascript)?.get(1)?.as_str().trim();

        let source_map = if let Some(data) = reference.strip_prefix("data:") {
            let (metadata, payload) = data.split_once(',')?;
            if metadata.contains("base64") {
                STANDARD
                    .decode(payload)
                    .or_else(|_| STANDARD_NO_PAD.decode(payload))
                    .ok()?
            } else {
                percent_encoding::percent_decode_str(payload).collect()
            }
        } else {
            self.download(url.join(reference).ok()?).await?
        };
        let mut map = match sourcemap::decode_slice(&source_map).ok()? {
            DecodedMap::Regular(map) => map,
            DecodedMap::Index(map) => map.flatten().ok()?,
            DecodedMap::Hermes(_) => return None,
        };
        let root = map
            .get_source_root()
            .filter(|root| !root.is_empty())
            .map_or_else(String::new, |root| format!("{root}/"));
        map.set_source_root(None::<String>);
        for index in 0..map.get_source_count() {
            let source = map.get_source(index).unwrap_or_default();
            let source = normalize_source(&format!("{root}{source}"));
            map.set_source(index, &source);
        }
        Some(map)
    }

    async fn download(&self, url: Url) -> Option<Vec<u8>> {
        if !matches!(url.scheme(), "http" | "https") {
            return None;
        }
        let mut response = self.0.get(url).send().await.ok()?.error_for_status().ok()?;
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.ok()? {
            if bytes.len() + chunk.len() > MAX_DOWNLOAD_SIZE {
                return None;
            }
            bytes.extend_from_slice(&chunk);
        }
        Some(bytes)
    }
}

// The TypeScript tracer resolves sourceRoot without a map URL. Preserve relative
// paths and virtual schemes such as webpack:/// rather than joining to the bundle.
fn normalize_source(source: &str) -> String {
    let (path, suffix) = source.split_at(source.find(['?', '#']).unwrap_or(source.len()));
    let (origin, path) = path.split_at(SOURCE_ORIGIN.find(path).map_or(0, |origin| origin.end()));
    let absolute = !origin.is_empty() || path.starts_with('/');
    let mut segments = Vec::new();
    let mut trailing_slash = false;
    for segment in path.split('/') {
        trailing_slash = segment.is_empty();
        match segment {
            "" | "." => {}
            ".." if segments.last().is_some_and(|last| *last != "..") => {
                segments.pop();
                trailing_slash = true;
            }
            ".." if absolute => {}
            segment => segments.push(segment),
        }
    }
    let mut normalized = String::from(origin);
    if absolute {
        normalized.push('/');
    } else {
        match segments.first() {
            None if !path.is_empty() && suffix.is_empty() => normalized.push('.'),
            Some(first) if path.starts_with('.') && !first.starts_with('.') => {
                normalized.push_str("./");
            }
            _ => {}
        }
    }
    normalized.push_str(&segments.join("/"));
    if trailing_slash && segments.last().is_some_and(|last| *last != "..") {
        normalized.push('/');
    }
    normalized.push_str(suffix);
    normalized
}

#[cfg(test)]
mod tests {
    use super::normalize_source;

    #[test]
    fn preserves_relative_paths_and_normalizes_virtual_source_roots() {
        for (source, expected) in [
            ("webpack:////./src/App.vue", "webpack:///src/App.vue"),
            ("./src/App.vue", "./src/App.vue"),
            ("../src/App.vue", "../src/App.vue"),
            ("src/../main.ts", "main.ts"),
            (".hidden", ".hidden"),
            ("src/..?raw", "?raw"),
            ("/src//main.ts?raw", "/src/main.ts?raw"),
            ("//cdn.example/src/../main.ts", "//cdn.example/main.ts"),
        ] {
            assert_eq!(normalize_source(source), expected);
        }
    }
}
