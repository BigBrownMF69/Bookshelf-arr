import crypto from "node:crypto";
import { addLog, listProviders } from "./db";
import { fetchWithTimeout, responseText } from "./http";
import { buildFeedUrl, normalizeProviderError, xmlParser } from "./providers";
import type { ProviderSecretRecord, QualityProfile, SearchResult } from "./types";

type SearchRequest = {
  query: string;
  author?: string;
  language?: string;
  quality: QualityProfile;
  providerIds?: string[];
};

type FeedAttribute = { "@name"?: unknown; "@value"?: unknown };
type FeedItem = {
  title?: unknown;
  link?: unknown;
  comments?: unknown;
  guid?: unknown;
  enclosure?: { "@url"?: unknown; "@length"?: unknown };
  attr?: FeedAttribute | FeedAttribute[];
  pubDate?: unknown;
};

type LibriVoxBook = {
  id?: unknown;
  title?: unknown;
  authors?: Array<{ first_name?: string; last_name?: string }>;
  url_zip_file?: unknown;
  url_librivox?: unknown;
  totaltimesecs?: unknown;
};

type OpenLibraryBook = {
  key?: unknown;
  title?: unknown;
  author_name?: unknown;
  first_publish_year?: unknown;
  cover_i?: unknown;
};

type ProwlarrIndexer = { id?: unknown; name?: unknown; enable?: unknown; protocol?: unknown; redirect?: unknown };

// Indexer download links often contain API keys or short-lived tokens. Keep
// them only in server memory, keyed by the harmless release ID sent to clients.
const protectedDownloadLinks = new Map<string, { url: string; expiresAt: number }>();

export function getProtectedDownloadLink(releaseId: string) {
  const stored = protectedDownloadLinks.get(releaseId);
  if (!stored || stored.expiresAt < Date.now()) {
    protectedDownloadLinks.delete(releaseId);
    return "";
  }
  return stored.url;
}

export async function searchAll(request: SearchRequest) {
  const searchableKinds = new Set(["prowlarr", "torznab", "newznab", "librivox"]);
  const providers = (listProviders(true) as ProviderSecretRecord[]).filter(
    (provider) => provider.enabled && searchableKinds.has(provider.kind) &&
      (!request.providerIds?.length || request.providerIds.includes(provider.id)),
  );
  const tasks = providers.map(async (provider) => {
    try {
      if (provider.kind === "prowlarr") return await searchProwlarr(provider, request);
      if (provider.kind === "torznab" || provider.kind === "newznab") return await searchFeed(provider, request);
      if (provider.kind === "librivox") return await searchLibriVox(provider, request);
      return [];
    } catch (error) {
      const normalized = normalizeProviderError(error);
      addLog("error", provider.kind, `${provider.name} search failed`, normalized.detail, normalized.code, normalized.remediation);
      return [];
    }
  });
  const groups = await Promise.all(tasks);
  const releases = groups.flat().map((result) => applyRelevance(applyQuality(result, request.quality), request));
  releases.sort((a, b) => Number(b.accepted) - Number(a.accepted) || b.score - a.score || (b.seeders || 0) - (a.seeders || 0));
  addLog("info", "search", `Search completed for “${[request.query, request.author].filter(Boolean).join(" — ")}”`, `${releases.length} releases from ${providers.length} enabled sources.`);
  return { releases, providersSearched: providers.length, errors: providers.filter((provider) => provider.status === "error").length };
}

