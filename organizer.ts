import path from "node:path";
import type { AppSettings } from "./types";

export function safeSegment(value: string, fallback = "Unknown") {
  const clean = value
    .normalize("NFKC")
    .replace(/[<>:"/\\|?*\u0000-\u001F]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^\.+|\.+$/g, "")
    .trim();
  return (clean || fallback).slice(0, 160);
}

export function renderLibraryPath(
  settings: AppSettings,
  book: { title: string; author?: string; series?: string; year?: string },
  forQbit = true,
) {
  const values: Record<string, string> = {
    title: safeSegment(book.title, "Untitled"),
    author: safeSegment(book.author || "Unknown author"),
    series: book.series ? safeSegment(book.series) : "",
    year: book.year ? safeSegment(book.year) : "",
  };
  let rendered = settings.folderTemplate;
  for (const [token, value] of Object.entries(values)) rendered = rendered.replaceAll(`{${token}}`, value);
  rendered = rendered
    .split("/")
    .map((part) => part.replace(/\(\s*\)$/g, "").trim())
    .filter((part) => Boolean(part) && part !== "." && part !== "..")
    .map((part) => safeSegment(part))
    .join("/");
  const root = forQbit ? settings.qbitLibraryPath : settings.libraryPath;
  return path.posix.join(root, rendered);
}
