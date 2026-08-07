import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { decryptSecret, encryptSecret } from "./crypto";
import type {
  AppSettings,
  JobRecord,
  LogRecord,
  ProviderKind,
  ProviderRecord,
  ProviderSecretRecord,
} from "./types";

const dataDirectory = process.env.CONFIG_DIR || path.join(process.cwd(), "work", "data");
fs.mkdirSync(dataDirectory, { recursive: true });

const globalDatabase = globalThis as unknown as { shelfSignalDb?: DatabaseSync };
const databasePath = path.join(dataDirectory, "shelfsignal.db");
const db = globalDatabase.shelfSignalDb || new DatabaseSync(databasePath);
globalDatabase.shelfSignalDb = db;
try { fs.chmodSync(databasePath, 0o600); } catch { /* container startup reports unusable mounts */ }

db.exec("PRAGMA journal_mode = WAL");
db.exec("PRAGMA foreign_keys = ON");
db.exec("PRAGMA busy_timeout = 5000");
db.exec(`
  CREATE TABLE IF NOT EXISTS providers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    kind TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    base_url TEXT NOT NULL DEFAULT '',
    username TEXT NOT NULL DEFAULT '',
    api_key_enc TEXT NOT NULL DEFAULT '',
    password_enc TEXT NOT NULL DEFAULT '',
    settings_json TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'untested',
    last_error TEXT NOT NULL DEFAULT '',
    last_test_at TEXT,
    last_test_detail TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )
`);
db.exec(`
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )
`);
db.exec(`
  CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    author TEXT NOT NULL DEFAULT '',
    series TEXT NOT NULL DEFAULT '',
    year TEXT NOT NULL DEFAULT '',
    release_title TEXT NOT NULL,
    provider_id TEXT NOT NULL DEFAULT '',
    provider_name TEXT NOT NULL DEFAULT '',
    protocol TEXT NOT NULL,
    download_url TEXT NOT NULL DEFAULT '',
    info_url TEXT NOT NULL DEFAULT '',
    qbit_tag TEXT NOT NULL DEFAULT '',
    torrent_hash TEXT NOT NULL DEFAULT '',
    client_id TEXT NOT NULL DEFAULT '',
    client_kind TEXT NOT NULL DEFAULT '',
    client_item_id TEXT NOT NULL DEFAULT '',
    remote_data_json TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'queued',
    progress REAL NOT NULL DEFAULT 0,
    download_speed INTEGER NOT NULL DEFAULT 0,
    upload_speed INTEGER NOT NULL DEFAULT 0,
    eta INTEGER NOT NULL DEFAULT 0,
    size INTEGER NOT NULL DEFAULT 0,
    downloaded INTEGER NOT NULL DEFAULT 0,
    save_path TEXT NOT NULL DEFAULT '',
    final_path TEXT NOT NULL DEFAULT '',
    error TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    completed_at TEXT
  )
`);
const jobColumns = new Set((db.prepare("PRAGMA table_info(jobs)").all() as Array<{ name: string }>).map((column) => column.name));
for (const [name, definition] of Object.entries({
  client_id: "TEXT NOT NULL DEFAULT ''",
  client_kind: "TEXT NOT NULL DEFAULT ''",
  client_item_id: "TEXT NOT NULL DEFAULT ''",
  remote_data_json: "TEXT NOT NULL DEFAULT '{}'",
  root_job_id: "TEXT NOT NULL DEFAULT ''",
  fallback_clients_json: "TEXT NOT NULL DEFAULT '[]'",
  fallback_releases_json: "TEXT NOT NULL DEFAULT '[]'",
  attempt_number: "INTEGER NOT NULL DEFAULT 1",
  attempt_started_at: "TEXT NOT NULL DEFAULT ''",
})) {
  if (!jobColumns.has(name)) db.exec(`ALTER TABLE jobs ADD COLUMN ${name} ${definition}`);
}
db.exec("UPDATE jobs SET attempt_number = 1 WHERE attempt_number IS NULL OR attempt_number < 1");
db.exec("UPDATE jobs SET attempt_started_at = updated_at WHERE attempt_started_at IS NULL OR attempt_started_at = ''");
db.exec(`
  CREATE TABLE IF NOT EXISTS logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    level TEXT NOT NULL,
    component TEXT NOT NULL,
    message TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT '',
    error_code TEXT NOT NULL DEFAULT '',
    remediation TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  )
`);
db.exec("CREATE INDEX IF NOT EXISTS idx_jobs_status_updated ON jobs(status, updated_at DESC)");
db.exec("CREATE INDEX IF NOT EXISTS idx_jobs_client_status ON jobs(client_kind, status, updated_at DESC)");
db.exec("CREATE INDEX IF NOT EXISTS idx_logs_created ON logs(created_at DESC)");
db.exec(`
  CREATE TABLE IF NOT EXISTS discord_notifications (
    job_id TEXT PRIMARY KEY,
    channel_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at TEXT NOT NULL,
    sent_at TEXT,
    FOREIGN KEY(job_id) REFERENCES jobs(id) ON DELETE CASCADE
  )
`);

