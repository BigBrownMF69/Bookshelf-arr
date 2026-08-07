import { AppError, fetchWithTimeout, responseText } from "./http";
import type { ProviderSecretRecord } from "./types";

export function resolveReleaseUrl(provider: ProviderSecretRecord, value: string) {
  if (value.startsWith("magnet:")) return value;
  try {
    return new URL(value, `${provider.baseUrl}/`).toString();
  } catch {
    throw new AppError("The release download address is invalid", "INVALID_RELEASE_URL", 400, value);
  }
}

export async function loadTorrentRelease(provider: ProviderSecretRecord, value: string) {
  const releaseUrl = resolveReleaseUrl(provider, value);
  if (releaseUrl.startsWith("magnet:")) return { magnet: releaseUrl, bytes: null, contentType: "" };
  const headers: Record<string, string> = {};
  if (provider.kind === "prowlarr" && provider.apiKey) headers["X-Api-Key"] = provider.apiKey;
  // Prowlarr uses a redirect to hand back magnets. Do not blindly follow a
  // tracker redirect: it usually means the indexer's Redirect option is on.
  const response = await fetchWithTimeout(releaseUrl, { headers, redirect: provider.kind === "prowlarr" ? "manual" : "follow" }, 30000);
  if (provider.kind === "prowlarr" && response.status >= 300 && response.status < 400) {
    const target = response.headers.get("location") || "";
    if (target.startsWith("magnet:")) return { magnet: target, bytes: null, contentType: "" };
    throw new AppError("Prowlarr redirected this release to the tracker", "PROWLARR_INDEXER_REDIRECT", 409, target || `HTTP ${response.status}`, "In Prowlarr, edit this indexer and turn off Redirect, then search again.");
  }
  if (!response.ok) await responseText(response);
  const contentType = response.headers.get("content-type") || "application/x-bittorrent";
  const bytes = await response.arrayBuffer();
  const possibleMagnet = contentType.includes("text/") ? new TextDecoder().decode(bytes).trim() : "";
  return possibleMagnet.startsWith("magnet:")
    ? { magnet: possibleMagnet, bytes: null, contentType }
    : { magnet: "", bytes, contentType };
}
