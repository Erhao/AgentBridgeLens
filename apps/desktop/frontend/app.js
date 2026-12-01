const $ = (id) => document.getElementById(id);
const tauri = window.__TAURI__;
const invoke = tauri?.core?.invoke;
const form = $("settings-form");
const targetBrowser = $("target-browser");
const locations = {
  cursor: ".cursor/mcp.json",
  claudeCode: ".mcp.json",
  windsurf: "~/.codeium/windsurf/mcp_config.json",
  genericHttp: "Streamable HTTP connection settings",
};

let snapshot;
let busy = false;
let refreshPending = false;
let refreshTimer;
let client = "cursor";
let snippetRequest = 0;
let toastTimer;

function notice(id, message) {
  const element = $(id);
  element.textContent = message || "";
  element.hidden = !message;
}

function toast(message) {
  notice("toast", message);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => notice("toast", ""), 2400);
}

function element(tag, value, className) {
  const node = document.createElement(tag);
  node.textContent = value;
  if (className) node.className = className;
  return node;
}

function tablist(list, select) {
  const tabs = [...list.querySelectorAll('[role="tab"]')];
  function activate(tab) {
    for (const item of tabs) {
      item.setAttribute("aria-selected", String(item === tab));
      item.tabIndex = item === tab ? 0 : -1;
    }
    select(tab);
  }
  for (const [index, tab] of tabs.entries()) {
    tab.addEventListener("click", () => activate(tab));
    tab.addEventListener("keydown", (event) => {
      const next = {
        ArrowLeft: (index - 1 + tabs.length) % tabs.length,
        ArrowRight: (index + 1) % tabs.length,
        Home: 0,
        End: tabs.length - 1,
      }[event.key];
      if (next === undefined) return;
      event.preventDefault();
      activate(tabs[next]);
      tabs[next].focus();
    });
  }
}

tablist(document.querySelector(".tabs"), (active) => {
  for (const panel of document.querySelectorAll("main > section")) {
    panel.hidden = panel.id !== active.getAttribute("aria-controls");
  }
  if (active.id === "tab-clients") updateSnippet();
});

tablist($("snippet-tabs"), (tab) => {
  client = tab.dataset.client;
  $("snippet-panel").setAttribute("aria-labelledby", tab.id);
  renderSnippet();
});

let snippets;
let snippetMessage = "";
function renderSnippet() {
  $("client-location").textContent = locations[client];
  $("snippet").textContent = snippets ? JSON.stringify(snippets[client], null, 2) : snippetMessage;
  $("copy-snippet").disabled = !snippets;
}

async function updateSnippet() {
  const request = ++snippetRequest;
  const browserId = targetBrowser.value || null;
  const boundId = snapshot?.config.bound_browser_id;
  const conflict = boundId && browserId && boundId !== browserId;
  notice("binding-note", boundId && (conflict
    ? `This target conflicts with the default binding (${boundId}). Update the binding in Settings to use this browser.`
    : `The Bridge is bound to ${boundId}. Requests without a browser ID use this binding.`));
  snippets = undefined;
  snippetMessage = invoke ? "Loading configuration…" : "Open AgentBridgeLens Desktop to generate a configuration.";
  renderSnippet();
  if (!invoke) return;
  try {
    const result = await invoke("get_client_snippets", { browserId });
    if (request !== snippetRequest) return;
    snippets = result;
  } catch (error) {
    if (request !== snippetRequest) return;
    snippetMessage = String(error);
  }
  renderSnippet();
}

function endpoint(scheme, host, port, path = "") {
  if (host === "0.0.0.0") host = "127.0.0.1";
  if (host === "::") host = "::1";
  const address = host.includes(":") ? `[${host}]` : host;
  return `${scheme}://${address}:${port}${path}`;
}

function renderEndpoints(config) {
  $("ws-url").textContent = endpoint("ws", config.ws_host, config.ws_port);
  $("http-url").textContent = endpoint("http", config.http_host, config.http_port, "/mcp");
  $("copy-ws").disabled = false;
  $("copy-http").disabled = false;
}

