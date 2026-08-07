import { createJob, getProvider, getSettings, listProviders, queueDiscordNotification, updateJob } from "./db";
import { addDebridTorrent, enabledDebrid } from "./debrid";
import { startDirectDownload } from "./direct-download";
import { AppError } from "./http";
import { renderLibraryPath } from "./organizer";
import { addTorrent, enabledQbit } from "./qbittorrent";
import { getProtectedDownloadLink } from "./search";
import type { ProviderSecretRecord, SearchResult } from "./types";

export type DownloadClientKind = "qbittorrent" | "realdebrid" | "torbox";

export async function grabRelease(payload: Record<string, unknown>, clientOverride?: DownloadClientKind) {
  const result = payload.result as SearchResult | undefined;
  if (!result?.downloadUrl || !result.providerId) throw new AppError("The selected release is incomplete", "INVALID_RELEASE", 400);
  const provider = getProvider(result.providerId, true) as ProviderSecretRecord | null;
  if (!provider || !provider.enabled) throw new AppError("The release source is disabled or missing", "SOURCE_DISABLED", 409);
  const protectedSource = ["prowlarr", "torznab", "newznab"].includes(provider.kind);
  const releaseUrl = protectedSource ? getProtectedDownloadLink(result.id) : result.downloadUrl;
  if (!releaseUrl) throw new AppError("This indexer result has expired", "INDEXER_RESULT_EXPIRED", 409, "Protected download links are held only in memory.", "Search again, then choose the release once more.");
  const book = (payload.book || {}) as Record<string, unknown>;
  const id = crypto.randomUUID();
  const settings = getSettings();
  const title = String(book.title || result.title).trim();
  const author = String(book.author || result.author || "").trim();
  const chosen = result.protocol === "usenet" ? enabledDebrid("torbox") : result.protocol === "torrent" ? selectClient(clientOverride, settings.downloadClientOrder) : null;
  const fallback = (payload.fallback || {}) as { rootJobId?: string; clients?: string[]; releases?: string[]; attemptNumber?: number };
  const fallbackClients = [...new Set([...(Array.isArray(fallback.clients) ? fallback.clients.map(String) : []), ...(chosen?.kind ? [chosen.kind] : [])])];
  const fallbackReleases = [...new Set([...(Array.isArray(fallback.releases) ? fallback.releases.map(String) : []), result.id])];
  const forQbit = chosen?.kind === "qbittorrent";
  const job = createJob({
    id, title, author, series: String(book.series || ""), year: String(book.year || ""),
    releaseTitle: result.title, providerId: provider.id, providerName: result.source, protocol: result.protocol,
    // Do not persist Prowlarr's API-key-bearing proxy URL in the app database.
    downloadUrl: protectedSource ? "" : result.downloadUrl, infoUrl: result.infoUrl, qbitTag: `bookshelf-arr-${id.slice(0, 8)}`,
    clientId: chosen?.id || "", clientKind: chosen?.kind as DownloadClientKind | undefined,
    status: "sending", progress: 0, size: result.size || 0,
    rootJobId: fallback.rootJobId || id, fallbackClients, fallbackReleases,
    attemptNumber: Math.max(1, Number(fallback.attemptNumber || 1)), attemptStartedAt: new Date().toISOString(),
    savePath: forQbit ? settings.qbitStagingPath : settings.stagingPath,
    finalPath: renderLibraryPath(settings, { title, author, series: String(book.series || ""), year: String(book.year || "") }, forQbit),
  });
  const discordProvider = listProviders().find((item) => item.kind === "discord" && item.enabled);
  const defaultDiscordChannel = String(discordProvider?.settings.channelId || "");
  if (defaultDiscordChannel) queueDiscordNotification(job.id, defaultDiscordChannel);
  if (result.protocol === "direct") {
    startDirectDownload(job.id);
    return job;
  }
  if (!chosen) {
    updateJob(job.id, { status: "failed", error: result.protocol === "usenet" ? "TorBox is required for this Usenet result" : "No torrent download client is configured" });
    throw result.protocol === "usenet"
      ? new AppError("TorBox is required for Newznab results", "USENET_CLIENT_REQUIRED", 409, "", "Connect and enable TorBox, then select the Newznab result again. TorBox Usenet requires an eligible plan.")
      : new AppError("Connect a torrent download client first", "DOWNLOAD_CLIENT_REQUIRED", 409, "", "Add qBittorrent, Real-Debrid, or TorBox in Sources, test it, then try again.");
  }
  try {
    if (chosen.kind === "qbittorrent") {
      await addTorrent(chosen, job, provider, releaseUrl);
      return updateJob(job.id, { status: "queued", clientId: chosen.id, clientKind: "qbittorrent" })!;
    }
    return await addDebridTorrent(chosen, job, provider, releaseUrl);
  } catch (error) {
    const failed = updateJob(job.id, { status: "failed", error: error instanceof Error ? error.message : String(error) })!;
    // A first-route failure is still an accepted download request: the regular
    // job refresh immediately advances it through the user's remaining routes.
    // Explicit fallback attempts throw so fallback.ts can continue synchronously.
    if (!clientOverride && fallbackClients.length > 0) return failed;
    throw error;
  }
}

function selectClient(override: DownloadClientKind | undefined, order: DownloadClientKind[]) {
  const clients = {
    qbittorrent: enabledQbit(),
    realdebrid: enabledDebrid("realdebrid"),
    torbox: enabledDebrid("torbox"),
  };
  if (override) {
    const exact = clients[override];
    if (!exact) throw new AppError(`${clientName(override)} is selected but not enabled`, "PREFERRED_CLIENT_MISSING", 409, "", `Open Sources and enable ${clientName(override)}, then try again.`);
    return exact;
  }
  const completeOrder = ([...order, "realdebrid", "torbox", "qbittorrent"] as DownloadClientKind[]).filter((kind, index, values) => values.indexOf(kind) === index);
  return completeOrder.map((kind) => clients[kind]).find(Boolean) || null;
}

function clientName(kind: DownloadClientKind) {
  return kind === "qbittorrent" ? "qBittorrent" : kind === "realdebrid" ? "Real-Debrid" : "TorBox";
}
