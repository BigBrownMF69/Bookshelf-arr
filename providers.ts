import { XMLParser } from "fast-xml-parser";
import { addLog, getProvider, updateProviderTest } from "./db";
import { AppError, fetchWithTimeout, responseText } from "./http";
import { qbitLogin, qbitRequestWithSession } from "./qbittorrent";
import { testRealDebrid, testTorBox } from "./debrid";
import type { ProviderSecretRecord } from "./types";

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@",
  removeNSPrefix: true,
});

export async function testProvider(id: string) {
  const provider = getProvider(id, true) as ProviderSecretRecord | null;
  if (!provider) throw new AppError("Source not found", "SOURCE_NOT_FOUND", 404);
  const started = Date.now();
  try {
    let detail: Record<string, unknown> = {};
    if (provider.kind === "qbittorrent") {
      const session = await qbitLogin(provider);
      const [version, apiVersion, preferences] = await Promise.all([
        qbitRequestWithSession(provider, session, "/api/v2/app/version").then(responseText),
        qbitRequestWithSession(provider, session, "/api/v2/app/webapiVersion").then(responseText),
        qbitRequestWithSession(provider, session, "/api/v2/app/preferences").then((r) => r.json() as Promise<Record<string, unknown>>),
      ]);
      detail = {
        version,
        apiVersion,
        defaultSavePath: preferences.save_path || "",
        connection: "Authenticated and ready to receive downloads",
      };
    } else if (provider.kind === "realdebrid") {
      requireField(provider.baseUrl, "Real-Debrid API address");
      detail = await testRealDebrid(provider);
    } else if (provider.kind === "torbox") {
      requireField(provider.baseUrl, "TorBox API address");
      detail = await testTorBox(provider);
    } else if (provider.kind === "discord") {
      requireField(provider.baseUrl, "Discord API address");
      detail = await (await import("./discord")).testDiscord(provider);
    } else if (provider.kind === "prowlarr") {
      requireField(provider.baseUrl, "Prowlarr address");
      requireField(provider.apiKey, "Prowlarr API key");
      const headers = { "X-Api-Key": provider.apiKey, Accept: "application/json" };
      const [statusResponse, indexerResponse] = await Promise.all([
        fetchWithTimeout(`${provider.baseUrl}/api/v1/system/status`, { headers }),
        fetchWithTimeout(`${provider.baseUrl}/api/v1/indexer`, { headers }),
      ]);
      const statusText = await responseText(statusResponse);
      const indexerText = await responseText(indexerResponse);
      const status = JSON.parse(statusText) as Record<string, unknown>;
      const indexers = JSON.parse(indexerText) as Array<Record<string, unknown>>;
      const enabled = indexers.filter((indexer) => indexer.enable !== false);
      detail = {
        version: status.version || "Unknown",
        indexerCount: enabled.length,
        indexers: enabled.map((indexer) => indexer.name).filter(Boolean),
        audiobookBay: enabled.some((indexer) => /audio\s*book\s*bay/i.test(String(indexer.name))),
        myAnonamouse: enabled.some((indexer) => /myanonamouse|mam/i.test(String(indexer.name))),
      };
    } else if (provider.kind === "torznab" || provider.kind === "newznab") {
      requireField(provider.baseUrl, `${provider.kind === "torznab" ? "Torznab" : "Newznab"} address`);
      const endpoint = buildFeedUrl(provider, { t: "caps" });
      const response = await fetchWithTimeout(endpoint);
      const payload = await responseText(response);
      const parsed = xmlParser.parse(payload) as Record<string, unknown>;
      const server = (parsed.caps as Record<string, unknown> | undefined)?.server as Record<string, unknown> | undefined;
      detail = {
        title: server?.["@title"] || provider.name,
        version: server?.["@version"] || "Compatible feed",
        connection: "Capabilities document loaded",
      };
    } else if (provider.kind === "librivox") {
      const response = await fetchWithTimeout(`${provider.baseUrl}?format=json&limit=1`);
      const payload = JSON.parse(await responseText(response)) as { books?: unknown[] };
      detail = { catalog: "LibriVox public-domain catalog", sampleRecords: payload.books?.length || 0 };
    } else if (provider.kind === "openlibrary") {
      const response = await fetchWithTimeout(`${provider.baseUrl}/search.json?q=audiobook&limit=1`);
      const payload = JSON.parse(await responseText(response)) as { numFound?: number };
      detail = { catalog: "Open Library metadata", recordsAvailable: payload.numFound || 0 };
    }
    detail.latencyMs = Date.now() - started;
    updateProviderTest(id, "connected", "", detail);
    addLog("info", provider.kind, `${provider.name} connection test passed`, JSON.stringify(detail));
    return { ok: true, detail };
  } catch (error) {
    const appError = normalizeProviderError(error);
    updateProviderTest(id, "error", appError.message, {
      code: appError.code,
      detail: appError.detail,
      remediation: appError.remediation,
      latencyMs: Date.now() - started,
    });
    addLog("error", provider.kind, `${provider.name} connection test failed`, appError.detail, appError.code, appError.remediation);
    throw appError;
  }
}

function requireField(value: string, label: string) {
  if (!value) throw new AppError(`${label} is required`, "MISSING_SETTING", 400, "", `Open ${label} settings and enter a value.`);
}

export function buildFeedUrl(provider: ProviderSecretRecord, params: Record<string, string>) {
  const base = provider.baseUrl.endsWith("/api") ? provider.baseUrl : `${provider.baseUrl}/api`;
  const url = new URL(base);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  if (provider.apiKey) url.searchParams.set("apikey", provider.apiKey);
  return url.toString();
}

export function normalizeProviderError(error: unknown) {
  if (error instanceof AppError) return error;
  const detail = error instanceof Error ? error.message : String(error);
  return new AppError("The source returned an unexpected response", "INVALID_RESPONSE", 502, detail, "Check that the address points to the expected service and review its logs.");
}

export { xmlParser };
