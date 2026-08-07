import fs from "node:fs";
import path from "node:path";
import { once } from "node:events";
import { addLog, getJob, getSettings, updateJob } from "./db";
import { AppError, fetchWithTimeout } from "./http";
import { renderLibraryPath, safeSegment } from "./organizer";
import { prepareAudiobookFiles } from "./postprocess";
import { finalizeAudiobookCover } from "./covers";

const activeDownloads = new Map<string, AbortController>();

export type CloudFile = { url: string; name: string; size?: number; refreshUrl?: () => Promise<string> };

export function startDirectDownload(jobId: string) {
  if (activeDownloads.has(jobId)) return;
  const controller = new AbortController();
  activeDownloads.set(jobId, controller);
  void runDirectDownload(jobId, controller.signal).finally(() => activeDownloads.delete(jobId));
}

export function cancelDirectDownload(jobId: string) {
  activeDownloads.get(jobId)?.abort();
}

export function isDownloadActive(jobId: string) {
  return activeDownloads.has(jobId);
}

export function startCloudDownload(jobId: string, files: CloudFile[]) {
  if (activeDownloads.has(jobId) || !files.length) return;
  const controller = new AbortController();
  activeDownloads.set(jobId, controller);
  void runCloudDownload(jobId, files, controller.signal).finally(() => activeDownloads.delete(jobId));
}

async function runDirectDownload(jobId: string, signal: AbortSignal) {
  const job = getJob(jobId);
  if (!job) return;
  let target = "";
  let writer: fs.WriteStream | null = null;
  try {
    const settings = getSettings();
    const finalDirectory = renderLibraryPath(settings, job, false);
    fs.mkdirSync(finalDirectory, { recursive: true });
    const sourceUrl = new URL(job.downloadUrl);
    const sourcePath = sourceUrl.searchParams.get("file") || sourceUrl.pathname;
    const rawName = decodeURIComponent(path.posix.basename(sourcePath)) || `${job.title}.zip`;
    const extension = path.extname(rawName).slice(0, 10) || ".download";
    target = path.join(/* turbopackIgnore: true */ finalDirectory, `${safeSegment(path.basename(rawName, extension), job.title)}${extension}`);
    if (fs.existsSync(target)) {
      if (settings.conflictStrategy === "skip") {
        updateJob(jobId, { status: "completed", progress: 1, finalPath: target, completedAt: new Date().toISOString() });
        return;
      }
      if (settings.conflictStrategy === "rename") {
        target = path.join(/* turbopackIgnore: true */ finalDirectory, `${safeSegment(path.basename(rawName, extension), job.title)}-${Date.now()}${extension}`);
      }
    }
    updateJob(jobId, { status: "downloading", finalPath: target });
    const response = await fetchWithTimeout(job.downloadUrl, { signal }, 30000);
    if (!response.ok || !response.body) {
      throw new AppError("The direct download could not be opened", "DIRECT_DOWNLOAD_FAILED", 502, `${response.status} ${response.statusText}`);
    }
    const total = Number(response.headers.get("content-length") || job.size || 0);
    updateJob(jobId, { size: total });
    writer = fs.createWriteStream(target, { flags: settings.conflictStrategy === "replace" ? "w" : "wx" });
    const reader = response.body.getReader();
    let downloaded = 0;
    let lastUpdate = Date.now();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      downloaded += value.byteLength;
      if (!writer.write(Buffer.from(value))) await once(writer, "drain");
      if (Date.now() - lastUpdate > 800) {
        updateJob(jobId, { downloaded, progress: total ? downloaded / total : 0 });
        lastUpdate = Date.now();
      }
    }
    writer.end();
    await once(writer, "finish");
    updateJob(jobId, { status: "processing files", progress: 0.999, finalPath: target });
    await prepareAudiobookFiles(finalDirectory, job.title);
    await finalizeAudiobookCover({ title: job.title, author: job.author, finalPath: finalDirectory });
    updateJob(jobId, {
      status: "completed",
      progress: 1,
      downloaded,
      size: total || downloaded,
      finalPath: finalDirectory,
      completedAt: new Date().toISOString(),
    });
    addLog("info", "direct-download", `Downloaded “${job.title}”`, target);
  } catch (error) {
    writer?.destroy();
    if (signal.aborted) {
      if (target && fs.existsSync(target)) fs.rmSync(target, { force: true });
      addLog("info", "direct-download", `Direct download stopped for “${job.title}”`);
      return;
    }
    const message = error instanceof AppError ? [error.message, error.detail].filter(Boolean).join(" — ") : error instanceof Error ? error.message : String(error);
    updateJob(jobId, { status: "failed", error: message });
    addLog("error", "direct-download", `Direct download failed for “${job.title}”`, message, error instanceof AppError ? error.code : "DIRECT_DOWNLOAD_FAILED", error instanceof AppError ? error.remediation : "Check free space, volume permissions, and the source link, then retry the search.");
  }
}

