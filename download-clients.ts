import { addLog, listJobs, updateJob } from "./db";
import { syncDebridJobs } from "./debrid";
import { sendDiscordCompletionNotifications } from "./discord-notifications";
import { AppError } from "./http";
import { attemptAutomaticFallbacks } from "./fallback";
import { audiobookProcessingNeeded, prepareAudiobookFiles } from "./postprocess";
import { syncQbitJobs } from "./qbittorrent";
import { expireTimedOutDownloads } from "./download-timeouts";
import { finalizeAudiobookCover } from "./covers";

const repairedJobs = new Set<string>();

export async function syncDownloadJobs() {
  await Promise.all([syncQbitJobs(), syncDebridJobs()]);
  for (const job of listJobs().filter((item) => item.completedAt && item.finalPath && !repairedJobs.has(item.id))) {
    repairedJobs.add(job.id);
    try {
      if (audiobookProcessingNeeded(job.finalPath)) {
        updateJob(job.id, { status: "processing files", progress: 0.999 });
        await prepareAudiobookFiles(job.finalPath, job.title);
        updateJob(job.id, { status: job.clientKind === "qbittorrent" ? "seeding" : "completed", progress: 1, error: "" });
        addLog("info", "post-processing", `Prepared existing download “${job.title}” for Audiobookshelf`, job.finalPath);
      }
      await finalizeAudiobookCover(job);
    } catch (error) {
      const detail = error instanceof AppError ? [error.message, error.detail].filter(Boolean).join(" — ") : error instanceof Error ? error.message : String(error);
      updateJob(job.id, { status: "post-processing failed", error: detail });
      addLog("error", "post-processing", `Could not prepare existing download “${job.title}”`, detail, error instanceof AppError ? error.code : "POSTPROCESS_FAILED", error instanceof AppError ? error.remediation : "Check the archive and audiobook path.");
    }
  }
  await expireTimedOutDownloads();
  await attemptAutomaticFallbacks();
  await sendDiscordCompletionNotifications();
  return listJobs();
}
