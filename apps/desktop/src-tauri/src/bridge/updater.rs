use semver::Version;

use super::UpdateChannel;

// The Gitea workflow supplies its canonical HTTPS origin to the clients it builds.
pub const GITEA: &str = match option_env!("TAURI_GITEA_PUBLIC_URL") {
    Some(origin) => origin,
    None => "https://gitea.xinyu1997.tech",
};
const REPOSITORY: &str = "Erhao/AgentBridgeLens";
const DEV_INDEX: &str = "agentbridgelens-tauri-dev";

pub fn index_url(channel: UpdateChannel, page: usize) -> String {
    match channel {
        UpdateChannel::Stable => {
            format!("https://raw.githubusercontent.com/{REPOSITORY}/desktop-updates/stable.json")
        }
        UpdateChannel::Dev => {
            format!("{GITEA}/api/v1/packages/xinyu?type=generic&q={DEV_INDEX}&limit=50&page={page}")
        }
    }
}

pub fn latest_on_page(
    channel: UpdateChannel,
    bytes: &[u8],
) -> Result<Option<Version>, serde_json::Error> {
    #[derive(serde::Deserialize)]
    struct StableIndex {
        version: String,
    }
    #[derive(serde::Deserialize)]
    struct Package {
        name: String,
        version: String,
    }
    Ok(match channel {
        UpdateChannel::Stable => {
            let index: StableIndex = serde_json::from_slice(bytes)?;
            let version = Version::parse(&index.version).map_err(serde::de::Error::custom)?;
            if !version.pre.is_empty() || !version.build.is_empty() {
                return Err(serde::de::Error::custom(
                    "expected a stable desktop version",
                ));
            }
            Some(version)
        }
        UpdateChannel::Dev => serde_json::from_slice::<Vec<Package>>(bytes)?
            .into_iter()
            .filter(|p| p.name == DEV_INDEX)
            .filter_map(|p| Version::parse(&p.version).ok())
            .filter(|v| {
                v.build.is_empty()
                    && v.pre
                        .as_str()
                        .strip_prefix("dev.")
                        .and_then(|run| run.parse::<u64>().ok())
                        .is_some_and(|run| run > 0)
            })
            .max(),
    })
}

pub fn feed_url(channel: UpdateChannel, version: &Version) -> String {
    match channel {
        UpdateChannel::Stable => format!(
            "https://github.com/{REPOSITORY}/releases/download/tauri-v{version}/updater.json"
        ),
        UpdateChannel::Dev => {
            format!("{GITEA}/api/packages/xinyu/generic/{DEV_INDEX}/{version}/updater.json")
        }
    }
}

pub fn expected_download(channel: UpdateChannel, version: &Version, url: &url::Url) -> bool {
    let prefix = match channel {
        UpdateChannel::Stable => {
            format!("https://github.com/{REPOSITORY}/releases/download/tauri-v{version}/")
        }
        UpdateChannel::Dev => format!("{GITEA}/api/packages/xinyu/generic/agentbridgelens-tauri/"),
    };
    url.as_str().starts_with(&prefix)
}

pub fn should_update(channel: UpdateChannel, current: &Version, remote: &Version) -> bool {
    if channel == UpdateChannel::Stable && (!remote.pre.is_empty() || !remote.build.is_empty()) {
        return false;
    }
    remote > current
        || (channel == UpdateChannel::Dev
            && current.pre.is_empty()
            && remote.major == current.major
            && remote.minor == current.minor
            && remote.patch == current.patch
            && remote.pre.as_str().starts_with("dev."))
}

#[cfg(test)]
mod tests {
    use super::{should_update, UpdateChannel::*};
    use semver::Version;

    #[test]
    fn reads_the_public_stable_index_and_verified_gitea_dev_entries() {
        use super::{expected_download, feed_url, index_url, latest_on_page};
        assert_eq!(
            index_url(Stable, 1),
            "https://raw.githubusercontent.com/Erhao/AgentBridgeLens/desktop-updates/stable.json"
        );
        let stable = latest_on_page(Stable, br#"{"version":"1.10.0"}"#)
            .unwrap()
            .unwrap();
        assert_eq!(stable.to_string(), "1.10.0");
        assert!(feed_url(Stable, &stable).ends_with("/tauri-v1.10.0/updater.json"));
        let packages = br#"[
          {"name":"agentbridgelens-tauri-dev","version":"1.2.0-dev.100"},
          {"name":"agentbridgelens-tauri-dev","version":"1.2.0-dev.99"},
          {"name":"agentbridgelens-tauri-dev-other","version":"8.0.0-dev.123"}
        ]"#;
        assert_eq!(
            latest_on_page(Dev, packages).unwrap().unwrap().to_string(),
            "1.2.0-dev.100"
        );
        assert!(latest_on_page(Stable, br#"{"version":"1.10.1-dev.2"}"#).is_err());
        assert!(latest_on_page(Stable, br#"{"version":"1.10.1+build"}"#).is_err());
        assert!(latest_on_page(Stable, b"{}").is_err());
        assert!(!expected_download(
            Dev,
            &stable,
            &feed_url(Stable, &stable).parse().unwrap()
        ));
    }

    #[test]
    fn compares_channel_transitions() {
        for (channel, current, remote, expected) in [
            (Stable, "0.6.0-dev.288", "0.6.0", true),
            (Stable, "0.6.0", "0.6.1", true),
            (Stable, "0.6.0", "0.6.0", false),
            (Stable, "0.6.0", "0.6.0-dev.289", false),
            (Stable, "0.6.0", "0.7.0-dev.289", false),
            (Stable, "0.6.1-dev.290", "0.6.0", false),
            (Dev, "0.6.0", "0.6.0-dev.289", true),
            (Dev, "0.6.0-dev.99", "0.6.0-dev.100", true),
            (Dev, "0.6.0-dev.289", "0.6.0-dev.289", false),
            (Dev, "0.6.0-dev.289", "0.6.0-dev.288", false),
            (Dev, "0.6.0-dev.289", "0.6.0", true),
            (Dev, "0.6.0", "0.6.0", false),
            (Dev, "0.6.0", "0.6.0-beta.1", false),
            (Dev, "0.6.1", "0.6.0-dev.289", false),
            (Dev, "0.7.0", "0.6.0-dev.289", false),
            (Dev, "1.6.0", "0.6.0-dev.289", false),
            (Dev, "0.6.0", "0.6.1-dev.290", true),
        ] {
            let current = Version::parse(current).unwrap();
            let remote = Version::parse(remote).unwrap();
            assert_eq!(
                should_update(channel, &current, &remote),
                expected,
                "{channel:?}: {current} -> {remote}"
            );
        }
    }
}
