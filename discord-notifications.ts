import { addLog, getJob, listPendingDiscordNotifications, listProviders, markDiscordNotificationSent } from "./db";
import { fetchWithTimeout, responseText } from "./http";
import type { ProviderSecretRecord } from "./types";

let sending = false;

export async function sendDiscordFallbackNotice(channelId: string, title: string, author: string, previousClient: string, nextClient: string) {
  const provider = (listProviders(true) as ProviderSecretRecord[]).find((item) => item.kind === "discord" && item.enabled);
  if (!provider?.apiKey || !channelId) return;
  const label = author ? `${title} by ${author}` : title;
  try {
    const response = await fetchWithTimeout(`${provider.baseUrl}/channels/${encodeURIComponent(channelId)}/messages`, {
      method: "POST",
      headers: { Authorization: `Bot ${provider.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ content: `⚠️ **${label}** could not be delivered through **${previousClient}**. Bookshelf-arr is automatically trying **${nextClient}** with a matching release.` }),
    }, 15000);
    await responseText(response);
  } catch (error) {
    addLog("warning", "discord", `Could not send fallback notice for “${title}”`, error instanceof Error ? error.message : String(error), "DISCORD_FALLBACK_NOTICE_FAILED", "Check that the bot can send messages in the configured channel.");
  }
}

export async function sendDiscordCompletionNotifications() {
  if (sending) return;
  const provider = (listProviders(true) as ProviderSecretRecord[]).find((item) => item.kind === "discord" && item.enabled);
  if (!provider?.apiKey) return;
  sending = true;
  try {
    for (const notification of listPendingDiscordNotifications()) {
      const job = getJob(notification.jobId);
      if (!job) continue;
      const completed = Boolean(job.completedAt) || ["completed", "seeding"].includes(job.status);
      const failed = ["failed", "post-processing failed"].includes(job.status);
      if (!completed && !failed) continue;
      const label = job.author ? `${job.title} by ${job.author}` : job.title;
      try {
        const stage = failureStage(job.error, job.status);
        const content = completed
          ? `✅ **${label}** has finished downloading and is ready in Audiobookshelf.`
          : `❌ **${label}** failed while ${stage}.\n**Bookshelf-arr reported:** ${String(job.error || "The process stopped unexpectedly.").slice(0, 1200)}\nCheck Bookshelf-arr’s Downloads or Activity page, then choose another release if needed.`;
        const response = await fetchWithTimeout(`${provider.baseUrl}/channels/${encodeURIComponent(notification.channelId)}/messages`, {
          method: "POST",
          headers: { Authorization: `Bot ${provider.apiKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({ content }),
        }, 15000);
        await responseText(response);
        markDiscordNotificationSent(job.id);
        addLog("info", "discord", `Sent ${completed ? "completion" : "failure"} notice for “${job.title}”`, `Channel ${notification.channelId}`);
      } catch (error) {
        addLog("warning", "discord", `Could not send completion notice for “${job.title}”`, error instanceof Error ? error.message : String(error), "DISCORD_NOTICE_FAILED", "Check that the bot can send messages in the configured channel.");
      }
    }
  } finally {
    sending = false;
  }
}

function failureStage(error: string, status: string) {
  const value = `${status} ${error}`.toLowerCase();
  if (/archive|unpack|extract/.test(value)) return "extracting the audiobook archive";
  if (/convert|ffmpeg|audio file/.test(value)) return "converting the audiobook files";
  if (/cloud download|download link|could not be opened/.test(value)) return "downloading the completed files from the cloud service";
  if (/torrent|magnet|metadata|seed/.test(value)) return "sending or retrieving the release";
  return "processing the download";
}
