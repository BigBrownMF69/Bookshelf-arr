import fs from "node:fs";
import { NextRequest, NextResponse } from "next/server";
import {
  addLog,
  clearLogs,
  deleteJob,
  deleteProvider,
  getJob,
  getSettings,
  listJobs,
  listLogs,
  listProviders,
  saveProvider,
  saveSettings,
  updateJob,
} from "@/lib/db";
import { cancelDirectDownload, startDirectDownload } from "@/lib/direct-download";
import { debridJobAction } from "@/lib/debrid";
import { syncDownloadJobs } from "@/lib/download-clients";
import { ensureDiscordBot } from "@/lib/discord";
import { grabRelease } from "@/lib/grab";
import { AppError } from "@/lib/http";
import { testProvider } from "@/lib/providers";
import { qbitJobAction } from "@/lib/qbittorrent";
import { scanMissingAudiobookCovers } from "@/lib/covers";
import { searchAll, searchMetadata } from "@/lib/search";
import type { AppSettings, QualityProfile } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = { params: Promise<{ path?: string[] }> };

export async function GET(request: NextRequest, context: Context) {
  return dispatch(request, context, "GET");
}

export async function POST(request: NextRequest, context: Context) {
  return dispatch(request, context, "POST");
}

export async function PUT(request: NextRequest, context: Context) {
  return dispatch(request, context, "PUT");
}

export async function DELETE(request: NextRequest, context: Context) {
  return dispatch(request, context, "DELETE");
}

