export type ProviderKind =
  | "prowlarr"
  | "qbittorrent"
  | "torznab"
  | "newznab"
  | "librivox"
  | "openlibrary"
  | "realdebrid"
  | "torbox"
  | "discord";

export type ProviderStatus = "connected" | "warning" | "error" | "untested";

export interface ProviderRecord {
  id: string;
  name: string;
  kind: ProviderKind;
  enabled: boolean;
  baseUrl: string;
  username?: string;
  hasApiKey: boolean;
  hasPassword: boolean;
  settings: Record<string, unknown>;
  status: ProviderStatus;
  lastError: string;
  lastTestAt: string | null;
  lastTestDetail: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface ProviderSecretRecord extends ProviderRecord {
  apiKey: string;
  password: string;
}

export interface QualityProfile {
  minBitrate: number;
  preferredFormat: string;
  minSizeMb: number;
  maxSizeMb: number;
  minSeeders: number;
  allowUnknownBitrate: boolean;
  requireCover: boolean;
}

export interface SearchResult {
  id: string;
  title: string;
  author: string;
  source: string;
  providerId: string;
  protocol: "torrent" | "usenet" | "direct";
  downloadUrl: string;
  infoUrl: string;
  guid: string;
  size: number;
  seeders: number | null;
  leechers: number | null;
  publishedAt: string | null;
  format: string;
  bitrate: number | null;
  language: string;
  indexerId?: number;
  score: number;
  accepted: boolean;
  qualityNotes: string[];
  publicDomain?: boolean;
  durationSeconds?: number;
}

export interface JobRecord {
  id: string;
  title: string;
  author: string;
  series: string;
  year: string;
  releaseTitle: string;
  providerId: string;
  providerName: string;
  protocol: string;
  downloadUrl: string;
  infoUrl: string;
  qbitTag: string;
  torrentHash: string;
  clientId: string;
  clientKind: "" | "qbittorrent" | "realdebrid" | "torbox";
  clientItemId: string;
  remoteData: Record<string, unknown>;
  status: string;
  progress: number;
  downloadSpeed: number;
  uploadSpeed: number;
  eta: number;
  size: number;
  downloaded: number;
  savePath: string;
  finalPath: string;
  error: string;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  filesPresent?: boolean;
  rootJobId: string;
  fallbackClients: string[];
  fallbackReleases: string[];
  attemptNumber: number;
  attemptStartedAt: string;
}

export interface LogRecord {
  id: number;
  level: "debug" | "info" | "warning" | "error";
  component: string;
  message: string;
  detail: string;
  errorCode: string;
  remediation: string;
  createdAt: string;
}

export interface AppSettings {
  stagingPath: string;
  libraryPath: string;
  qbitStagingPath: string;
  qbitLibraryPath: string;
  folderTemplate: string;
  qbitCategory: string;
  conflictStrategy: "rename" | "skip" | "replace";
  completedHandling: "relocate" | "leave";
  autoOrganize: boolean;
  autoFetchCovers: boolean;
  torrentClient: "auto" | "qbittorrent" | "realdebrid" | "torbox";
  downloadClientOrder: Array<"qbittorrent" | "realdebrid" | "torbox">;
  quality: QualityProfile;
}