async function searchProwlarr(provider: ProviderSecretRecord, request: SearchRequest): Promise<SearchResult[]> {
  const response = await fetchWithTimeout(`${provider.baseUrl}/api/v1/indexer`, { headers: { "X-Api-Key": provider.apiKey, Accept: "application/json" } }, 30000);
  const indexers = (JSON.parse(await responseText(response)) as ProwlarrIndexer[])
    .filter((indexer) => indexer.enable !== false && ["torrent", "usenet"].includes(String(indexer.protocol || "torrent").toLowerCase()) && Number(indexer.id));
  const query = [request.query, request.author].filter(Boolean).join(" ");
  // An unavailable tracker must not discard results from every other Prowlarr
  // indexer. Prowlarr can temporarily disable an indexer after its own failed
  // requests (HTTP 429), while the rest remain perfectly usable.
  const settled = await Promise.allSettled(indexers.map(async (indexer) => {
    const endpoint = new URL(`${provider.baseUrl}/api/v1/indexer/${Number(indexer.id)}/newznab`);
    endpoint.searchParams.set("t", "search");
    endpoint.searchParams.set("q", query);
    endpoint.searchParams.set("cat", "3030");
    endpoint.searchParams.set("limit", "100");
    const feed = await fetchWithTimeout(endpoint.toString(), { headers: { "X-Api-Key": provider.apiKey } }, 30000);
    const protocol = String(indexer.protocol || "torrent").toLowerCase() === "usenet" ? "usenet" : "torrent";
    return feedResults(await responseText(feed), provider, protocol, String(indexer.name || provider.name), true);
  }));
  const groups: SearchResult[][] = [];
  for (const [position, result] of settled.entries()) {
    if (result.status === "fulfilled") {
      groups.push(result.value);
      continue;
    }
    const indexer = indexers[position]!;
    const normalized = normalizeProviderError(result.reason);
    addLog(
      "warning",
      "prowlarr",
      `Prowlarr indexer “${String(indexer.name || indexer.id)}” was skipped`,
      normalized.detail,
      normalized.code,
      "This indexer is unavailable in Prowlarr right now. Bookshelf-arr will continue searching the other enabled indexers.",
    );
  }
  return groups.flat();
}

async function searchFeed(provider: ProviderSecretRecord, request: SearchRequest): Promise<SearchResult[]> {
  const endpoint = buildFeedUrl(provider, {
    t: "search",
    q: [request.query, request.author].filter(Boolean).join(" "),
    cat: "3030",
    limit: "100",
  });
  const response = await fetchWithTimeout(endpoint, {}, 30000);
  return feedResults(await responseText(response), provider, provider.kind === "newznab" ? "usenet" : "torrent", provider.name, true);
}

function feedResults(xml: string, provider: ProviderSecretRecord, protocol: "torrent" | "usenet", source: string, protectedLink: boolean): SearchResult[] {
  const parsed = xmlParser.parse(xml) as { rss?: { channel?: { item?: FeedItem | FeedItem[] } } };
  const rawItems = parsed.rss?.channel?.item || [];
  const items = (Array.isArray(rawItems) ? rawItems : [rawItems]).filter(Boolean);
  return items.map((item) => {
    const attrs = (Array.isArray(item.attr) ? item.attr : [item.attr]).filter(Boolean);
    const attributes = Object.fromEntries(attrs.map((attr) => [String(attr?.["@name"]), attr?.["@value"]]));
    const guid = typeof item.guid === "object" && item.guid !== null
      ? (item.guid as Record<string, unknown>)["#text"]
      : item.guid;
    return resultFromRaw({
      title: String(item.title || "Untitled release"), source, providerId: provider.id,
      protocol,
      // The real Prowlarr proxy URL is retained below, never sent to the browser.
      downloadUrl: protectedLink ? "shelfsignal:protected" : feedDownloadUrl(provider, item), infoUrl: publicInfoUrl(String(item.comments || guid || "")),
      guid: String(guid || item.link || crypto.randomUUID()), size: Number(item.enclosure?.["@length"] || attributes.size || 0),
      seeders: attributes.seeders == null ? null : Number(attributes.seeders), leechers: attributes.peers == null ? null : Math.max(0, Number(attributes.peers) - Number(attributes.seeders || 0)),
      publishedAt: item.pubDate ? new Date(String(item.pubDate)).toISOString() : null,
    });
  }).map((result, index) => {
    if (protectedLink) {
      const item = items[index]!;
      const url = feedDownloadUrl(provider, item);
      if (url) protectedDownloadLinks.set(result.id, { url, expiresAt: Date.now() + 60 * 60 * 1000 });
    }
    return protectedLink ? { ...result, guid: result.id } : result;
  });
}

function publicInfoUrl(value: string) {
  try {
    const url = new URL(value);
    for (const key of ["apikey", "api_key", "token", "passkey"]) url.searchParams.delete(key);
    return url.toString();
  } catch {
    return value.startsWith("http") ? "" : value;
  }
}

function feedDownloadUrl(provider: ProviderSecretRecord, item: FeedItem) {
  const raw = String(item.enclosure?.["@url"] || item.link || "").trim();
  if (!raw || raw.startsWith("magnet:")) return raw;
  try {
    const url = new URL(raw, `${provider.baseUrl}/`);
    const providerUrl = new URL(provider.baseUrl);
    if (provider.kind !== "prowlarr" && provider.apiKey && url.origin === providerUrl.origin && !url.searchParams.has("apikey")) {
      url.searchParams.set("apikey", provider.apiKey);
    }
    return url.toString();
  } catch {
    return raw;
  }
}

