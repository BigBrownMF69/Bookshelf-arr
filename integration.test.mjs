import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";

const projectRoot = new URL("../", import.meta.url);

async function waitFor(url, processHandle) {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (processHandle.exitCode !== null) throw new Error(`Bookshelf-arr exited with ${processHandle.exitCode}`);
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch { /* server is still starting */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("Bookshelf-arr did not become ready");
}

async function main() {
  const cleanups = [];
  const t = { after(callback) { cleanups.unshift(callback); } };
  try {
  const configDirectory = mkdtempSync(path.join(tmpdir(), "shelfsignal-test-"));
  const port = 17373;
  const mockPort = 17374;
  const mock = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString("utf8");
    response.setHeader("Content-Type", "application/json");
    if (request.url === "/rd/user") return response.end(JSON.stringify({ username: "reader", premium: 1, expiration: "2030-01-01T00:00:00Z" }));
    if (request.url === "/rd/torrents/addMagnet" && request.method === "POST") return response.end(JSON.stringify({ id: "rd-101", uri: "magnet:test" }));
    if (request.url === "/rd/torrents/selectFiles/rd-101" && request.method === "POST") return response.end(JSON.stringify({}));
    if (request.url === "/rd/torrents/info/rd-101") return response.end(JSON.stringify({ id: "rd-101", status: "downloading", progress: 50, bytes: 104857600, speed: 2048 }));
    if (request.url === "/rd/torrents/delete/rd-101" && request.method === "DELETE") return response.end(JSON.stringify({}));
    if (request.url === "/tb/user/me") return response.end(JSON.stringify({ success: true, detail: "ok", data: { email: "reader@example.test", plan: 2, customer: "tb-user" } }));
    if (request.url === "/tb/torrents/createtorrent" && request.method === "POST") return response.end(JSON.stringify({ success: true, detail: "created", data: { torrent_id: 202, hash: "abc" } }));
    if (request.url?.startsWith("/tb/torrents/mylist")) return response.end(JSON.stringify({ success: true, data: { id: 202, download_state: "downloading", progress: 0.25, total_size: 209715200, downloaded: 52428800 } }));
    if (request.url === "/tb/torrents/controltorrent" && request.method === "POST") return response.end(JSON.stringify({ success: true, detail: "deleted", data: {} }));
    if (request.url === "/discord/users/@me") return response.end(JSON.stringify({ id: "bot-1", username: "Bookshelf-arr Test" }));
    if (request.url === "/discord/applications/app123/guilds/guild123/commands" && request.method === "PUT") {
      const commands = JSON.parse(body).map((command, index) => ({ ...command, id: `command-${index}` }));
      return response.end(JSON.stringify(commands));
    }
    if (request.url === "/discord/gateway/bot") return response.end(JSON.stringify({ url: "ws://127.0.0.1:65530" }));
    response.statusCode = 404;
    return response.end(JSON.stringify({ error: "mock route missing", url: request.url }));
  });
  await new Promise((resolve) => mock.listen(mockPort, "127.0.0.1", resolve));
  t.after(() => mock.close());
  const server = spawn(process.execPath, [".next/standalone/server.js"], {
    cwd: projectRoot,
    env: {
      ...process.env,
      HOSTNAME: "127.0.0.1",
      PORT: String(port),
      CONFIG_DIR: configDirectory,
      APP_SECRET: "integration-test-secret-that-is-not-used-elsewhere",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => server.kill("SIGTERM"));
  await waitFor(`http://127.0.0.1:${port}/api/health`, server);

  const health = await fetch(`http://127.0.0.1:${port}/api/health`).then((response) => response.json());
  assert.equal(health.ok, true);
  assert.equal(health.service, "Bookshelf-arr");

  const bootstrap = await fetch(`http://127.0.0.1:${port}/api/bootstrap`).then((response) => response.json());
  assert.equal(bootstrap.ok, true);
  assert.equal(bootstrap.providers.length, 2);
  assert.deepEqual(bootstrap.providers.map((provider) => provider.kind).sort(), ["librivox", "openlibrary"]);
  assert.equal(bootstrap.settings.quality.minBitrate, 64);
  assert.equal(bootstrap.settings.torrentClient, "auto");
  assert.deepEqual(bootstrap.settings.downloadClientOrder, ["realdebrid", "torbox", "qbittorrent"]);

  const providerResponse = await fetch(`http://127.0.0.1:${port}/api/providers`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "Test Prowlarr",
      kind: "prowlarr",
      baseUrl: `http://127.0.0.1:${mockPort}/source`,
      apiKey: "plain-api-key-must-not-be-stored",
      enabled: true,
    }),
  });
  assert.equal(providerResponse.status, 201);
  const providerPayload = await providerResponse.json();
  assert.equal(providerPayload.provider.hasApiKey, true);
  assert.equal(JSON.stringify(providerPayload).includes("plain-api-key-must-not-be-stored"), false);

  const integrations = [
    { name: "Test Real-Debrid", kind: "realdebrid", baseUrl: `http://127.0.0.1:${mockPort}/rd`, apiKey: "rd-token" },
    { name: "Test TorBox", kind: "torbox", baseUrl: `http://127.0.0.1:${mockPort}/tb`, apiKey: "tb-token" },
    { name: "Test Discord", kind: "discord", baseUrl: `http://127.0.0.1:${mockPort}/discord`, apiKey: "discord-token", settings: { applicationId: "app123", guildId: "guild123", channelId: "channel123" } },
  ];
  for (const integration of integrations) {
    const saved = await fetch(`http://127.0.0.1:${port}/api/providers`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(integration),
    }).then((response) => response.json());
    assert.equal(saved.ok, true);
    assert.equal(saved.provider.hasApiKey, true);
    assert.equal(JSON.stringify(saved).includes(integration.apiKey), false);
    const tested = await fetch(`http://127.0.0.1:${port}/api/providers/${saved.provider.id}/test`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
    }).then((response) => response.json());
    assert.equal(tested.ok, true, JSON.stringify(tested));
  }

  const settingsResponse = await fetch(`http://127.0.0.1:${port}/api/settings`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      folderTemplate: "{author}/{title}",
      downloadClientOrder: ["realdebrid", "torbox", "qbittorrent"],
      autoFetchCovers: false,
      quality: { minBitrate: 96, preferredFormat: "any", requireCover: false },
    }),
  });
  assert.equal(settingsResponse.status, 200);
  const settingsPayload = await settingsResponse.json();
  assert.equal(settingsPayload.settings.folderTemplate, "{author}/{title}");
  assert.equal(settingsPayload.settings.quality.minBitrate, 96);
  assert.equal(settingsPayload.settings.torrentClient, "auto");
  assert.equal(settingsPayload.settings.quality.preferredFormat, "any");
  assert.equal(settingsPayload.settings.autoFetchCovers, false);

  const release = {
    id: "release-1", title: "The Test Book - Example Author - M4B 128kbps", author: "Example Author", source: "Test Indexer",
    providerId: "builtin-librivox", protocol: "torrent", downloadUrl: "magnet:?xt=urn:btih:abc", infoUrl: "", guid: "mock-guid",
    size: 104857600, seeders: 8, leechers: 1, publishedAt: null, format: "M4B", bitrate: 128, language: "English",
    score: 91, accepted: true, qualityNotes: ["Preferred M4B format"],
  };
  const realDebridGrab = await fetch(`http://127.0.0.1:${port}/api/grab`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ result: release, book: { title: "The Test Book", author: "Example Author" } }),
  }).then((response) => response.json());
  assert.equal(realDebridGrab.ok, true, JSON.stringify(realDebridGrab));
  assert.equal(realDebridGrab.job.clientKind, "realdebrid");
  assert.equal(realDebridGrab.job.clientItemId, "rd-101");

  await fetch(`http://127.0.0.1:${port}/api/settings`, {
    method: "PUT", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ downloadClientOrder: ["torbox", "qbittorrent", "realdebrid"] }),
  });
  const torBoxGrab = await fetch(`http://127.0.0.1:${port}/api/grab`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ result: { ...release, id: "release-2", guid: "mock-guid-2" }, book: { title: "The Test Book 2", author: "Example Author" } }),
  }).then((response) => response.json());
  assert.equal(torBoxGrab.ok, true, JSON.stringify(torBoxGrab));
  assert.equal(torBoxGrab.job.clientKind, "torbox");
  assert.equal(torBoxGrab.job.clientItemId, "202");

  const refreshed = await fetch(`http://127.0.0.1:${port}/api/jobs`).then((response) => response.json());
  assert.equal(refreshed.jobs.find((job) => job.id === realDebridGrab.job.id).progress, 0.5);
  assert.equal(refreshed.jobs.find((job) => job.id === torBoxGrab.job.id).progress, 0.25);

  const timeoutDatabase = new DatabaseSync(path.join(configDirectory, "shelfsignal.db"));
  timeoutDatabase.prepare("UPDATE jobs SET attempt_started_at = ? WHERE id = ?").run(new Date(Date.now() - 21 * 60 * 1000).toISOString(), realDebridGrab.job.id);
  timeoutDatabase.close();
  const afterTimeout = await fetch(`http://127.0.0.1:${port}/api/jobs`).then((response) => response.json());
  const expired = afterTimeout.jobs.find((job) => job.id === realDebridGrab.job.id);
  assert.equal(expired.status, "failed");
  assert.match(expired.error, /did not finish within 20 minutes/);

  const invalidSearch = await fetch(`http://127.0.0.1:${port}/api/search`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query: "", author: "" }),
  });
  assert.equal(invalidSearch.status, 400);
  const invalidPayload = await invalidSearch.json();
  assert.equal(invalidPayload.error.code, "SEARCH_REQUIRED");

  const rawDatabase = await readFile(path.join(configDirectory, "shelfsignal.db"));
  assert.equal(rawDatabase.includes(Buffer.from("plain-api-key-must-not-be-stored")), false);
  assert.equal(rawDatabase.includes(Buffer.from("discord-token")), false);
  assert.equal(typeof realDebridGrab.job.remoteData, "object");
  assert.equal(typeof torBoxGrab.job.remoteData, "object");

  const html = await fetch(`http://127.0.0.1:${port}/`).then((response) => response.text());
  assert.match(html, /Bookshelf-arr/);
  assert.doesNotMatch(html, /codex-preview|Your site is taking shape/);

  const packageJson = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
    assert.equal(packageJson.name, "bookshelf-arr");
    console.log("Bookshelf-arr production integration test passed");
  } finally {
    for (const cleanup of cleanups) await cleanup();
  }
}

try {
  await main();
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