async function dispatch(request: NextRequest, context: Context, method: string) {
  const { path = [] } = await context.params;
  try {
    if (method === "GET" && path[0] === "health") {
      return ok({ status: "ok", service: "Bookshelf-arr", time: new Date().toISOString() });
    }
    if (method === "GET" && path[0] === "bootstrap") {
      const jobs = await syncDownloadJobs();
      ensureDiscordBot();
      const providers = listProviders();
      return ok({
        providers,
        settings: getSettings(),
        jobs: withFileState(jobs),
        logs: listLogs(80),
        summary: summarize(providers, jobs),
        storage: storageSummary(),
      });
    }
    if (path[0] === "providers" && path.length === 1) {
      if (method === "GET") return ok({ providers: listProviders() });
      if (method === "POST") {
        const payload = await body(request);
        validateProviderPayload(payload);
        const provider = saveProvider(payload);
        addLog("info", "sources", `${provider.name} was added`, `${provider.kind} · ${provider.baseUrl || "built-in"}`);
        if (provider.kind === "discord") ensureDiscordBot(true);
        return ok({ provider }, 201);
      }
    }
    if (path[0] === "providers" && path[1]) {
      if (method === "PUT") {
        const payload = await body(request);
        validateProviderPayload(payload);
        const provider = saveProvider({ ...payload, id: path[1] });
        if (provider.kind === "discord") ensureDiscordBot(true);
        return ok({ provider });
      }
      if (method === "DELETE") {
        deleteProvider(path[1]);
        ensureDiscordBot();
        return ok({ deleted: true });
      }
      if (method === "POST" && path[2] === "test") return ok(await testProvider(path[1]));
    }
    if (method === "POST" && path[0] === "search") {
      const payload = await body(request);
      const settings = getSettings();
      if (!String(payload.query || payload.author || "").trim()) throw new AppError("Enter a book title or author", "SEARCH_REQUIRED", 400);
      const quality: QualityProfile = { ...settings.quality, ...((payload.quality || {}) as Partial<QualityProfile>) };
      return ok(await searchAll({
        query: String(payload.query || "").trim(), author: String(payload.author || "").trim(),
        language: String(payload.language || ""), quality,
        providerIds: Array.isArray(payload.providerIds) ? payload.providerIds.map(String) : undefined,
      }));
    }
    if (method === "GET" && path[0] === "metadata") {
      return ok({ books: await searchMetadata(request.nextUrl.searchParams.get("q") || "") });
    }
    if (method === "POST" && path[0] === "grab") {
      const payload = await body(request);
      return ok({ job: await grabRelease(payload) }, 201);
    }
    if (path[0] === "jobs" && path.length === 1 && method === "GET") {
      return ok({ jobs: withFileState(await syncDownloadJobs()) });
    }
    if (path[0] === "jobs" && path.length === 1 && method === "DELETE") {
      const failed = listJobs().filter((job) => ["failed", "post-processing failed", "superseded"].includes(job.status) && !job.completedAt);
      for (const job of failed) deleteJob(job.id);
      return ok({ deleted: failed.length });
    }
    if (path[0] === "jobs" && path[1] && method === "POST") {
      const job = getJob(path[1]);
      if (!job) throw new AppError("Download not found", "JOB_NOT_FOUND", 404);
      const payload = await body(request);
      if (payload.action === "forget") {
        cancelDirectDownload(job.id);
        deleteJob(job.id);
        addLog("info", "downloads", `Removed “${job.title}” from Bookshelf-arr history`, "Remote downloads and audiobook files were not changed.");
        return ok({ deleted: true });
      }
      if (job.protocol === "direct") {
        if (payload.action === "retry") {
          updateJob(job.id, { status: "queued", error: "" });
          startDirectDownload(job.id);
          return ok({ job: getJob(job.id) });
        }
        if (payload.action === "remove") {
          cancelDirectDownload(job.id);
          deleteJob(job.id);
          return ok({ deleted: true });
        }
        throw new AppError("Direct downloads can be retried or removed", "ACTION_NOT_SUPPORTED", 409);
      }
      if (job.clientKind === "realdebrid" || job.clientKind === "torbox") {
        if (payload.action === "retry") {
          updateJob(job.id, { status: "queued", error: "" });
          await syncDownloadJobs();
          return ok({ job: getJob(job.id) });
        }
        if (payload.action === "remove") cancelDirectDownload(job.id);
        const changed = await debridJobAction(job, String(payload.action || ""));
        if (payload.action === "remove" && payload.forget) deleteJob(job.id);
        return ok({ job: changed, deleted: Boolean(payload.forget) });
      }
      if (payload.action === "remove") {
        await qbitJobAction(job, "delete", Boolean(payload.deleteFiles));
        if (payload.forget) deleteJob(job.id);
        return ok({ job: getJob(job.id), deleted: Boolean(payload.forget) });
      }
      return ok({ job: await qbitJobAction(job, String(payload.action || "")) });
    }
    if (path[0] === "settings") {
      if (method === "GET") return ok({ settings: getSettings() });
      if (method === "PUT") {
        const payload = await body(request);
        validateSettingsPayload(payload);
        return ok({ settings: saveSettings(payload as Partial<AppSettings>) });
      }
    }
    if (method === "POST" && path[0] === "covers" && path[1] === "scan") {
      return ok(await scanMissingAudiobookCovers());
    }
    if (path[0] === "logs") {
      if (method === "GET") return ok({ logs: listLogs(Number(request.nextUrl.searchParams.get("limit") || 250), request.nextUrl.searchParams.get("level") || "all") });
      if (method === "DELETE") {
        clearLogs();
        return ok({ cleared: true });
      }
    }
    throw new AppError("API route not found", "NOT_FOUND", 404, `${method} /api/${path.join("/")}`);
  } catch (error) {
    const appError = error instanceof AppError
      ? error
      : new AppError("Something went wrong", "INTERNAL_ERROR", 500, error instanceof Error ? error.message : String(error), "Review the activity log and retry.");
    if (appError.status >= 500) {
      console.error(`[${appError.code}] ${appError.message}`, appError.detail);
      try {
        addLog("error", "api", appError.message, appError.detail, appError.code, appError.remediation);
      } catch (logError) {
        console.error("Bookshelf-arr could not write the error to its activity database", logError);
      }
    }
    return NextResponse.json({
      ok: false,
      error: { message: appError.message, code: appError.code, detail: appError.detail, remediation: appError.remediation },
    }, { status: appError.status });
  }
}

async function body(request: NextRequest) {
  try {
    const declared = Number(request.headers.get("content-length") || 0);
    if (declared > 1024 * 1024) throw new AppError("The request is too large", "REQUEST_TOO_LARGE", 413);
    const raw = await request.text();
    if (raw.length > 1024 * 1024) throw new AppError("The request is too large", "REQUEST_TOO_LARGE", 413);
    return raw ? JSON.parse(raw) as Record<string, unknown> : {};
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError("The request body is not valid JSON", "INVALID_JSON", 400);
  }
}

function validateProviderPayload(payload: Record<string, unknown>) {
  const allowedKinds = new Set(["prowlarr", "qbittorrent", "torznab", "newznab", "librivox", "openlibrary", "realdebrid", "torbox", "discord"]);
  if (payload.kind !== undefined && !allowedKinds.has(String(payload.kind))) {
    throw new AppError("The connection type is not supported", "INVALID_PROVIDER_KIND", 400);
  }
  if (payload.baseUrl === undefined || payload.baseUrl === "") return;
  let address: URL;
  try { address = new URL(String(payload.baseUrl)); }
  catch { throw new AppError("The service address is not valid", "INVALID_PROVIDER_URL", 400, "", "Use a full http:// or https:// address."); }
  if (!["http:", "https:"].includes(address.protocol)) throw new AppError("Only HTTP and HTTPS service addresses are allowed", "INVALID_PROVIDER_PROTOCOL", 400);
  if (address.username || address.password) throw new AppError("Do not place credentials in the service address", "URL_CREDENTIALS_NOT_ALLOWED", 400, "", "Use the API key, username, or password fields instead.");
}

