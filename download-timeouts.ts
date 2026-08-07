import { addLog, listJobs, updateJob } from "./db";
import { cancelDirectDownload } from "./direct-download";
import { debridJobAction } from "./debrid";
import { qbitJobAction } from "./qbittorrent";
import type { JobRecord } from "./types";

export const DOWNLOAD_ATTEMPT_LIMIT = 3;
export const DOWNLOAD_ATTEMPT_TIMEOUT_MS = 20 * 60 * 1000;

const timedStatuses = new Set([
  "sending",
  "queued",
  "fetching metadata",
  "downloading",
  "downloading to cloud",
  "preparing files",
]);

export async function expireTimedOutDownloads(now = Date.now()) {
  const jobs = listJobs().filter((job) =>
    job.protocol !== "direct" &&
    !job.completedAt &&
    job.progress < 1 &&
    timedStatuses.has(job.status) &&
    now - Date.parse(job.attemptStartedAt || job.createdAt) >= DOWNLOAD_ATTEMPT_TIMEOUT_MS
  );

  for (const job of jobs) await expireJob(job);
}

async function expireJob(job: JobRecord) {
  cancelDirectDownload(job.id);
  let cleanupWarning = "";
  try {
    if (job.clientKind === "realdebrid" || job.clientKind === "torbox") {
      await debridJobAction(job, "remove");
    } else if (job.clientKind === "qbittorrent") {
      await qbitJobAction(job, "delete", true);
    }
  } catch (error) {
    cleanupWarning = error instanceof Error ? error.message : String(error);
    addLog(
      "warning",
      "timeout",
      `Could not remove timed-out remote task for “${job.title}”`,
      cleanupWarning,
      "TIMEOUT_CLEANUP_FAILED",
      "Bookshelf-arr will still continue to the next release. Remove the old task from the download provider manually if it remains there.",
    );
  }

  const finalAttempt = job.attemptNumber >= DOWNLOAD_ATTEMPT_LIMIT;
  const error = finalAttempt
    ? `All ${DOWNLOAD_ATTEMPT_LIMIT} release attempts timed out after 20 minutes each. The final download task was cancelled.${cleanupWarning ? ` Remote cleanup warning: ${cleanupWarning}` : ""}`
    : `Release attempt ${job.attemptNumber} of ${DOWNLOAD_ATTEMPT_LIMIT} did not finish within 20 minutes and was cancelled. Bookshelf-arr will try the next ranked release.${cleanupWarning ? ` Remote cleanup warning: ${cleanupWarning}` : ""}`;
  updateJob(job.id, { status: "failed", error });
  addLog(
    finalAttempt ? "error" : "warning",
    "timeout",
    `${finalAttempt ? "Download attempts exhausted" : `Release attempt ${job.attemptNumber} timed out`} for “${job.title}”`,
    error,
    finalAttempt ? "DOWNLOAD_ATTEMPTS_EXHAUSTED" : "DOWNLOAD_ATTEMPT_TIMEOUT",
    finalAttempt
      ? "All three ranked releases were tried. Run a new search later or choose a different release manually."
      : "Bookshelf-arr cancelled the stalled task and will automatically continue with the next ranked release.",
  );
}
