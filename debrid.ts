import { addLog, getJob, getProvider, listJobs, listProviders, updateJob } from "./db";
import { isDownloadActive, startCloudDownload } from "./direct-download";
import { AppError, fetchWithTimeout, responseText } from "./http";
import { loadTorrentRelease } from "./releases";
import type { JobRecord, ProviderSecretRecord } from "./types";

type JsonObject = Record<string, unknown>;
type TorBoxResponse = { success?: boolean; detail?: string; error?: string; data?: unknown };

export function enabledDebrid(kind: "realdebrid" | "torbox") {
  return (listProviders(true) as ProviderSecretRecord[]).find((provider) => provider.kind === kind && provider.enabled) || null;
}

function bearer(provider: ProviderSecretRecord) {
  if (!provider.apiKey) throw new AppError(`${provider.name} API token is required`, "MISSING_DEBRID_TOKEN", 400);
  return { Authorization: `Bearer ${provider.apiKey}`, Accept: "application/json" };
}

async function jsonResponse(response: Response): Promise<JsonObject> {
  return JSON.parse(await responseText(response)) as JsonObject;
}

async function torBoxResponse(response: Response) {
  const payload = JSON.parse(await responseText(response)) as TorBoxResponse;
  if (payload.success === false) {
    throw new AppError(payload.detail || "TorBox rejected the request", String(payload.error || "TORBOX_REQUEST_FAILED"), 502);
  }
  return payload;
}

export async function testRealDebrid(provider: ProviderSecretRecord) {
  const payload = await jsonResponse(await fetchWithTimeout(`${provider.baseUrl}/user`, { headers: bearer(provider) }));
  return {
    account: payload.username || payload.email || "Authenticated account",
    premium: Number(payload.premium || 0) > 0,
    premiumExpiresAt: payload.expiration || "",
    connection: "Authenticated and ready to receive torrents",
  };
}

export async function testTorBox(provider: ProviderSecretRecord) {
  const payload = await torBoxResponse(await fetchWithTimeout(`${provider.baseUrl}/user/me`, { headers: bearer(provider) }));
  const user = (payload.data || {}) as JsonObject;
  return {
    account: user.email || user.username || "Authenticated account",
    plan: user.plan || user.plan_name || "Active",
    customer: user.customer || user.id || "",
    connection: "Authenticated and ready to receive torrents",
  };
}

export async function addDebridTorrent(
  client: ProviderSecretRecord,
  job: JobRecord,
  releaseProvider: ProviderSecretRecord,
  releaseUrl = job.downloadUrl,
) {
  if (job.protocol === "usenet") {
    if (client.kind !== "torbox") throw new AppError("This Usenet result requires TorBox", "USENET_CLIENT_REQUIRED", 409);
    return addTorBoxUsenet(client, job, releaseProvider, releaseUrl);
  }
  return client.kind === "realdebrid"
    ? addRealDebridTorrent(client, job, releaseProvider, releaseUrl)
    : addTorBoxTorrent(client, job, releaseProvider, releaseUrl);
}

async function addTorBoxUsenet(client: ProviderSecretRecord, job: JobRecord, releaseProvider: ProviderSecretRecord, releaseUrl: string) {
  const release = await loadTorrentRelease(releaseProvider, releaseUrl);
  if (release.magnet || !release.bytes) throw new AppError("The indexer did not return an NZB file", "INVALID_NZB", 502);
  const form = new FormData();
  form.set("file", new Blob([release.bytes], { type: "application/x-nzb" }), `${job.id}.nzb`);
  form.set("name", job.releaseTitle.slice(0, 190));
  form.set("post_processing", "3");
  form.set("as_queued", "true");
  const payload = await torBoxResponse(await fetchWithTimeout(`${client.baseUrl}/usenet/createusenetdownload`, {
    method: "POST", headers: bearer(client), body: form,
  }, 30000));
  const data = payload.data;
  const object = data && typeof data === "object" ? data as JsonObject : {};
  const itemId = String(object.usenet_id || object.id || data || "");
  if (!itemId || itemId === "[object Object]") throw new AppError("TorBox did not return a Usenet download ID", "TORBOX_USENET_ID_MISSING", 502, JSON.stringify(payload).slice(0, 600));
  updateJob(job.id, { clientId: client.id, clientKind: "torbox", clientItemId: itemId, status: "queued", remoteData: { usenet: true } });
  addLog("info", "torbox", `Sent “${job.title}” to TorBox Usenet`, `Remote Usenet item: ${itemId}`);
  return getJob(job.id)!;
}

