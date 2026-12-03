use std::{
    fs::{self, File},
    io,
    path::{Path, PathBuf},
};

use directories::ProjectDirs;
use serde::{Deserialize, Serialize};
use thiserror::Error;

use super::utf16_length;

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum UpdateChannel {
    Dev,
    #[default]
    Stable,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(default)]
pub struct BridgeConfig {
    pub ws_host: String,
    pub ws_port: u16,
    pub http_host: String,
    pub http_port: u16,
    pub token: Option<String>,
    pub allowed_origins: Vec<String>,
    pub bound_browser_id: Option<String>,
    pub auto_start_bridge: bool,
    pub update_channel: UpdateChannel,
    pub auto_check_updates: bool,
}

impl Default for BridgeConfig {
    fn default() -> Self {
        Self {
            ws_host: "127.0.0.1".into(),
            ws_port: 19222,
            http_host: "127.0.0.1".into(),
            http_port: 19223,
            token: None,
            allowed_origins: vec![],
            bound_browser_id: None,
            auto_start_bridge: true,
            update_channel: UpdateChannel::default(),
            auto_check_updates: true,
        }
    }
}

#[derive(Debug, Error)]
pub enum ConfigError {
    #[error("Bridge ports must be between 1 and 65535")]
    InvalidPort,
    #[error("HTTP requires a non-empty token when listening outside loopback")]
    MissingToken,
    #[error("Invalid bound browser ID")]
    InvalidBrowserId,
    #[error("The OS application config directory is unavailable")]
    MissingConfigDirectory,
    #[error(transparent)]
    Io(#[from] io::Error),
    #[error(transparent)]
    Json(#[from] serde_json::Error),
}

impl BridgeConfig {
    pub fn validate(&self) -> Result<(), ConfigError> {
        if self.ws_port == 0 || self.http_port == 0 {
            return Err(ConfigError::InvalidPort);
        }
        if !matches!(self.http_host.as_str(), "127.0.0.1" | "::1" | "localhost")
            && self.token().is_none_or(|token| token.trim().is_empty())
        {
            return Err(ConfigError::MissingToken);
        }
        if self
            .bound_browser_id
            .as_deref()
            .is_some_and(|id| id.is_empty() || utf16_length(id) > 200)
        {
            return Err(ConfigError::InvalidBrowserId);
        }
        Ok(())
    }

    pub fn config_path() -> Result<PathBuf, ConfigError> {
        let dirs = ProjectDirs::from("io", "AgentBridgeLens", "AgentBridgeLens")
            .ok_or(ConfigError::MissingConfigDirectory)?;
        Ok(dirs.config_dir().join("bridge.json"))
    }

    pub fn load() -> Result<Self, ConfigError> {
        Self::load_from(Self::config_path()?)
    }

    pub fn load_from(path: impl AsRef<Path>) -> Result<Self, ConfigError> {
        let config: Self = match File::open(path) {
            Ok(file) => serde_json::from_reader(file)?,
            Err(error) if error.kind() == io::ErrorKind::NotFound => Self::default(),
            Err(error) => return Err(error.into()),
        };
        config.validate()?;
        Ok(config)
    }

    pub fn save(&self) -> Result<(), ConfigError> {
        self.save_to(Self::config_path()?)
    }

    pub fn save_to(&self, path: impl AsRef<Path>) -> Result<(), ConfigError> {
        self.validate()?;
        let path = path.as_ref();
        let dir = path
            .parent()
            .filter(|dir| !dir.as_os_str().is_empty())
            .unwrap_or(Path::new("."));
        fs::create_dir_all(dir)?;
        let mut file = tempfile::NamedTempFile::new_in(dir)?;
        serde_json::to_writer_pretty(&mut file, self)?;
        file.as_file().sync_all()?;
        file.persist(path).map_err(|error| error.error)?;
        Ok(())
    }

    pub(crate) fn token(&self) -> Option<&str> {
        self.token.as_deref().filter(|token| !token.is_empty())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_update_preferences_for_existing_configs() {
        let config: BridgeConfig = serde_json::from_str(r#"{"ws_port":19224}"#).unwrap();
        assert_eq!(config.ws_port, 19224);
        assert_eq!(config.update_channel, UpdateChannel::Stable);
        let saved: BridgeConfig = serde_json::from_str(r#"{"update_channel":"dev"}"#).unwrap();
        assert_eq!(saved.update_channel, UpdateChannel::Dev);
        assert!(config.auto_check_updates);
        assert_eq!(
            serde_json::to_value(UpdateChannel::Stable).unwrap(),
            "stable"
        );
    }
}
