export default {
  branches: ["main"],
  tagFormat: "extension-v${version}",
  repositoryUrl: "https://github.com/Erhao/AgentBridgeLens.git",
  plugins: [
    "./scripts/release/extension-rules.mjs",
    "./scripts/release/extension.mjs",
    "./scripts/release/archive-extension.mjs",
    ["@semantic-release/github", {
      githubUrl: "https://github.com",
      githubApiUrl: "https://api.github.com",
      releaseNameTemplate: "Chrome extension <%= nextRelease.version %>",
      releaseBodyTemplate: [
        "[Download the Chrome extension](https://github.com/Erhao/AgentBridgeLens/releases/download/<%= nextRelease.gitTag %>/agentbridgelens-extension-<%= nextRelease.version %>.zip) · [Optional extension updater](https://github.com/Erhao/AgentBridgeLens/releases/download/<%= nextRelease.gitTag %>/agentbridgelens-updater.zip)",
        "Extract the extension ZIP and load its folder in `chrome://extensions` with Developer mode enabled.",
        "[Desktop app and MCP Bridge downloads](https://github.com/Erhao/AgentBridgeLens#downloads)",
        "<%= nextRelease.notes %>",
      ].join("\n\n"),
      assets: [
        { path: "release/agentbridgelens-extension-*.zip", label: "Chrome extension" },
        { path: "release/agentbridgelens-updater.zip", label: "Fixed-directory updater (Windows / macOS / Linux)" },
        { path: "release/*.sha256", label: "SHA256 checksum" },
        "release/BUILD-MANIFEST.json",
        "release/SHA256SUMS",
      ],
      successComment: false,
      failComment: false,
      releasedLabels: false,
    }],
  ],
};