async function searchLibriVox(provider: ProviderSecretRecord, request: SearchRequest): Promise<SearchResult[]> {
  const url = new URL(provider.baseUrl);
  if (request.query) url.searchParams.set("title", `^${request.query}`);
  else if (request.author) url.searchParams.set("author", `^${request.author}`);
  url.searchParams.set("format", "json");
  url.searchParams.set("extended", "1");
  url.searchParams.set("limit", "50");
  const response = await fetchWithTimeout(url.toString(), {}, 30000);
  const payload = JSON.parse(await responseText(response)) as { books?: LibriVoxBook[] };
  return (payload.books || []).filter((book) => {
    if (!book.url_zip_file) return false;
    if (!request.author) return true;
    const names = (book.authors || []).map((person) => [person.first_name, person.last_name].filter(Boolean).join(" ")).join(" ");
    return names.toLowerCase().includes(request.author.toLowerCase());
  }).map((book) => {
    const author = Array.isArray(book.authors) ? book.authors.map((person) => [person.first_name, person.last_name].filter(Boolean).join(" ")).join(", ") : "";
    return resultFromRaw({
      title: String(book.title || "Untitled audiobook"), author, source: provider.name, providerId: provider.id, protocol: "direct",
      downloadUrl: String(book.url_zip_file), infoUrl: String(book.url_librivox || ""), guid: `librivox:${book.id}`,
      size: 0, seeders: null, leechers: null, publishedAt: null, publicDomain: true,
      durationSeconds: Number(book.totaltimesecs || 0), format: "MP3 / ZIP",
    });
  });
}

function resultFromRaw(input: Partial<SearchResult> & Pick<SearchResult, "title" | "source" | "providerId" | "protocol" | "downloadUrl" | "guid">): SearchResult {
  const title = input.title;
  const format = input.format || detectFormat(title);
  const bitrate = detectBitrate(title);
  return {
    id: crypto.createHash("sha1").update(`${input.providerId}:${input.guid}`).digest("hex"), title, author: input.author || detectAuthor(title),
    source: input.source, providerId: input.providerId, protocol: input.protocol, downloadUrl: input.downloadUrl,
    infoUrl: input.infoUrl || "", guid: input.guid, size: input.size || 0, seeders: input.seeders ?? null, leechers: input.leechers ?? null,
    publishedAt: input.publishedAt || null, format, bitrate, language: detectLanguage(title), indexerId: input.indexerId,
    score: 0, accepted: true, qualityNotes: [], publicDomain: input.publicDomain, durationSeconds: input.durationSeconds,
  };
}

function detectFormat(title: string) {
  if (/\bflac\b/i.test(title)) return "FLAC";
  if (/\bm4b\b|\baac\b/i.test(title)) return "M4B";
  if (/\bopus\b/i.test(title)) return "OPUS";
  if (/\bmp3\b/i.test(title)) return "MP3";
  return "Unknown";
}

function detectBitrate(title: string) {
  const match = title.match(/\b(\d{2,4})\s*k(?:b(?:it)?s?|bps)?\b/i);
  const value = match ? Number(match[1]) : null;
  return value && value >= 16 && value <= 2000 ? value : null;
}

function detectLanguage(title: string) {
  if (/\b(russian|русский|русская|rus)\b/i.test(title)) return "Russian";
  if (/[\u0400-\u04FF]/.test(title)) return "Cyrillic metadata / verify language";
  if (/\b(german|deutsch)\b/i.test(title)) return "German";
  if (/\b(french|français)\b/i.test(title)) return "French";
  if (/\b(spanish|español)\b/i.test(title)) return "Spanish";
  return "English / unknown";
}

function detectAuthor(title: string) {
  const split = title.split(/\s+-\s+/);
  return split.length > 1 ? split[0].trim() : "";
}