async function runCloudDownload(jobId: string, files: CloudFile[], signal: AbortSignal) {
  const job = getJob(jobId);
  if (!job) return;
  const created: string[] = [];
  try {
    const settings = getSettings();
    const finalDirectory = renderLibraryPath(settings, job, false);
    fs.mkdirSync(finalDirectory, { recursive: true });
    const declaredTotal = files.reduce((sum, file) => sum + Number(file.size || 0), 0);
    let completedBytes = 0;
    updateJob(jobId, { status: "downloading", progress: 0, size: declaredTotal || job.size, finalPath: finalDirectory, error: "" });

    for (const [index, file] of files.entries()) {
      if (signal.aborted) throw new DOMException("Aborted", "AbortError");
      const response = await openCloudFile(file, signal);
      const headerName = response.headers.get("content-disposition")?.match(/filename\*?=(?:UTF-8'')?["']?([^"';]+)/i)?.[1];
      const urlName = path.posix.basename(new URL(response.url || file.url).pathname);
      const rawName = decodeURIComponent(headerName || file.name || urlName || `part-${index + 1}.download`);
      const extension = path.extname(rawName).slice(0, 12) || ".download";
      let target = path.join(/* turbopackIgnore: true */ finalDirectory, `${safeSegment(path.basename(rawName, extension), `part-${index + 1}`)}${extension}`);
      if (fs.existsSync(target)) {
        if (settings.conflictStrategy === "skip") {
          completedBytes += Number(file.size || 0);
          continue;
        }
        if (settings.conflictStrategy === "rename") {
          target = path.join(/* turbopackIgnore: true */ finalDirectory, `${safeSegment(path.basename(rawName, extension))}-${Date.now()}-${index + 1}${extension}`);
        }
      }
      created.push(target);
      const writer = fs.createWriteStream(target, { flags: settings.conflictStrategy === "replace" ? "w" : "wx" });
      const reader = response.body!.getReader();
      const fileTotal = Number(response.headers.get("content-length") || file.size || 0);
      let currentBytes = 0;
      let lastUpdate = Date.now();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          currentBytes += value.byteLength;
          if (!writer.write(Buffer.from(value))) await once(writer, "drain");
          if (Date.now() - lastUpdate > 800) {
            const effectiveTotal = declaredTotal || Math.max(job.size, completedBytes + fileTotal);
            updateJob(jobId, {
              downloaded: completedBytes + currentBytes,
              progress: effectiveTotal ? Math.min(0.999, (completedBytes + currentBytes) / effectiveTotal) : 0,
              size: effectiveTotal,
            });
            lastUpdate = Date.now();
          }
        }
        writer.end();
        await once(writer, "finish");
      } catch (error) {
        writer.destroy();
        throw error;
      }
      completedBytes += currentBytes;
    }
    updateJob(jobId, { status: "processing files", progress: 0.999, finalPath: finalDirectory });
    await prepareAudiobookFiles(finalDirectory, job.title);
    await finalizeAudiobookCover({ title: job.title, author: job.author, finalPath: finalDirectory });
    updateJob(jobId, {
      status: "completed", progress: 1, downloaded: completedBytes,
      size: declaredTotal || completedBytes || job.size, finalPath: finalDirectory,
      completedAt: new Date().toISOString(),
    });
    addLog("info", job.clientKind || "cloud-download", `Downloaded “${job.title}” to the audiobook library`, finalDirectory);
  } catch (error) {
    if (signal.aborted || (error instanceof Error && error.name === "AbortError")) {
      for (const target of created) if (fs.existsSync(target)) fs.rmSync(target, { force: true });
      updateJob(jobId, { status: "removed", error: "" });
      addLog("info", "cloud-download", `Cloud download stopped for “${job.title}”`);
      return;
    }
    const message = error instanceof AppError ? [error.message, error.detail].filter(Boolean).join(" — ") : error instanceof Error ? error.message : String(error);
    updateJob(jobId, { status: "failed", error: message });
    addLog("error", job.clientKind || "cloud-download", `Cloud download failed for “${job.title}”`, message, error instanceof AppError ? error.code : "CLOUD_DOWNLOAD_FAILED", error instanceof AppError ? error.remediation : "Check the debrid account, free space, and audiobook volume permissions, then retry.");
  }
}

async function openCloudFile(file: CloudFile, signal: AbortSignal) {
  let url = file.url;
  let lastDetail = "";
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const response = await fetchWithTimeout(url, {
        signal,
        headers: { Accept: "application/octet-stream,*/*", "User-Agent": "Bookshelf-arr/1.3" },
        redirect: "follow",
      }, 30000);
      if (response.ok && response.body) return response;
      const detail = summarizeResponse(await response.text().catch(() => ""));
      lastDetail = `Attempt ${attempt}: HTTP ${response.status} ${response.statusText}${detail ? ` — ${detail}` : ""}`;
    } catch (error) {
      if (signal.aborted) throw error;
      lastDetail = `Attempt ${attempt}: ${error instanceof Error ? error.message : String(error)}`;
    }
    if (attempt < 3) {
      if (file.refreshUrl) {
        try { url = await file.refreshUrl(); } catch (error) { lastDetail += `; link refresh failed: ${error instanceof Error ? error.message : String(error)}`; }
      }
      await new Promise((resolve) => setTimeout(resolve, attempt * 1500));
    }
  }
  throw new AppError("The cloud download could not be opened after three attempts", "CLOUD_DOWNLOAD_FAILED", 502, lastDetail, "Bookshelf-arr renewed the cloud link and retried it. Check the debrid service status, account limits, and the Activity log.");
}

function summarizeResponse(value: string) {
  return value
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&#\d+;/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 260);
}
