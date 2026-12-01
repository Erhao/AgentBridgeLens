use semver::Version;

use super::UpdateChannel;

pub fn feed_url(channel: UpdateChannel) -> &'static str {
    match channel {
        UpdateChannel::Dev => {
            "https://github.com/Erhao/AgentBridgeLens/releases/download/tauri-update-feed/dev.json"
        }
        UpdateChannel::Stable => {
            "https://github.com/Erhao/AgentBridgeLens/releases/download/tauri-update-feed/stable.json"
        }
    }
}

pub fn should_update(channel: UpdateChannel, current: &Version, remote: &Version) -> bool {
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
    fn compares_channel_transitions() {
        for (channel, current, remote, expected) in [
            (Stable, "0.6.0-dev.288", "0.6.0", true),
            (Stable, "0.6.0", "0.6.1", true),
            (Stable, "0.6.0", "0.6.0", false),
            (Stable, "0.6.0", "0.6.0-dev.289", false),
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