async function addRealDebridTorrent(client: ProviderSecretRecord, job: JobRecord, releaseProvider: ProviderSecretRecord, releaseUrl: string) {
  const release = await loadTorrentRelease(releaseProvider, releaseUrl);
  let response: Response;
  if (release.magnet) {
    response = await fetchWithTimeout(`${client.baseUrl}/torrents/addMagnet`, {
      method: "POST", headers: { ...bearer(client), "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ magnet: release.magnet }),
    }, 30000);
  } else {
    response = await fetchWithTimeout(`${client.baseUrl}/torrents/addTorrent`, {
      method: "PUT", headers: { ...bearer(client), "Content-Type": release.contentType || "application/x-bittorrent" },
      body: release.bytes,
    }, 30000);
  }
  const created = await jsonResponse(response);
  const itemId = String(created.id || "");
  if (!itemId) throw new AppError("Real-Debrid did not return a torrent ID", "REALDEBRID_ID_MISSING", 502, JSON.stringify(created).slice(0, 600));
  await responseText(await fetchWithTimeout(`${client.baseUrl}/torrents/selectFiles/${encodeURIComponent(itemId)}`, {
    method: "POST", headers: { ...bearer(client), "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ files: "all" }),
  }));
  updateJob(job.id, { clientId: client.id, clientKind: "realdebrid", clientItemId: itemId, status: "queued", remoteData: { uri: created.uri || "" } });
  addLog("info", "realdebrid", `Sent “${job.title}” to Real-Debrid`, `Remote torrent: ${itemId}`);
  return getJob(job.id)!;
}

async function addTorBoxTorrent(client: ProviderSecretRecord, job: JobRecord, releaseProvider: ProviderSecretRecord, releaseUrl: string) {
  const release = await loadTorrentRelease(releaseProvider, releaseUrl);
  const form = new FormData();
  if (release.magnet) form.set("magnet", release.magnet);
  else form.set("file", new Blob([release.bytes!], { type: release.contentType }), `${job.id}.torrent`);
  form.set("name", job.releaseTitle.slice(0, 190));
  form.set("seed", "1");
  form.set("allow_zip", "true");
  const payload = await torBoxResponse(await fetchWithTimeout(`${client.baseUrl}/torrents/createtorrent`, {
    method: "POST", headers: bearer(client), body: form,
  }, 30000));
  const data = payload.data;
  const object = data && typeof data === "object" ? data as JsonObject : {};
  const itemId = String(object.torrent_id || object.id || data || "");
  if (!itemId || itemId === "[object Object]") {
    throw new AppError("TorBox did not return a torrent ID", "TORBOX_ID_MISSING", 502, JSON.stringify(payload).slice(0, 600));
  }
  updateJob(job.id, { clientId: client.id, clientKind: "torbox", clientItemId: itemId, status: "queued", remoteData: { hash: object.hash || "" } });
  addLog("info", "torbox", `Sent “${job.title}” to TorBox`, `Remote torrent: ${itemId}`);
  return getJob(job.id)!;
}

export async function syncDebridJobs() {
  const jobs = listJobs().filter((job) => ["realdebrid", "torbox"].includes(job.clientKind) && !["completed", "removed", "failed", "post-processing failed", "superseded"].includes(job.status));
  await Promise.all(jobs.map(async (job) => {
    const client = getProvider(job.clientId, true) as ProviderSecretRecord | null;
    if (!client || !client.enabled) return;
    try {
      if (job.clientKind === "realdebrid") await syncRealDebridJob(client, job);
      else await syncTorBoxJob(client, job);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      addLog("warning", job.clientKind, `Could not refresh “${job.title}”`, message, "DEBRID_SYNC_FAILED", `Run the ${client.name} connection test and check the account dashboard.`);
    }
  }));
  return listJobs();
}

async function syncRealDebridJob(client: ProviderSecretRecord, job: JobRecord) {
  const info = await jsonResponse(await fetchWithTimeout(`${client.baseUrl}/torrents/info/${encodeURIComponent(job.clientItemId)}`, { headers: bearer(client) }));
  const remoteStatus = String(info.status || "queued");
  const failed = /magnet_error|error|virus|dead/i.test(remoteStatus);
  if (failed) {
    updateJob(job.id, { status: "failed", error: `Real-Debrid reported: ${remoteStatus}`, remoteData: info });
    return;
  }
  const progress = Math.max(0, Math.min(1, Number(info.progress || 0) / 100));
  const downloaded = Number(info.bytes || info.original_bytes || 0) * progress;
  updateJob(job.id, {
    status: remoteStatus === "downloaded" ? "preparing files" : mapDebridStatus(remoteStatus),
    progress, downloadSpeed: Number(info.speed || 0), size: Number(info.bytes || info.original_bytes || job.size),
    downloaded, remoteData: info,
  });
  if (remoteStatus !== "downloaded") return;
  if (isDownloadActive(job.id)) return;
  const links = Array.isArray(info.links) ? info.links.map(String) : [];
  const files = Array.isArray(info.files) ? info.files as JsonObject[] : [];
  const cloudFiles = await Promise.all(links.map(async (link, index) => {
    const unrestricted = await unrestrictRealDebrid(client, link);
    const selected = files.filter((file) => Number(file.selected || 0) === 1)[index];
    return {
      url: String(unrestricted.download || link),
      name: String(unrestricted.filename || selected?.path || `${job.title}-${index + 1}.download`).split("/").pop()!,
      size: Number(unrestricted.filesize || selected?.bytes || 0),
      refreshUrl: async () => String((await unrestrictRealDebrid(client, link)).download || link),
    };
  }));
  if (!cloudFiles.length) throw new AppError("Real-Debrid finished the torrent but returned no downloadable files", "REALDEBRID_LINKS_MISSING", 502);
  startCloudDownload(job.id, cloudFiles);
}

async function syncTorBoxJob(client: ProviderSecretRecord, job: JobRecord) {
  const namespace = job.protocol === "usenet" ? "usenet" : "torrents";
  const url = new URL(`${client.baseUrl}/${namespace}/mylist`);
  url.searchParams.set("bypass_cache", "true");
  url.searchParams.set("id", job.clientItemId);
  const payload = await torBoxResponse(await fetchWithTimeout(url.toString(), { headers: bearer(client) }));
  const info = (Array.isArray(payload.data) ? payload.data[0] : payload.data) as JsonObject | undefined;
  if (!info) throw new AppError("TorBox no longer lists this torrent", "TORBOX_ITEM_MISSING", 404);
  const remoteStatus = String(info.download_state || info.status || "queued");
  const rawProgress = Number(info.progress || 0);
  const progress = Math.max(0, Math.min(1, rawProgress > 1 ? rawProgress / 100 : rawProgress));
  const ready = info.download_finished === true || /cached|uploading/i.test(remoteStatus) || (remoteStatus === "completed" && progress >= 0.9999);
  const failed = /error|failed|dead/i.test(remoteStatus);
  if (failed) {
    updateJob(job.id, { status: "failed", error: `TorBox reported: ${remoteStatus}`, remoteData: info });
    return;
  }
  updateJob(job.id, {
    status: ready ? "preparing files" : mapDebridStatus(remoteStatus),
    progress, downloadSpeed: Number(info.download_speed || info.dlspeed || 0), uploadSpeed: Number(info.upload_speed || info.upspeed || 0),
    size: Number(info.total_size || info.size || job.size), downloaded: Number(info.downloaded || 0), remoteData: info,
  });
  if (!ready || isDownloadActive(job.id)) return;
  const link = await torBoxDownloadLink(client, job);
  if (!link) throw new AppError("TorBox did not return a download link", "TORBOX_LINK_MISSING", 502);
  startCloudDownload(job.id, [{
    url: link,
    name: `${job.title}.zip`,
    size: Number(info.total_size || info.size || 0),
    refreshUrl: () => torBoxDownloadLink(client, job),
  }]);
}

async function unrestrictRealDebrid(client: ProviderSecretRecord, link: string) {
  return jsonResponse(await fetchWithTimeout(`${client.baseUrl}/unrestrict/link`, {
    method: "POST", headers: { ...bearer(client), "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ link }),
  }));
}

async function torBoxDownloadLink(client: ProviderSecretRecord, job: JobRecord) {
  const namespace = job.protocol === "usenet" ? "usenet" : "torrents";
  const download = new URL(`${client.baseUrl}/${namespace}/requestdl`);
  download.searchParams.set("token", client.apiKey);
  download.searchParams.set(job.protocol === "usenet" ? "usenet_id" : "torrent_id", job.clientItemId);
  download.searchParams.set("zip_link", "true");
  const linkPayload = await torBoxResponse(await fetchWithTimeout(download.toString(), { headers: bearer(client) }));
  return typeof linkPayload.data === "string" ? linkPayload.data : String((linkPayload.data as JsonObject | undefined)?.url || "");
}

function mapDebridStatus(status: string) {
  if (/paused|stopped/i.test(status)) return "paused";
  if (/magnet|meta|waiting_files_selection/i.test(status)) return "fetching metadata";
  if (/download|compress|upload/i.test(status)) return "downloading to cloud";
  return "queued";
}

export async function debridJobAction(job: JobRecord, action: string) {
  const client = getProvider(job.clientId, true) as ProviderSecretRecord | null;
  if (!client || !client.enabled) throw new AppError("The download client is disabled or missing", "CLIENT_DISABLED", 409);
  if (action === "remove") {
    if (job.clientKind === "realdebrid") {
      await responseText(await fetchWithTimeout(`${client.baseUrl}/torrents/delete/${encodeURIComponent(job.clientItemId)}`, { method: "DELETE", headers: bearer(client) }));
    } else {
      await torBoxResponse(await fetchWithTimeout(`${client.baseUrl}/torrents/controltorrent`, {
        method: "POST", headers: { ...bearer(client), "Content-Type": "application/json" },
        body: JSON.stringify({ torrent_id: Number(job.clientItemId) || job.clientItemId, operation: "delete", all: false }),
      }));
    }
    updateJob(job.id, { status: "removed" });
    addLog("info", job.clientKind, `Removed “${job.title}” from ${client.name}`);
    return getJob(job.id)!;
  }
  if (action === "resume" && job.clientKind === "torbox") {
    await torBoxResponse(await fetchWithTimeout(`${client.baseUrl}/torrents/controltorrent`, {
      method: "POST", headers: { ...bearer(client), "Content-Type": "application/json" },
      body: JSON.stringify({ torrent_id: Number(job.clientItemId) || job.clientItemId, operation: "resume", all: false }),
    }));
    return updateJob(job.id, { status: "queued" })!;
  }
  throw new AppError(`${client.name} does not support that transfer action`, "ACTION_NOT_SUPPORTED", 409, "", "Remove the item or use the provider's own dashboard for advanced controls.");
}
