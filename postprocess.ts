import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { addLog } from "./db";
import { AppError } from "./http";

const run = promisify(execFile);
const archiveExtensions = new Set([".zip", ".rar", ".7z", ".tar", ".tgz", ".gz"]);
const readyExtensions = new Set([".mp3", ".m4b", ".opus"]);
const convertibleExtensions = new Set([".m4a", ".aac", ".flac", ".ogg", ".oga", ".wav", ".wma"]);

function archiveCleanupTargets(archive: string) {
  const directory = path.dirname(archive);
  const name = path.basename(archive);
  const stem = name.replace(/\.part\d+\.rar$/i, "").replace(/\.rar$/i, "");
  const multipartRar = /\.part\d+\.rar$/i.test(name) || /\.rar$/i.test(name);
  if (!multipartRar) return [archive];
  return fs.readdirSync(directory)
    .filter((entry) => entry === name || new RegExp(`^${escapeRegExp(stem)}(?:\\.part\\d+\\.rar|\\.r\\d{2,3})$`, "i").test(entry))
    .map((entry) => path.join(directory, entry));
}

function escapeRegExp(value: string) { return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

function filesUnder(root: string): string[] {
  if (!fs.existsSync(root)) return [];
  const stat = fs.statSync(root);
  if (stat.isFile()) return [root];
  const files: string[] = [];
  const pending = [root];
  while (pending.length) {
    const directory = pending.pop()!;
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const value = path.join(directory, entry.name);
      if (entry.isDirectory()) pending.push(value);
      else if (entry.isFile()) files.push(value);
    }
  }
  return files;
}

export async function prepareAudiobookFiles(root: string, title: string) {
  for (let attempt = 0; attempt < 30 && !fs.existsSync(root); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  if (!fs.existsSync(root)) {
    throw new AppError("The completed download could not be found for processing", "POSTPROCESS_PATH_MISSING", 500, root, "Check the qBittorrent and Bookshelf-arr path mappings.");
  }
  const scanRoot = fs.statSync(root).isFile() ? path.dirname(root) : root;

  const extracted = new Set<string>();
  for (let pass = 0; pass < 3; pass += 1) {
    const archives = filesUnder(scanRoot).filter((file) =>
      archiveExtensions.has(path.extname(file).toLowerCase()) &&
      !/\.part(?:0*2|0*3|0*4|0*5|0*6|0*7|0*8|0*9|[1-9]\d+)\.rar$/i.test(file) &&
      !extracted.has(file)
    );
    if (!archives.length) break;
    for (const archive of archives) {
      const destination = path.dirname(archive);
      try {
        await run("unar", ["-f", "-D", "-o", destination, archive], { timeout: 30 * 60_000, maxBuffer: 2 * 1024 * 1024 });
        extracted.add(archive);
        addLog("info", "post-processing", `Unpacked archive for “${title}”`, archive);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new AppError("Bookshelf-arr could not unpack the downloaded archive", "ARCHIVE_EXTRACTION_FAILED", 500, `${archive}: ${detail}`, "Confirm the archive is complete and not password-protected, then retry.");
      }
    }
  }

  let files = filesUnder(scanRoot);
  for (const source of files.filter((file) => convertibleExtensions.has(path.extname(file).toLowerCase()))) {
    const target = source.slice(0, -path.extname(source).length) + ".m4b";
    if (fs.existsSync(target)) continue;
    try {
      await run("ffmpeg", ["-nostdin", "-hide_banner", "-loglevel", "error", "-i", source, "-map", "0:a:0", "-map_metadata", "0", "-vn", "-c:a", "aac", "-b:a", "128k", target], { timeout: 12 * 60 * 60_000, maxBuffer: 4 * 1024 * 1024 });
      addLog("info", "post-processing", `Converted audio for “${title}”`, `${source} → ${target}`);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new AppError("Bookshelf-arr could not convert an unsupported audio file", "AUDIO_CONVERSION_FAILED", 500, `${source}: ${detail}`, "Check free disk space and the activity log. The original file was kept.");
    }
  }

  files = filesUnder(scanRoot);
  const ready = files.filter((file) => readyExtensions.has(path.extname(file).toLowerCase()));
  if (!ready.length) {
    throw new AppError("No MP3, M4B, or Opus audiobook files were found", "AUDIO_FILES_MISSING", 422, root, "The release may be incomplete, password-protected, or not an audiobook. Choose another result.");
  }
  if (extracted.size) {
    // Keep recovery material briefly; removal happens only after usable audio is verified.
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    const cleanup = [...extracted].flatMap(archiveCleanupTargets);
    for (const archive of new Set(cleanup)) {
      try { fs.rmSync(archive, { force: true }); } catch { /* Keep anything the filesystem will not remove. */ }
    }
    addLog("info", "post-processing", `Removed ${cleanup.length} extracted archive file${cleanup.length === 1 ? "" : "s"} for “${title}”`, "Usable MP3, M4B, or Opus files were confirmed first.");
  }
  return { files: ready, extracted: extracted.size };
}

export function audiobookProcessingNeeded(root: string) {
  if (!root || !fs.existsSync(root)) return false;
  const scanRoot = fs.statSync(root).isFile() ? path.dirname(root) : root;
  const files = filesUnder(scanRoot);
  if (files.some((file) => readyExtensions.has(path.extname(file).toLowerCase()))) return false;
  return files.some((file) => archiveExtensions.has(path.extname(file).toLowerCase()) || convertibleExtensions.has(path.extname(file).toLowerCase()));
}