const now = () => new Date().toISOString();
const json = <T>(value: string | null | undefined, fallback: T): T => {
  try {
    return value ? (JSON.parse(value) as T) : fallback;
  } catch {
    return fallback;
  }
};

const defaultSettings: AppSettings = {
  stagingPath: "/downloads",
  libraryPath: "/audiobooks",
  qbitStagingPath: "/downloads",
  qbitLibraryPath: "/audiobooks",
  folderTemplate: "{author}/{series}/{title} ({year})",
  qbitCategory: "bookshelf-arr",
  conflictStrategy: "rename",
  completedHandling: "relocate",
  autoOrganize: true,
  autoFetchCovers: true,
  torrentClient: "auto",
  downloadClientOrder: ["realdebrid", "torbox", "qbittorrent"],
  quality: {
    minBitrate: 64,
    preferredFormat: "m4b",
    minSizeMb: 40,
    maxSizeMb: 5000,
    minSeeders: 1,
    allowUnknownBitrate: true,
    requireCover: false,
  },
};

function seed() {
  const insert = db.prepare(`
    INSERT OR IGNORE INTO providers
      (id, name, kind, enabled, base_url, status, last_error, created_at, updated_at)
    VALUES (?, ?, ?, 1, ?, 'untested', '', ?, ?)
  `);
  const created = now();
  insert.run("builtin-librivox", "LibriVox", "librivox", "https://librivox.org/api/feed/audiobooks", created, created);
  insert.run("builtin-openlibrary", "Open Library", "openlibrary", "https://openlibrary.org", created, created);
  db.prepare("INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES ('app', ?, ?)").run(
    JSON.stringify(defaultSettings),
    created,
  );
  const count = Number((db.prepare("SELECT COUNT(*) AS count FROM logs").get() as { count: number }).count);
  if (count === 0) {
    addLog("info", "system", "Bookshelf-arr initialized", "Local database and encrypted credential store are ready.");
  }
}
seed();

