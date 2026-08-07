import { addLog, getJob, getSettings, listJobs, listProviders, moveDiscordNotification, updateJob } from "./db";
import { grabRelease, type DownloadClientKind } from "./grab";
import { sendDiscordFallbackNotice } from "./discord-notifications";
import { searchAll } from "./search";
import type { JobRecord, ProviderSecretRecord } from "./types";
import { DOWNLOAD_ATTEMPT_LIMIT } from "./download-timeouts";

const processing = new Set<string>();

export async function attemptAutomaticFallbacks() {
  const jobs = listJobs().filter((job) => ["failed", "post-processing failed"].includes(job.status) && job.protocol !== "direct" && job.fallbackClients.length > 0 && !processing.has(job.id));
  for (const job of jobs) {
    processing.add(job.id);
    try {
      await fallbackJob(job);
    } catch (error) {
      addLog("error", "fallback", `Automatic fallback could not continue for “${job.title}”`, error instanceof Error ? error.message : String(error), "FALLBACK_FAILED", "Check Prowlarr and download-client connections. Bookshelf-arr will preserve the failed job and notify Discord.");
    } finally {
      processing.delete(job.id);
    }
  }
}

async function fallbackJob(job: JobRecord) {
  if (job.attemptNumber >= DOWNLOAD_ATTEMPT_LIMIT || job.fallbackReleases.length >= DOWNLOAD_ATTEMPT_LIMIT) {
    supersedeIntermediateFailures(job.rootJobId || job.id, job.id);
    return;
  }
  const providers = listProviders(true) as ProviderSecretRecord[];
  const configuredOrder = getSettings().downloadClientOrder as DownloadClientKind[];
  const clientOrder = [...configuredOrder, "realdebrid", "torbox", "qbittorrent"].filter((kind, index, values) => values.indexOf(kind) === index) as DownloadClientKind[];
  const enabledClients = new Set(providers.filter((provider) => provider.enabled && clientOrder.includes(provider.kind as DownloadClientKind)).map((provider) => provider.kind));
  const attempted = new Set(job.fallbackClients.length ? job.fallbackClients : [job.clientKind].filter(Boolean));
  const nextClient = clientOrder.find((kind) => enabledClients.has(kind) && !attempted.has(kind))
    || clientOrder.find((kind) => enabledClients.has(kind));
  if (!nextClient) {
    supersedeIntermediateFailures(job.rootJobId || job.id, job.id);
    return;
  }

  const sourceIds = providers.filter((provider) => provider.enabled && ["prowlarr", "torznab", "newznab"].includes(provider.kind)).map((provider) => provider.id);
  if (!sourceIds.length) {
    updateJob(job.id, { fallbackClients: [...new Set([...attempted, ...clientOrder])], error: `${job.error} — Automatic fallback could not search because no Prowlarr or Torznab source is enabled.` });
    return;
  }

  addLog("warning", "fallback", `Trying “${job.title}” with ${clientName(nextClient)}`, `Previous route: ${clientName(job.clientKind || "realdebrid")}. Searching for a matching torrent.`);
  const settings = getSettings();
  const search = await searchAll({ query: job.title, author: job.author, quality: settings.quality, providerIds: sourceIds });
  const candidates = search.releases.filter((release) =>
    release.protocol === "torrent" && release.accepted && release.downloadUrl && !job.fallbackReleases.includes(release.id)
  );
  const chosen = candidates[0];
  if (!chosen) {
    updateJob(job.id, { fallbackClients: [], error: `${job.error} — No additional acceptable ranked release was available for attempt ${job.attemptNumber + 1}.` });
    addLog("error", "fallback", `No additional release was available for “${job.title}”`, "The automatic three-release sequence stopped because search returned no untried acceptable result.", "NO_FALLBACK_RELEASE", "Try a broader search or lower the quality filters, then choose another release.");
    return;
  }

  const cyclingClient = attempted.has(nextClient);
  try {
    const replacement = await grabRelease({
      result: chosen,
      book: { title: job.title, author: job.author, series: job.series, year: job.year },
      fallback: {
        rootJobId: job.rootJobId || job.id,
        clients: [...attempted],
        releases: job.fallbackReleases,
        attemptNumber: job.attemptNumber + 1,
      },
    }, nextClient);
    const channelId = moveDiscordNotification(job.id, replacement.id);
    updateJob(job.id, {
      status: "superseded",
      fallbackClients: [...attempted, nextClient],
      fallbackReleases: [...new Set([...job.fallbackReleases, chosen.id])],
      error: `${job.error} — Automatically continued with ${clientName(nextClient)} using “${chosen.title}”.`,
    });
    supersedeIntermediateFailures(job.rootJobId || job.id, replacement.id);
    addLog("info", "fallback", `Fallback started for “${job.title}”`, `${clientName(nextClient)} · ${chosen.source} · ${chosen.title}`);
    if (channelId) await sendDiscordFallbackNotice(channelId, job.title, job.author, clientName(job.clientKind || "realdebrid"), clientName(nextClient));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    updateJob(job.id, {
      fallbackClients: cyclingClient ? [] : [...attempted, nextClient],
      error: `${job.error} — ${clientName(nextClient)} fallback could not start: ${detail}`,
    });
    addLog("warning", "fallback", `${clientName(nextClient)} fallback could not start for “${job.title}”`, detail, "FALLBACK_START_FAILED", "Bookshelf-arr will try the next enabled delivery route on the following refresh.");
    if (cyclingClient) return;
    const refreshed = getJob(job.id);
    if (refreshed) await fallbackJob(refreshed);
  }
}

function supersedeIntermediateFailures(rootJobId: string, keepId: string) {
  for (const item of listJobs().filter((candidate) => candidate.rootJobId === rootJobId && candidate.id !== keepId && ["failed", "post-processing failed"].includes(candidate.status))) {
    updateJob(item.id, { status: "superseded" });
  }
}

function clientName(kind: string) {
  return kind === "realdebrid" ? "Real-Debrid" : kind === "torbox" ? "TorBox" : "qBittorrent";
}
