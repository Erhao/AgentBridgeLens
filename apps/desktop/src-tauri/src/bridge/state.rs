use std::{collections::VecDeque, net::SocketAddr, sync::Mutex};

use indexmap::IndexMap;

use chrono::{DateTime, Utc};
use serde::Serialize;
use tokio::sync::broadcast;

use super::BrowserInfo;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivityEntry {
    pub timestamp: DateTime<Utc>,
    pub tool: String,
    pub browser_id: Option<String>,
    pub duration_ms: u64,
    pub success: bool,
    pub error_summary: Option<String>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(
    tag = "status",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ServerStatus {
    #[default]
    Stopped,
    Running {
        ws_addr: SocketAddr,
        http_addr: SocketAddr,
    },
}

#[derive(Clone, Debug, Serialize)]
#[serde(tag = "type", content = "data", rename_all = "camelCase")]
pub enum BridgeEvent {
    BrowserListChanged(Vec<BrowserInfo>),
    ActivityLogged(ActivityEntry),
    ActivitiesCleared,
    ServerStatusChanged(ServerStatus),
}

const ACTIVITY_CAPACITY: usize = 200;

pub struct BridgeState {
    browsers: Mutex<IndexMap<String, BrowserInfo>>,
    activity: Mutex<VecDeque<ActivityEntry>>,
    status: Mutex<ServerStatus>,
    events: broadcast::Sender<BridgeEvent>,
}

impl Default for BridgeState {
    fn default() -> Self {
        Self {
            browsers: Mutex::default(),
            activity: Mutex::new(VecDeque::with_capacity(ACTIVITY_CAPACITY)),
            status: Mutex::new(ServerStatus::Stopped),
            events: broadcast::channel(ACTIVITY_CAPACITY).0,
        }
    }
}

impl BridgeState {
    pub fn subscribe(&self) -> broadcast::Receiver<BridgeEvent> {
        self.events.subscribe()
    }

    pub fn activity(&self) -> Vec<ActivityEntry> {
        self.activity.lock().unwrap().iter().cloned().collect()
    }

    pub fn browsers(&self) -> Vec<BrowserInfo> {
        self.browsers.lock().unwrap().values().cloned().collect()
    }

    pub fn clear_activities(&self) {
        let mut activity = self.activity.lock().unwrap();
        activity.clear();
        self.emit(BridgeEvent::ActivitiesCleared);
    }

    pub(crate) fn set_browsers(&self, current: Vec<BrowserInfo>) {
        let mut browsers = self.browsers.lock().unwrap();
        // Keep registered browsers visible across listener restarts without affecting routing.
        browsers.retain(|_, browser| {
            browser.connected = false;
            browser.registered
        });
        browsers.extend(
            current
                .into_iter()
                .map(|browser| (browser.browser_id.clone(), browser)),
        );
        self.emit(BridgeEvent::BrowserListChanged(
            browsers.values().cloned().collect(),
        ));
    }

    pub fn status(&self) -> ServerStatus {
        *self.status.lock().unwrap()
    }

    pub(crate) fn set_status(&self, status: ServerStatus) {
        *self.status.lock().unwrap() = status;
        self.emit(BridgeEvent::ServerStatusChanged(status));
    }

    pub(crate) fn record(&self, entry: ActivityEntry) {
        let mut activity = self.activity.lock().unwrap();
        if activity.len() == ACTIVITY_CAPACITY {
            activity.pop_front();
        }
        activity.push_back(entry.clone());
        self.emit(BridgeEvent::ActivityLogged(entry));
    }

    pub(crate) fn emit(&self, event: BridgeEvent) {
        let _ = self.events.send(event);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn activity_buffer_keeps_the_latest_200_entries_and_broadcasts_changes() {
        let state = BridgeState::default();
        let mut events = state.subscribe();
        for index in 0..201 {
            state.record(ActivityEntry {
                timestamp: Utc::now(),
                tool: format!("tool-{index}"),
                browser_id: None,
                duration_ms: 0,
                success: true,
                error_summary: None,
            });
            assert!(
                matches!(events.try_recv().unwrap(), BridgeEvent::ActivityLogged(entry)
                if entry.tool == format!("tool-{index}"))
            );
        }
        let activity = state.activity();
        assert_eq!(activity.len(), 200);
        assert_eq!(activity[0].tool, "tool-1");
        assert_eq!(activity[199].tool, "tool-200");
        state.clear_activities();
        assert!(state.activity().is_empty());
        assert!(matches!(
            events.try_recv().unwrap(),
            BridgeEvent::ActivitiesCleared
        ));
    }
}
