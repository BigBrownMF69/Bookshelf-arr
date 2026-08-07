import fs from "node:fs";
import path from "node:path";
import { addLog, getSettings, listJobs } from "./db";
import { AppError, fetchWithTimeout } from "./http";
import type { JobRecord } from "./types";

const imageNames = new Set(["cover.jpg", "cover.jpeg", "cover.png", "cover.webp", "folder.jpg", "folder.jpeg", "folder.png", "folder.webp"]);
const allowedHosts = new Set(["covers.openlibrary.org", "books.google.com", "books.googleusercontent.com", "lh3.googleusercontent.com", "is1-ssl.mzstatic.com", "is2-ssl.mzstatic.com", "is3-ssl.mzstatic.com", "is4-ssl.mzstatic.com", "is5-ssl.mzstatic.com"]);
type Candidate = { url: string; source: string };

function rootDirectory(root: string) { return fs.existsSync(root) && fs.statSync(root).isFile() ? path.dirname(root) : root; }
function hasCover(root: string) { return fs.existsSync(root) && fs.readdirSync(root).some((file) => imageNames.has(file.toLowerCase())); }
function clean(value: string) { return value.trim().slice(0, 300); }

async function json(url: string) {
  const response = await fetchWithTimeout(url, { headers: { Accept: "application/json", "User-Agent": "Bookshelf-arr/1.4" } }, 15_000);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json() as Promise<Record<string, unknown>>;
}

async function candidates(title: string, author: string): Promise<Candidate[]> {
  const query = `${title} ${author}`.trim();
  const found: Candidate[] = [];
  try {
    const result = await json(`https://openlibrary.org/search.json?title=${encodeURIComponent(title)}&author=${encodeURIComponent(author)}&limit=5&fields=cover_i`);
    for (const doc of (result.docs as Array<Record<string, unknown>> || [])) if (Number(doc.cover_i)) found.push({ source: "Open Library", url: `https://covers.openlibrary.org/b/id/${Number(doc.cover_i)}-L.jpg` });
  } catch { /* Fall through to the next public catalog. */ }
  try {
    const result = await json(`https://www.googleapis.com/books/v1/volumes?q=${encodeURIComponent(`intitle:${title} inauthor:${author}`)}&maxResults=5`);
    for (const item of (result.items as Array<Record<string, unknown>> || [])) {
      const links = item.volumeInfo && typeof item.volumeInfo === "object" ? (item.volumeInfo as Record<string, unknown>).imageLinks as Record<string, unknown> | undefined : undefined;
      const image = links?.extraLarge || links?.large || links?.medium || links?.thumbnail;
      if (typeof image === "string") found.push({ source: "Google Books", url: image.replace(/^http:/, "https:") });
    }
  } catch { /* Fall through to the next public catalog. */ }
  try {
    const result = await json(`https://itunes.apple.com/search?term=${encodeURIComponent(query)}&media=audiobook&entity=audiobook&limit=5`);
    for (const item of (result.results as Array<Record<string, unknown>> || [])) {
      const image = item.artworkUrl600 || item.artworkUrl100;
      if (typeof image === "string") found.push({ source: "iTunes", url: image.replace(/^http:/, "https:").replace(/100x100bb/, "600x600bb") });
    }
  } catch { /* No artwork is available from a public backup. */ }
  return found;
}

async function saveCandidate(root: string, candidate: Candidate) {
  const parsed = new URL(candidate.url);
  if (parsed.protocol !== "https:" || !allowedHosts.has(parsed.hostname)) return false;
  const response = await fetchWithTimeout(parsed.toString(), { headers: { Accept: "image/*", "User-Agent": "Bookshelf-arr/1.4" } }, 20_000);
  const finalUrl = new URL(response.url || parsed.toString());
  if (finalUrl.protocol !== "https:" || !allowedHosts.has(finalUrl.hostname)) return false;
  const type = response.headers.get("content-type") || "";
  if (!response.ok || !type.startsWith("image/")) return false;
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length < 1024 || bytes.length > 20 * 1024 * 1024) return false;
  const extension = type.includes("png") ? ".png" : type.includes("webp") ? ".webp" : ".jpg";
  fs.writeFileSync(path.join(root, `cover${extension}`), bytes, { flag: "wx" });
  return true;
}

export async function ensureAudiobookCover(job: Pick<JobRecord, "title" | "author" | "finalPath">, required = false) {
  const root = rootDirectory(job.finalPath);
  if (!root || !fs.existsSync(root)) throw new AppError("The audiobook folder could not be found for artwork", "COVER_PATH_MISSING", 500);
  if (hasCover(root)) return { status: "existing" as const };
  for (const candidate of await candidates(clean(job.title), clean(job.author))) {
    try {
      if (await saveCandidate(root, candidate)) {
        addLog("info", "cover-art", `Added cover artwork for “${job.title}”`, `${candidate.source} → ${root}`);
        return { status: "downloaded" as const, source: candidate.source };
      }
    } catch { /* A single artwork URL is allowed to fail; try the backup catalog. */ }
  }
  const message = "No cover artwork was available from Open Library, Google Books, or iTunes";
  if (required) throw new AppError(message, "COVER_REQUIRED", 422, "The audio files were kept, but this quality profile requires a cover image.", "Try another release or turn off Require cover artwork in Settings.");
  addLog("warning", "cover-art", `Could not add cover artwork for “${job.title}”`, message, "COVER_NOT_FOUND");
  return { status: "missing" as const };
}

export async function finalizeAudiobookCover(job: Pick<JobRecord, "title" | "author" | "finalPath">) {
  const settings = getSettings();
  if (!settings.autoFetchCovers && !settings.quality.requireCover) return { status: "disabled" as const };
  return ensureAudiobookCover(job, settings.quality.requireCover);
}

export async function scanMissingAudiobookCovers() {
  const jobs = listJobs().filter((job) => job.completedAt && job.finalPath && fs.existsSync(job.finalPath));
  const result = { scanned: jobs.length, downloaded: 0, existing: 0, missing: 0 };
  for (const job of jobs) {
    const cover = await ensureAudiobookCover(job);
    if (cover.status === "downloaded") result.downloaded += 1;
    else if (cover.status === "existing") result.existing += 1;
    else result.missing += 1;
  }
  return result;
}