function applyQuality(result: SearchResult, quality: QualityProfile): SearchResult {
  let score = result.publicDomain ? 68 : 50;
  const notes: string[] = [];
  let accepted = true;
  const hasPreference = quality.preferredFormat !== "any";
  if (hasPreference && result.format.toLowerCase().includes(quality.preferredFormat.toLowerCase())) {
    score += 18;
    notes.push(`Preferred ${quality.preferredFormat.toUpperCase()} format`);
  } else if (!hasPreference && result.format !== "Unknown") {
    score += 10;
    notes.push(`${result.format} accepted — no format preference`);
  } else if (result.format === "FLAC") {
    score += 15;
    notes.push("Lossless audio");
  } else if (result.format !== "Unknown") {
    score += 7;
    notes.push(`${result.format} identified`);
  } else {
    score -= 6;
    notes.push("Format not stated");
  }
  if (result.bitrate) {
    if (result.bitrate >= quality.minBitrate) {
      score += Math.min(16, Math.round((result.bitrate - quality.minBitrate) / 16) + 8);
      notes.push(`${result.bitrate} kbps meets minimum`);
    } else {
      accepted = false;
      score -= 35;
      notes.push(`${result.bitrate} kbps is below minimum`);
    }
  } else if (!quality.allowUnknownBitrate && !result.publicDomain) {
    accepted = false;
    score -= 20;
    notes.push("Bitrate unknown and excluded");
  } else {
    score -= 3;
    notes.push("Bitrate not stated");
  }
  const sizeMb = result.size / 1024 / 1024;
  if (result.size > 0 && (sizeMb < quality.minSizeMb || sizeMb > quality.maxSizeMb)) {
    accepted = false;
    score -= 25;
    notes.push(`Size ${sizeMb < quality.minSizeMb ? "below" : "above"} allowed range`);
  }
  if (result.seeders != null) {
    if (result.seeders < quality.minSeeders) {
      accepted = false;
      score -= 30;
      notes.push(`Only ${result.seeders} seeder${result.seeders === 1 ? "" : "s"}`);
    } else {
      score += Math.min(15, Math.round(Math.log2(result.seeders + 1) * 3));
      notes.push(`${result.seeders} seeders`);
    }
  }
  if (result.publicDomain) notes.push("Verified public-domain source");
  return { ...result, score: Math.max(0, Math.min(100, score)), accepted, qualityNotes: notes };
}

function applyRelevance(result: SearchResult, request: Pick<SearchRequest, "query" | "author">): SearchResult {
  const haystack = normalizeWords(`${result.title} ${result.author}`);
  const query = normalizeWords(request.query);
  const author = normalizeWords(request.author || "");
  const notes = [...result.qualityNotes];
  let score = result.score;
  if (result.language === "Russian") {
    score -= 35;
    notes.push("Russian-language marker detected");
  } else if (result.language.startsWith("Cyrillic")) {
    score -= 18;
    notes.push("Cyrillic metadata — verify language");
  }
  if (query) {
    const queryTokens = query.split(" ").filter((token) => token.length > 1);
    const coverage = queryTokens.length ? queryTokens.filter((token) => haystack.includes(token)).length / queryTokens.length : 0;
    if (haystack.includes(query)) {
      score += 14;
      notes.unshift("Strong title match");
    } else {
      score += Math.round(coverage * 10) - (coverage < 0.5 ? 12 : 0);
      if (coverage < 0.5) notes.push("Weak title match — confirm carefully");
    }
  }
  if (author) {
    const authorTokens = author.split(" ").filter((token) => token.length > 1);
    const coverage = authorTokens.length ? authorTokens.filter((token) => haystack.includes(token)).length / authorTokens.length : 0;
    if (haystack.includes(author) || coverage >= 0.8) {
      score += 10;
      notes.unshift("Author matches");
    } else {
      score -= 10;
      notes.push("Author is not clearly stated");
    }
  }
  return { ...result, score: Math.max(0, Math.min(100, score)), qualityNotes: notes };
}

function normalizeWords(value: string) {
  return value.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

export async function searchMetadata(query: string) {
  const provider = (listProviders(true) as ProviderSecretRecord[]).find((item) => item.kind === "openlibrary" && item.enabled);
  if (!provider || query.trim().length < 2) return [];
  const url = new URL(`${provider.baseUrl}/search.json`);
  url.searchParams.set("q", query);
  url.searchParams.set("limit", "8");
  url.searchParams.set("fields", "key,title,author_name,first_publish_year,cover_i,language");
  const response = await fetchWithTimeout(url.toString(), {}, 15000);
  const payload = JSON.parse(await responseText(response)) as { docs?: OpenLibraryBook[] };
  return (payload.docs || []).map((book) => ({
    key: String(book.key), title: String(book.title), author: Array.isArray(book.author_name) ? book.author_name.map(String).join(", ") : "Unknown author",
    year: book.first_publish_year ? String(book.first_publish_year) : "", coverUrl: book.cover_i ? `https://covers.openlibrary.org/b/id/${book.cover_i}-M.jpg` : "",
  }));
}
