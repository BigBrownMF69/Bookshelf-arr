import path from "node:path";
import { addLog, getJob, getSettings, listJobs, listProviders, updateJob } from "./db";
import { AppError, fetchWithTimeout, responseText } from "./http";
import { renderLibraryPath } from "./organizer";
import { loadTorrentRelease } from "./releases";
import { prepareAudiobookFiles } from "./postprocess";
import { finalizeAudiobookCover } from "./covers";
import type { JobRecord, ProviderSecretRecord } from "./types";

type TorrentInfo = {
  hash: string;
  name: string;
  state: string;
  progress: number;
  dlspeed: number;
  upspeed: number;
  eta: number;
  size: number;
  downloaded: number;
  save_path: string;
  tags: string;
};

function origin(provider: ProviderSecretRecord) {
  return new URL(provider.baseUrl).origin;
}

export async function qbitLogin(provider: ProviderSecretRecord) {
  if (!provider.baseUrl) throw new AppError("qBittorrent address is required", "MISSING_QBIT_URL", 400);
  if (!provider.username || !provider.password) {
    throw new AppError("qBittorrent credentials are required", "MISSING_QBIT_CREDENTIALS", 400, "", "Enter the qBittorrent Web UI username and password.");
  }
  const form = new URLSearchParams({ username: provider.username, password: provider.password });
  const response = await fetchWithTimeout(`${provider.baseUrl}/api/v2/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Referer: origin(provider), Origin: origin(provider) },
    body: form,
  });
  const body = await responseText(response);
  if (body.trim() !== "Ok.") {
    throw new AppError("qBittorrent rejected the login", "QBIT_AUTH_FAILED", 401, body, "Check the Web UI username and password. Too many failures can temporarily ban this container's IP.");
  }
  const cookie = response.headers.get("set-cookie")?.match(/SID=[^;]+/)?.[0];
  if (!cookie) throw new AppError("qBittorrent did not create a session", "QBIT_SESSION_MISSING", 502);
  return cookie;
}

export async function qbitRequest(provider: ProviderSecretRecord, endpoint: string, init: RequestInit = {}) {
  const cookie = await qbitLogin(provider);
  return qbitRequestWithSession(provider, cookie, endpoint, init);
}

export async function qbitRequestWithSession(provider: ProviderSecretRecord, cookie: string, endpoint: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("Cookie", cookie);
  headers.set("Referer", origin(provider));
  headers.set("Origin", origin(provider));
  return fetchWithTimeout(`${provider.baseUrl}${endpoint}`, { ...init, headers }, 15000);
}

export function enabledQbit() {
  return (getProviderByKind("qbittorrent") as ProviderSecretRecord | null);
}

function getProviderByKind(kind: string) {
  return listProviders(true).find((provider) => provider.kind === kind && provider.enabled) || null;
}

export async function addTorrent(
  qbit: ProviderSecretRecord,
  job: JobRecord,
  releaseProvider: ProviderSecretRecord,
  releaseUrl = job.downloadUrl,
) {
  const settings = getSettings();
  const form = new FormData();
  const release = await loadTorrentRelease(releaseProvider, releaseUrl);
  if (release.magnet) {
    form.set("urls", release.magnet);
  } else {
    form.set("torrents", new Blob([release.bytes!], { type: release.contentType }), `${job.id}.torrent`);
  }
  form.set("savepath", settings.qbitStagingPath);
  form.set("category", settings.qbitCategory);
  form.set("tags", job.qbitTag);
  form.set("paused", "false");
  form.set("root_folder", "true");
  const response = await qbitRequest(qbit, "/api/v2/torrents/add", { method: "POST", body: form });
  const body = await responseText(response);
  if (body.trim() !== "Ok.") throw new AppError("qBittorrent could not add the release", "QBIT_ADD_FAILED", 502, body);
  addLog("info", "qbittorrent", `Sent “${job.title}” to qBittorrent`, `Category: ${settings.qbitCategory}; tag: ${job.qbitTag}`);
}

export async function syncQbitJobs() {
  const qbit = enabledQbit();
  if (!qbit) return listJobs();
  const jobs = listJobs().filter((job) => (job.clientKind === "qbittorrent" || (!job.clientKind && job.protocol === "torrent")) && !["removed", "failed", "post-processing failed", "superseded"].includes(job.status));
  if (!jobs.length) return listJobs();
  try {
    const response = await qbitRequest(qbit, "/api/v2/torrents/info?filter=all");
    const torrents = (await response.json()) as TorrentInfo[];
    const settings = getSettings();
    for (const job of jobs) {
      const torrent = torrents.find((item) => item.tags?.split(",").map((tag) => tag.trim()).includes(job.qbitTag));
      if (!torrent) continue;
      const status = mapTorrentState(torrent);
      const finalPath = renderLibraryPath(settings, job, true);
      const completedNow = torrent.progress >= 0.9999;
      updateJob(job.id, {
        torrentHash: torrent.hash,
        status: job.status === "post-processing failed" ? job.status : status,
        progress: Math.max(0, Math.min(1, torrent.progress)),
        downloadSpeed: torrent.dlspeed || 0,
        uploadSpeed: torrent.upspeed || 0,
        eta: torrent.eta || 0,
        size: torrent.size || job.size,
        downloaded: torrent.downloaded || 0,
        savePath: torrent.save_path || job.savePath,
        finalPath,
        completedAt: completedNow ? job.completedAt : null,
      });
      if (
        completedNow && settings.autoOrganize && settings.completedHandling === "relocate" &&
        torrent.save_path !== finalPath
      ) {
        const body = new URLSearchParams({ hashes: torrent.hash, location: finalPath });
        const move = await qbitRequest(qbit, "/api/v2/torrents/setLocation", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body,
        });
        await responseText(move);
        updateJob(job.id, { finalPath, savePath: finalPath });
        addLog("info", "organizer", `Organized “${job.title}”`, finalPath);
      }
      if (completedNow && !job.completedAt && job.status !== "post-processing failed") {
        const processingPath = settings.autoOrganize && settings.completedHandling === "relocate"
          ? finalPath
          : path.posix.join(torrent.save_path, torrent.name);
        try {
          updateJob(job.id, { status: "processing files", progress: 0.999, finalPath: processingPath });
          await prepareAudiobookFiles(processingPath, job.title);
          await finalizeAudiobookCover({ title: job.title, author: job.author, finalPath: processingPath });
          updateJob(job.id, { status, progress: 1, completedAt: new Date().toISOString(), finalPath: processingPath, error: "" });
        } catch (error) {
          const detail = error instanceof AppError ? [error.message, error.detail].filter(Boolean).join(" — ") : error instanceof Error ? error.message : String(error);
          updateJob(job.id, { status: "post-processing failed", error: detail, finalPath: processingPath });
          addLog("error", "post-processing", `Could not prepare “${job.title}” for Audiobookshelf`, detail, error instanceof AppError ? error.code : "POSTPROCESS_FAILED", error instanceof AppError ? error.remediation : "Check the archive and audiobook path, then choose another release if needed.");
        }
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    addLog("warning", "qbittorrent", "Could not refresh download progress", message, "QBIT_SYNC_FAILED", "Run the qBittorrent connection test and confirm the Web UI is reachable.");
  }
  return listJobs();
}

function mapTorrentState(torrent: TorrentInfo) {
  if (torrent.progress >= 0.9999) return torrent.state.toLowerCase().includes("paused") ? "completed" : "seeding";
  if (/error|missing/i.test(torrent.state)) return "failed";
  if (/paused|stopped/i.test(torrent.state)) return "paused";
  if (/meta/i.test(torrent.state)) return "fetching metadata";
  if (/queued/i.test(torrent.state)) return "queued";
  return "downloading";
}

export async function qbitJobAction(job: JobRecord, action: string, deleteFiles = false) {
  const qbit = enabledQbit();
  if (!qbit) throw new AppError("No qBittorrent client is enabled", "QBIT_NOT_CONFIGURED", 409);
  if (!job.torrentHash) await syncQbitJobs();
  const refreshed = getJob(job.id)!;
  if (!refreshed.torrentHash) throw new AppError("The matching qBittorrent transfer has not appeared yet", "TORRENT_NOT_FOUND", 409);
  const endpoint = action === "pause" ? "stop" : action === "resume" ? "start" : action;
  if (!["stop", "start", "delete"].includes(endpoint)) throw new AppError("Unknown download action", "INVALID_ACTION", 400);
  const body = new URLSearchParams({ hashes: refreshed.torrentHash });
  if (endpoint === "delete") body.set("deleteFiles", String(deleteFiles));
  let response = await qbitRequest(qbit, `/api/v2/torrents/${endpoint}`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  if ((response.status === 404 || response.status === 405) && (endpoint === "stop" || endpoint === "start")) {
    const legacyEndpoint = endpoint === "stop" ? "pause" : "resume";
    response = await qbitRequest(qbit, `/api/v2/torrents/${legacyEndpoint}`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    });
  }
  await responseText(response);
  updateJob(job.id, { status: action === "pause" ? "paused" : action === "resume" ? "downloading" : "removed" });
  addLog("info", "qbittorrent", `${action[0].toUpperCase()}${action.slice(1)} requested for “${job.title}”`);
  return getJob(job.id)!;
}