function renderBrowsers(browsers) {
  const online = browsers.filter((browser) => browser.connected).length;
  $("browser-count").textContent = `${online} online · ${browsers.length - online} offline`;
  $("browser-empty").hidden = browsers.length > 0;
  const previousTarget = targetBrowser.value;
  targetBrowser.replaceChildren(new Option("All browsers", ""));
  $("browser-list").replaceChildren(...browsers.map((browser) => {
    const status = browser.connected ? "Online" : "Offline";
    targetBrowser.add(new Option(`${browser.name} · ${status}`, browser.browserId));
    const row = element("li", "", "browser-row");
    const identity = element("div", "", "browser-identity");
    identity.append(element("strong", browser.name), element("code", browser.browserId));

    const button = element("button", "Copy MCP URL");
    button.type = "button";
    button.setAttribute("aria-label", `Copy MCP URL for ${browser.name}`);
    button.addEventListener("click", () => {
      const query = new URLSearchParams({ browserId: browser.browserId });
      copy(`${$("http-url").textContent}?${query}`, "MCP URL copied");
    });
    row.append(
      identity,
      element("span", status, browser.connected ? "status online" : "status"),
      element("span", browser.registered ? "Registered" : "Legacy", "muted"),
      button,
    );
    return row;
  }));
  targetBrowser.value = browsers.some(({ browserId }) => browserId === previousTarget) ? previousTarget : "";
}

const timeFormat = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });

function renderActivity() {
  const query = $("activity-search").value.trim().toLowerCase();
  const result = $("activity-result").value;
  const activities = snapshot?.activities ?? [];
  const matches = activities
    .filter((entry) => !result || (entry.success ? "ok" : "error") === result)
    .filter((entry) => [entry.tool, entry.browserId, entry.errorSummary].some(
      (text) => text?.toLowerCase().includes(query),
    ))
    .reverse();

  $("activity-rows").replaceChildren(...matches.map((entry) => {
    const row = document.createElement("tr");
    const timestamp = new Date(entry.timestamp);
    const time = element("time", timeFormat.format(timestamp));
    time.dateTime = entry.timestamp;
    time.title = timestamp.toLocaleString();
    const timeCell = document.createElement("td");
    timeCell.append(time);
    const resultCell = document.createElement("td");
    resultCell.append(element("span", entry.success ? "OK" : "Error", entry.success ? "status online" : "status failed"));
    row.append(
      timeCell,
      element("td", entry.tool),
      element("td", entry.browserId ?? "—"),
      element("td", `${entry.durationMs} ms`, "number"),
      resultCell,
      element("td", entry.errorSummary ?? "—", "muted"),
    );
    return row;
  }));
  $("activity-table").hidden = matches.length === 0;
  notice("activity-empty", matches.length ? "" : activities.length ? "No tool calls match these filters." : "No tool calls yet.");
}

function fillForm(config) {
  for (const [key, value] of Object.entries(config)) {
    const input = form.elements.namedItem(key);
    if (!input) continue;
    if (input.type === "checkbox") input.checked = value;
    else input.value = Array.isArray(value) ? value.join(", ") : value ?? "";
  }
}

function updateControls() {
  const running = snapshot?.status.status === "running";
  for (const button of $("bridge-actions").querySelectorAll("button")) {
    const command = button.dataset.command;
    button.disabled = !snapshot || busy || (command === "start_bridge" && running)
      || (command === "stop_bridge" && !running);
  }
  $("settings-fields").disabled = !snapshot || busy;
  $("clear-activities").disabled = busy || !snapshot?.activities.length;
}

function render(next) {
  const previous = snapshot;
  const configChanged = JSON.stringify(next.config) !== JSON.stringify(previous?.config);
  const browsersChanged = JSON.stringify(next.browsers) !== JSON.stringify(previous?.browsers);
  snapshot = next;
  const running = next.status.status === "running";
  $("version").textContent = `v${next.version}`;
  $("bridge-state").textContent = running ? "Running" : "Stopped";
  $("bridge-state").classList.toggle("online", running);
  notice("bridge-error", next.error);
  if (!previous) fillForm(next.config);
  if (configChanged) renderEndpoints(next.config);
  if (browsersChanged) renderBrowsers(next.browsers);
  if (!$("clients").hidden && (configChanged || browsersChanged)) updateSnippet();
  if (JSON.stringify(next.activities) !== JSON.stringify(previous?.activities)) renderActivity();
  updateControls();
}

function scheduleRefresh() {
  // Read the ring buffer and connection list from their source after bursts of events.
  // A snapshot also recovers events emitted before the webview could subscribe.
  refreshPending = true;
  refreshTimer ??= setTimeout(refresh, 45);
}

async function refresh() {
  refreshPending = false;
  try {
    render(await invoke("get_snapshot"));
  } catch (error) {
    notice("bridge-error", `Could not read Bridge status: ${error}`);
  } finally {
    refreshTimer = undefined;
    if (refreshPending) scheduleRefresh();
  }
}

