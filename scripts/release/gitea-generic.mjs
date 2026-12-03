import { createHash } from "node:crypto";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const timeout = () => AbortSignal.timeout(300_000);

export function repositoryParts(repository, variable) {
  const parts = repository?.split("/") ?? [];
  if (parts.length !== 2 || parts.some((part) => !/^[\w.-]+$/.test(part) || /^\.{1,2}$/.test(part))) {
    throw new Error(`${variable} must be an owner/repository pair.`);
  }
  return parts;
}

function giteaBaseUrl(value) {
  const url = URL.parse(value);
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("Invalid GITEA_SERVER_URL.");
  }
  return url.href.replace(/\/$/, "");
}

// A one-use direct Agent keeps Gitea traffic off the GitHub proxy.
// node:http does not follow redirects.
async function requestGitea(url, token, method = "GET", body) {
  const headers = { Authorization: `token ${token}` };
  if (body) {
    headers["Content-Type"] = "application/octet-stream";
    headers["Content-Length"] = body.length;
  }
  const request = url.startsWith("https:") ? httpsRequest : httpRequest;
  const response = await new Promise((resolve, reject) => {
    const req = request(url, { method, headers, agent: false, signal: timeout() }, resolve);
    req.on("error", reject);
    req.end(body);
  });
  const chunks = [];
  for await (const chunk of response) chunks.push(chunk);
  if (response.statusCode >= 300 && response.statusCode < 400) {
    throw new Error(`Gitea ${method} refused redirect (HTTP ${response.statusCode}).`);
  }
  return { status: response.statusCode, data: Buffer.concat(chunks) };
}

export async function publishGitea({ serverUrl, repository, packageName, token, version, payloads }) {
  const base = giteaBaseUrl(serverUrl);
  const [owner, repo] = repositoryParts(repository, "GITEA_REPOSITORY");
  if (!token?.trim()) throw new Error("GITEA_PACKAGES_TOKEN is required.");
  const path = `${encodeURIComponent(owner)}/generic/${packageName}`;
  const packageUrl = `${base}/api/packages/${path}/${version}`;
  for (const [name, data] of payloads) {
    const url = `${packageUrl}/${encodeURIComponent(name)}`;
    const upload = await requestGitea(url, token, "PUT", data);
    if (![201, 409].includes(upload.status)) throw new Error(`Gitea upload ${name} failed (HTTP ${upload.status}).`);
    const download = await requestGitea(url, token);
    if (download.status !== 200) throw new Error(`Gitea download ${name} failed (HTTP ${download.status}).`);
    if (sha256(download.data) !== sha256(data)) throw new Error(`Immutable Gitea package conflict or checksum mismatch: ${name}`);
  }

  const metadataUrl = `${base}/api/v1/packages/${path}/${version}`;
  async function linkedRepo() {
    const { status, data } = await requestGitea(metadataUrl, token);
    if (status !== 200) throw new Error(`Read Gitea package association failed (HTTP ${status}).`);
    return JSON.parse(data).repository?.full_name;
  }

  const linked = await linkedRepo();
  if (linked === repository) return;
  if (linked) throw new Error(`Gitea package is already linked to ${linked}.`);
  const { status } = await requestGitea(
    `${base}/api/v1/packages/${path}/-/link/${encodeURIComponent(repo)}`, token, "POST",
  );
  if (![201, 400, 409].includes(status) || await linkedRepo() !== repository) {
    throw new Error(`Gitea package association was not verified (link HTTP ${status}).`);
  }
}