type ProviderRow = Record<string, unknown>;
function mapProvider(row: ProviderRow, includeSecrets = false): ProviderRecord | ProviderSecretRecord {
  const base: ProviderRecord = {
    id: String(row.id),
    name: String(row.name),
    kind: String(row.kind) as ProviderKind,
    enabled: Boolean(row.enabled),
    baseUrl: String(row.base_url || ""),
    username: String(row.username || ""),
    hasApiKey: Boolean(row.api_key_enc),
    hasPassword: Boolean(row.password_enc),
    settings: json(String(row.settings_json || "{}"), {}),
    status: String(row.status || "untested") as ProviderRecord["status"],
    lastError: String(row.last_error || ""),
    lastTestAt: row.last_test_at ? String(row.last_test_at) : null,
    lastTestDetail: json(String(row.last_test_detail || "{}"), {}),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
  if (!includeSecrets) return base;
  return {
    ...base,
    apiKey: decryptSecret(String(row.api_key_enc || "")),
    password: decryptSecret(String(row.password_enc || "")),
  };
}

export function listProviders(includeSecrets = false) {
  return (db.prepare("SELECT * FROM providers ORDER BY kind, name").all() as ProviderRow[]).map((row) =>
    mapProvider(row, includeSecrets),
  );
}

export function getProvider(id: string, includeSecrets = false) {
  const row = db.prepare("SELECT * FROM providers WHERE id = ?").get(id) as ProviderRow | undefined;
  return row ? mapProvider(row, includeSecrets) : null;
}

export function saveProvider(input: Record<string, unknown>) {
  const id = String(input.id || crypto.randomUUID());
  const existing = getProvider(id, true) as ProviderSecretRecord | null;
  const timestamp = now();
  const apiKey = input.apiKey === undefined || input.apiKey === "" ? existing?.apiKey || "" : String(input.apiKey);
  const password = input.password === undefined || input.password === "" ? existing?.password || "" : String(input.password);
  db.prepare(`
    INSERT INTO providers
      (id, name, kind, enabled, base_url, username, api_key_enc, password_enc, settings_json,
       status, last_error, last_test_at, last_test_detail, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name=excluded.name, kind=excluded.kind, enabled=excluded.enabled,
      base_url=excluded.base_url, username=excluded.username,
      api_key_enc=excluded.api_key_enc, password_enc=excluded.password_enc,
      settings_json=excluded.settings_json, updated_at=excluded.updated_at
  `).run(
    id,
    String(input.name || existing?.name || "New source"),
    String(input.kind || existing?.kind || "torznab"),
    input.enabled === false ? 0 : 1,
    String(input.baseUrl || existing?.baseUrl || "").replace(/\/+$/, ""),
    String(input.username || existing?.username || ""),
    encryptSecret(apiKey),
    encryptSecret(password),
    JSON.stringify(input.settings || existing?.settings || {}),
    existing?.status || "untested",
    existing?.lastError || "",
    existing?.lastTestAt || null,
    JSON.stringify(existing?.lastTestDetail || {}),
    existing?.createdAt || timestamp,
    timestamp,
  );
  return getProvider(id)!;
}

export function updateProviderTest(id: string, status: ProviderRecord["status"], error: string, detail: Record<string, unknown>) {
  db.prepare(`
    UPDATE providers SET status = ?, last_error = ?, last_test_at = ?, last_test_detail = ?, updated_at = ?
    WHERE id = ?
  `).run(status, error, now(), JSON.stringify(detail), now(), id);
}

export function deleteProvider(id: string) {
  if (id.startsWith("builtin-")) throw new Error("Built-in providers cannot be deleted; disable them instead.");
  db.prepare("DELETE FROM providers WHERE id = ?").run(id);
}

export function getSettings(): AppSettings {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'app'").get() as { value: string } | undefined;
  const stored = json<Partial<AppSettings>>(row?.value, {});
  const clientKinds = ["realdebrid", "torbox", "qbittorrent"] as const;
  const storedOrder = Array.isArray(stored.downloadClientOrder) ? stored.downloadClientOrder : [];
  const downloadClientOrder = [
    ...storedOrder.filter((kind): kind is typeof clientKinds[number] => clientKinds.includes(kind as typeof clientKinds[number])),
    ...clientKinds,
  ].filter((kind, index, values) => values.indexOf(kind) === index);
  return {
    ...defaultSettings,
    ...stored,
    quality: { ...defaultSettings.quality, ...(stored.quality || {}) },
    torrentClient: "auto",
    downloadClientOrder,
  };
}

export function saveSettings(settings: Partial<AppSettings>) {
  const merged: AppSettings = {
    ...getSettings(),
    ...settings,
    quality: { ...getSettings().quality, ...(settings.quality || {}) },
  };
  db.prepare("UPDATE settings SET value = ?, updated_at = ? WHERE key = 'app'").run(JSON.stringify(merged), now());
  addLog("info", "settings", "Download and quality settings updated");
  return merged;
}

type JobInput = Partial<JobRecord> & Pick<JobRecord, "id" | "title" | "releaseTitle" | "protocol">;
export function createJob(input: JobInput) {
  const timestamp = now();
  db.prepare(`
    INSERT INTO jobs
      (id, title, author, series, year, release_title, provider_id, provider_name, protocol,
       download_url, info_url, qbit_tag, torrent_hash, client_id, client_kind, client_item_id,
       remote_data_json, root_job_id, fallback_clients_json, fallback_releases_json,
       attempt_number, attempt_started_at, status, progress, size, save_path, final_path, error, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    input.id, input.title, input.author || "", input.series || "", input.year || "", input.releaseTitle,
    input.providerId || "", input.providerName || "", input.protocol, input.downloadUrl || "", input.infoUrl || "",
    input.qbitTag || "", input.torrentHash || "", input.clientId || "", input.clientKind || "", input.clientItemId || "",
    JSON.stringify(input.remoteData || {}), input.rootJobId || input.id, JSON.stringify(input.fallbackClients || []), JSON.stringify(input.fallbackReleases || []),
    Math.max(1, Number(input.attemptNumber || 1)), input.attemptStartedAt || timestamp,
    input.status || "queued", input.progress || 0, input.size || 0,
    input.savePath || "", input.finalPath || "", input.error || "", timestamp, timestamp,
  );
  return getJob(input.id)!;
}

function mapJob(row: ProviderRow): JobRecord {
  return {
    id: String(row.id), title: String(row.title), author: String(row.author), series: String(row.series), year: String(row.year),
    releaseTitle: String(row.release_title), providerId: String(row.provider_id), providerName: String(row.provider_name),
    protocol: String(row.protocol), downloadUrl: String(row.download_url), infoUrl: String(row.info_url),
    qbitTag: String(row.qbit_tag), torrentHash: String(row.torrent_hash), clientId: String(row.client_id || ""),
    clientKind: String(row.client_kind || "") as JobRecord["clientKind"], clientItemId: String(row.client_item_id || ""),
    remoteData: json(String(row.remote_data_json || "{}"), {}), status: String(row.status),
    progress: Number(row.progress), downloadSpeed: Number(row.download_speed), uploadSpeed: Number(row.upload_speed),
    eta: Number(row.eta), size: Number(row.size), downloaded: Number(row.downloaded), savePath: String(row.save_path),
    finalPath: String(row.final_path), error: String(row.error), createdAt: String(row.created_at), updatedAt: String(row.updated_at),
    completedAt: row.completed_at ? String(row.completed_at) : null,
    rootJobId: String(row.root_job_id || row.id), fallbackClients: json(String(row.fallback_clients_json || "[]"), []),
    fallbackReleases: json(String(row.fallback_releases_json || "[]"), []),
    attemptNumber: Math.max(1, Number(row.attempt_number || 1)),
    attemptStartedAt: String(row.attempt_started_at || row.created_at),
  };
}

export function getJob(id: string) {
  const row = db.prepare("SELECT * FROM jobs WHERE id = ?").get(id) as ProviderRow | undefined;
  return row ? mapJob(row) : null;
}

export function listJobs(limit = 100) {
  return (db.prepare("SELECT * FROM jobs ORDER BY created_at DESC LIMIT ?").all(limit) as ProviderRow[]).map(mapJob);
}

export function updateJob(id: string, values: Partial<JobRecord>) {
  const allowed: Record<string, string> = {
    status: "status", progress: "progress", downloadSpeed: "download_speed", uploadSpeed: "upload_speed", eta: "eta",
    size: "size", downloaded: "downloaded", savePath: "save_path", finalPath: "final_path", error: "error",
    torrentHash: "torrent_hash", completedAt: "completed_at",
    clientId: "client_id", clientKind: "client_kind", clientItemId: "client_item_id", remoteData: "remote_data_json",
    rootJobId: "root_job_id", fallbackClients: "fallback_clients_json", fallbackReleases: "fallback_releases_json",
    attemptNumber: "attempt_number", attemptStartedAt: "attempt_started_at",
  };
  const entries = Object.entries(values).filter(([key]) => allowed[key]);
  if (!entries.length) return getJob(id);
  const sets = entries.map(([key]) => `${allowed[key]} = ?`).join(", ");
  const parameters = entries.map(([key, value]) => ["remoteData", "fallbackClients", "fallbackReleases"].includes(key) ? JSON.stringify(value || (key === "remoteData" ? {} : [])) : value ?? null) as Array<string | number | null>;
  db.prepare(`UPDATE jobs SET ${sets}, updated_at = ? WHERE id = ?`).run(
    ...parameters, now(), id,
  );
  return getJob(id);
}

export function deleteJob(id: string) {
  db.prepare("DELETE FROM jobs WHERE id = ?").run(id);
}

export function queueDiscordNotification(jobId: string, channelId: string) {
  if (!jobId || !channelId) return;
  db.prepare(`
    INSERT INTO discord_notifications (job_id, channel_id, status, created_at, sent_at)
    VALUES (?, ?, 'pending', ?, NULL)
    ON CONFLICT(job_id) DO UPDATE SET channel_id = excluded.channel_id, status = 'pending', created_at = excluded.created_at, sent_at = NULL
  `).run(jobId, channelId, now());
}

export function listPendingDiscordNotifications() {
  return db.prepare(`
    SELECT job_id AS jobId, channel_id AS channelId
    FROM discord_notifications WHERE status = 'pending' ORDER BY created_at ASC
  `).all() as Array<{ jobId: string; channelId: string }>;
}

export function markDiscordNotificationSent(jobId: string) {
  db.prepare("UPDATE discord_notifications SET status = 'sent', sent_at = ? WHERE job_id = ?").run(now(), jobId);
}

export function moveDiscordNotification(fromJobId: string, toJobId: string) {
  const notification = db.prepare("SELECT channel_id AS channelId, status FROM discord_notifications WHERE job_id = ?").get(fromJobId) as { channelId: string; status: string } | undefined;
  if (!notification || notification.status !== "pending") return "";
  db.prepare("DELETE FROM discord_notifications WHERE job_id = ?").run(fromJobId);
  queueDiscordNotification(toJobId, notification.channelId);
  return notification.channelId;
}

export function addLog(
  level: LogRecord["level"], component: string, message: string, detail = "", errorCode = "", remediation = "",
) {
  db.prepare(`
    INSERT INTO logs (level, component, message, detail, error_code, remediation, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(level, component, message, detail, errorCode, remediation, now());
  db.prepare("DELETE FROM logs WHERE id NOT IN (SELECT id FROM logs ORDER BY id DESC LIMIT 10000)").run();
}

export function listLogs(limit = 250, level = "all") {
  const rows = (level === "all"
    ? db.prepare("SELECT * FROM logs ORDER BY id DESC LIMIT ?").all(limit)
    : db.prepare("SELECT * FROM logs WHERE level = ? ORDER BY id DESC LIMIT ?").all(level, limit)) as ProviderRow[];
  return rows.map((row) => ({
    id: Number(row.id), level: String(row.level), component: String(row.component), message: String(row.message),
    detail: String(row.detail), errorCode: String(row.error_code), remediation: String(row.remediation), createdAt: String(row.created_at),
  })) as LogRecord[];
}

export function clearLogs() {
  db.prepare("DELETE FROM logs").run();
  addLog("info", "system", "Activity log cleared");
}

export { db };

db.exec("PRAGMA optimize");