async function run(command, args, onSuccess, onError = toast) {
  if (!invoke || busy) return;
  busy = true;
  updateControls();
  try {
    onSuccess?.(await invoke(command, args));
  } catch (error) {
    onError(String(error));
  } finally {
    busy = false;
    updateControls();
    scheduleRefresh();
  }
}

async function copy(value, success) {
  if (!value) return;
  try {
    if (!navigator.clipboard) throw new Error("Clipboard API unavailable");
    await navigator.clipboard.writeText(value);
  } catch {
    const input = document.createElement("textarea");
    input.className = "clipboard-input";
    input.value = value;
    input.readOnly = true;
    const focused = document.activeElement;
    document.body.append(input);
    input.select();
    let copied = false;
    try {
      copied = document.execCommand("copy");
    } catch {
      copied = false;
    } finally {
      input.remove();
      focused?.focus();
    }
    if (!copied) {
      toast("Could not access the clipboard.");
      return;
    }
  }
  toast(success);
}

function formConfig() {
  const data = new FormData(form);
  const config = {
    ws_host: data.get("ws_host").trim(),
    ws_port: Number(data.get("ws_port")),
    http_host: data.get("http_host").trim(),
    http_port: Number(data.get("http_port")),
    token: data.get("token") || null,
    allowed_origins: data.get("allowed_origins").split(",").map((value) => value.trim()).filter(Boolean),
    bound_browser_id: data.get("bound_browser_id") || null,
    auto_start_bridge: data.has("auto_start_bridge"),
  };
  for (const host of [config.ws_host, config.http_host]) {
    if (!host || /[\s/?#@\[\]\\]/.test(host)) throw new Error("Enter a hostname or IP address without a scheme or brackets.");
    new URL(endpoint("http", host, 1));
  }
  if (!["127.0.0.1", "::1", "localhost"].includes(config.http_host) && !config.token?.trim()) {
    throw new Error("Set an auth token when HTTP listens outside loopback.");
  }
  for (const origin of config.allowed_origins) {
    if (origin === "null") continue;
    if (!/^[a-z][a-z0-9+.-]*:\/\/[^/?#\s@]+$/i.test(origin)) {
      throw new Error(`Enter each CORS origin as scheme://host[:port] (${origin}).`);
    }
  }
  return config;
}

function settingsMessage(message, error = false) {
  $("settings-message").textContent = message;
  $("settings-message").classList.toggle("error", error);
}

form.addEventListener("submit", (event) => {
  event.preventDefault();
  try {
    const config = formConfig();
    settingsMessage("Applying settings…");
    run("save_config", { config }, (next) => {
      fillForm(next.config);
      settingsMessage("Settings saved.");
    }, (error) => settingsMessage(error, true));
  } catch (error) {
    settingsMessage(error.message, true);
  }
});

$("toggle-token").addEventListener("click", () => {
  const token = $("token");
  const visible = token.type === "password";
  token.type = visible ? "text" : "password";
  $("toggle-token").textContent = visible ? "Hide" : "Show";
});

$("generate-token").addEventListener("click", () => {
  run("generate_token", {}, (value) => {
    $("token").value = value;
    settingsMessage("Token generated. Save to apply it.");
  }, (error) => settingsMessage(error, true));
});

for (const button of $("bridge-actions").querySelectorAll("button")) {
  button.addEventListener("click", () => run(button.dataset.command, {}, () => {
    toast({ start_bridge: "Bridge started", stop_bridge: "Bridge stopped", restart_bridge: "Bridge restarted" }[button.dataset.command]);
  }));
}

$("copy-ws").addEventListener("click", () => copy($("ws-url").textContent, "WebSocket address copied"));
$("copy-http").addEventListener("click", () => copy($("http-url").textContent, "MCP address copied"));
$("copy-snippet").addEventListener("click", () => copy($("snippet").textContent, "JSON copied"));
$("clear-activities").addEventListener("click", () => run("clear_activities", {}, () => toast("Activity cleared")));
$("activity-search").addEventListener("input", renderActivity);
$("activity-result").addEventListener("change", renderActivity);
targetBrowser.addEventListener("change", updateSnippet);

async function initialize() {
  if (!invoke) {
    $("preview").hidden = false;
    $("bridge-state").textContent = "Preview";
    renderEndpoints({ ws_host: "127.0.0.1", ws_port: 19222, http_host: "127.0.0.1", http_port: 19223 });
    renderBrowsers([]);
    return;
  }

  try {
    await Promise.all(["status", "browsers", "activity"].map((name) =>
      tauri.event.listen(`bridge://${name}`, scheduleRefresh)));
  } catch (error) {
    toast(`Could not subscribe to Bridge updates: ${error}`);
  }
  scheduleRefresh();
}

initialize();