function validateSettingsPayload(payload: Record<string, unknown>) {
  const paths = ["stagingPath", "libraryPath", "qbitStagingPath", "qbitLibraryPath"];
  for (const key of paths) {
    if (payload[key] !== undefined && (!String(payload[key]).startsWith("/") || String(payload[key]).length > 512)) {
      throw new AppError(`${key} must be an absolute container path`, "INVALID_SETTINGS", 400);
    }
  }
  if (payload.folderTemplate !== undefined) {
    const template = String(payload.folderTemplate);
    if (!template.trim() || template.length > 256 || template.split("/").some((part) => part === "." || part === "..")) {
      throw new AppError("The folder template is not valid", "INVALID_SETTINGS", 400, "", "Use title, author, series, and year tokens without . or .. path segments.");
    }
  }
  if (payload.downloadClientOrder !== undefined) {
    const allowed = new Set(["realdebrid", "torbox", "qbittorrent"]);
    if (!Array.isArray(payload.downloadClientOrder) || payload.downloadClientOrder.some((kind) => !allowed.has(String(kind)))) {
      throw new AppError("The delivery order contains an unsupported client", "INVALID_SETTINGS", 400);
    }
  }
  if (payload.quality !== undefined) {
    if (!payload.quality || typeof payload.quality !== "object" || Array.isArray(payload.quality)) {
      throw new AppError("The quality profile is not valid", "INVALID_SETTINGS", 400);
    }
    const quality = payload.quality as Record<string, unknown>;
    if (quality.preferredFormat !== undefined && !["any", "m4b", "mp3", "flac", "opus"].includes(String(quality.preferredFormat))) {
      throw new AppError("The preferred format is not supported", "INVALID_SETTINGS", 400);
    }
    for (const key of ["minBitrate", "minSizeMb", "maxSizeMb", "minSeeders"]) {
      if (quality[key] !== undefined && (!Number.isFinite(Number(quality[key])) || Number(quality[key]) < 0 || Number(quality[key]) > 1_000_000)) {
        throw new AppError(`${key} is outside the allowed range`, "INVALID_SETTINGS", 400);
      }
    }
    for (const key of ["allowUnknownBitrate", "requireCover"]) {
      if (quality[key] !== undefined && typeof quality[key] !== "boolean") throw new AppError(`${key} must be true or false`, "INVALID_SETTINGS", 400);
    }
  }
  if (payload.autoFetchCovers !== undefined && typeof payload.autoFetchCovers !== "boolean") {
    throw new AppError("autoFetchCovers must be true or false", "INVALID_SETTINGS", 400);
  }
}

function ok(data: Record<string, unknown>, status = 200) {
  return NextResponse.json({ ok: true, ...data }, { status });
}

function summarize(providers: ReturnType<typeof listProviders>, jobs: ReturnType<typeof listJobs>) {
  const completedBooks = new Set(jobs.filter((job) => job.completedAt || ["completed", "seeding"].includes(job.status)).map(bookKey));
  return {
    active: jobs.filter((job) => ["sending", "queued", "fetching metadata", "downloading", "downloading to cloud", "preparing files"].includes(job.status)).length,
    completed: jobs.filter((job) => ["completed", "seeding"].includes(job.status)).length,
    failed: jobs.filter((job) => ["failed", "post-processing failed"].includes(job.status) && !completedBooks.has(bookKey(job))).length,
    connected: providers.filter((provider) => provider.status === "connected" && provider.enabled).length,
    enabledSources: providers.filter((provider) => provider.enabled && ["prowlarr", "torznab", "newznab", "librivox", "openlibrary"].includes(provider.kind)).length,
  };
}

function bookKey(job: ReturnType<typeof listJobs>[number]) {
  return `${job.title}:${job.author}`.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function withFileState(jobs: ReturnType<typeof listJobs>) {
  return jobs.map((job) => ({
    ...job,
    filesPresent: !job.completedAt || Boolean(job.finalPath && fs.existsSync(job.finalPath)),
  }));
}

function storageSummary() {
  const settings = getSettings();
  try {
    const stats = fs.statfsSync(settings.libraryPath);
    return { available: Number(stats.bavail) * Number(stats.bsize), total: Number(stats.blocks) * Number(stats.bsize), path: settings.libraryPath };
  } catch {
    return { available: 0, total: 0, path: settings.libraryPath };
  }
}
