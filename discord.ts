import { addLog, getSettings, listJobs, listProviders, queueDiscordNotification } from "./db";
import { syncDownloadJobs } from "./download-clients";
import { grabRelease } from "./grab";
import { AppError, fetchWithTimeout, responseText } from "./http";
import { searchAll } from "./search";
import type { ProviderSecretRecord, SearchResult } from "./types";

type JsonObject = Record<string, unknown>;
type DiscordInteraction = {
  id: string;
  token: string;
  application_id: string;
  type: number;
  guild_id?: string;
  channel_id?: string;
  member?: { roles?: string[] };
  data?: { name?: string; custom_id?: string; options?: Array<{ name: string; value: unknown }> };
};

const pending = new Map<string, { result: SearchResult; book: { title: string; author: string }; expiresAt: number }>();
let bot: DiscordGatewayBot | null = null;

function setting(provider: ProviderSecretRecord, key: string) {
  return String(provider.settings[key] || "").trim();
}

function requireDiscordSettings(provider: ProviderSecretRecord) {
  if (!provider.apiKey) throw new AppError("Discord bot token is required", "DISCORD_TOKEN_REQUIRED", 400);
  const applicationId = setting(provider, "applicationId");
  const guildId = setting(provider, "guildId");
  if (!applicationId || !guildId) {
    throw new AppError("Discord Application ID and Server ID are required", "DISCORD_IDS_REQUIRED", 400, "", "Copy both IDs from the Discord Developer Portal and Discord's Developer Mode, then save again.");
  }
  return { applicationId, guildId };
}

function auth(provider: ProviderSecretRecord) {
  if (!provider.apiKey) throw new AppError("Discord bot token is required", "DISCORD_TOKEN_REQUIRED", 400);
  return { Authorization: `Bot ${provider.apiKey}`, Accept: "application/json" };
}

async function discordJson(provider: ProviderSecretRecord, endpoint: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  for (const [key, value] of Object.entries(auth(provider))) headers.set(key, value);
  if (init.body && !(init.body instanceof FormData)) headers.set("Content-Type", "application/json");
  const response = await fetchWithTimeout(`${provider.baseUrl}${endpoint}`, { ...init, headers }, 15000);
  const text = await responseText(response);
  return text ? JSON.parse(text) as unknown : null;
}

export async function testDiscord(provider: ProviderSecretRecord) {
  const { applicationId, guildId } = requireDiscordSettings(provider);
  const user = await discordJson(provider, "/users/@me") as JsonObject;
  const commands = await registerGuildCommands(provider, applicationId, guildId);
  return {
    bot: user.global_name || user.username || "Discord bot",
    botId: user.id || "",
    serverId: guildId,
    registeredCommands: commands.length,
    connection: "Bot authenticated and guild slash commands registered",
  };
}

async function registerGuildCommands(provider: ProviderSecretRecord, applicationId: string, guildId: string) {
  const commands = [
    {
      name: "audiobook",
      description: "Find an audiobook and confirm the best matching release",
      type: 1,
      options: [
        { name: "title", description: "Book title", type: 3, required: true },
        { name: "author", description: "Author name", type: 3, required: false },
      ],
    },
    { name: "audiobook-status", description: "Show current Bookshelf-arr downloads", type: 1 },
  ];
  const registered = await discordJson(
    provider,
    `/applications/${encodeURIComponent(applicationId)}/guilds/${encodeURIComponent(guildId)}/commands`,
    { method: "PUT", body: JSON.stringify(commands) },
  );
  return Array.isArray(registered) ? registered : [];
}

export function ensureDiscordBot(forceRestart = false) {
  const provider = (listProviders(true) as ProviderSecretRecord[]).find((item) => item.kind === "discord" && item.enabled);
  if (!provider) {
    bot?.stop();
    bot = null;
    return;
  }
  try {
    requireDiscordSettings(provider);
  } catch (error) {
    addLog("warning", "discord", "Discord bot is not ready", error instanceof Error ? error.message : String(error), "DISCORD_SETUP_INCOMPLETE", "Open Sources, complete the Discord fields, and run Test.");
    return;
  }
  if (bot && bot.provider.id === provider.id && !forceRestart) return;
  bot?.stop();
  bot = new DiscordGatewayBot(provider);
  void bot.start();
}

class DiscordGatewayBot {
  socket: WebSocket | null = null;
  sequence: number | null = null;
  heartbeat: ReturnType<typeof setInterval> | null = null;
  reconnect: ReturnType<typeof setTimeout> | null = null;
  stopped = false;

  constructor(public provider: ProviderSecretRecord) {}

  async start() {
    try {
      const { applicationId, guildId } = requireDiscordSettings(this.provider);
      await registerGuildCommands(this.provider, applicationId, guildId);
      const gateway = await discordJson(this.provider, "/gateway/bot") as JsonObject;
      const url = String(gateway.url || "");
      if (!url) throw new AppError("Discord did not return a Gateway address", "DISCORD_GATEWAY_MISSING", 502);
      this.connect(`${url}/?v=10&encoding=json`);
    } catch (error) {
      this.failed(error);
    }
  }

  connect(url: string) {
    if (this.stopped) return;
    this.socket = new WebSocket(url);
    this.socket.addEventListener("message", (event) => void this.message(String(event.data)));
    this.socket.addEventListener("close", () => this.scheduleReconnect());
    this.socket.addEventListener("error", () => addLog("warning", "discord", "Discord Gateway connection was interrupted", "The bot will reconnect automatically."));
  }

  async message(raw: string) {
    let packet: { op?: number; d?: unknown; s?: number; t?: string };
    try { packet = JSON.parse(raw) as typeof packet; } catch { return; }
    if (packet.s != null) this.sequence = packet.s;
    if (packet.op === 10) {
      const interval = Number((packet.d as JsonObject)?.heartbeat_interval || 45000);
      this.heartbeat = setInterval(() => this.send({ op: 1, d: this.sequence }), interval);
      this.send({
        op: 2,
        d: {
          token: this.provider.apiKey,
          intents: 1,
          properties: { os: "linux", browser: "bookshelf-arr", device: "bookshelf-arr" },
        },
      });
      return;
    }
    if (packet.op === 7 || packet.op === 9) {
      this.socket?.close();
      return;
    }
    if (packet.op !== 0) return;
    if (packet.t === "READY") {
      const user = ((packet.d as JsonObject)?.user || {}) as JsonObject;
      addLog("info", "discord", `Discord bot ${String(user.username || "Bookshelf-arr")} is online`, `Listening for /audiobook in server ${setting(this.provider, "guildId")}.`);
    }
    if (packet.t === "INTERACTION_CREATE") void handleInteraction(this.provider, packet.d as DiscordInteraction);
  }

  send(payload: unknown) {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(payload));
  }

  scheduleReconnect() {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    if (this.stopped || this.reconnect) return;
    this.reconnect = setTimeout(() => {
      this.reconnect = null;
      void this.start();
    }, 5000);
  }

  failed(error: unknown) {
    addLog("error", "discord", "Discord bot could not start", error instanceof Error ? error.message : String(error), "DISCORD_BOT_START_FAILED", "Run the Discord connection test and check the bot token, Application ID, and Server ID.");
    this.scheduleReconnect();
  }

  stop() {
    this.stopped = true;
    if (this.heartbeat) clearInterval(this.heartbeat);
    if (this.reconnect) clearTimeout(this.reconnect);
    this.socket?.close();
  }
}

async function handleInteraction(provider: ProviderSecretRecord, interaction: DiscordInteraction) {
  try {
    for (const [key, item] of pending) if (item.expiresAt < Date.now()) pending.delete(key);
    const accessError = validateInteractionAccess(provider, interaction);
    if (accessError) {
      await respond(provider, interaction, { type: 4, data: { content: accessError, flags: 64 } });
      return;
    }
    if (interaction.type === 3) {
      await handleButton(provider, interaction);
      return;
    }
    if (interaction.type !== 2) return;
    if (interaction.data?.name === "audiobook-status") {
      await respond(provider, interaction, { type: 5 });
      await syncDownloadJobs();
      const seen = new Set<string>();
      const recent = listJobs(50).filter((job) => {
        if (job.status === "removed") return false;
        const key = `${job.title}:${job.author}`.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      }).slice(0, 8);
      const content = recent.length
        ? recent.map((job) => {
          const done = Boolean(job.completedAt) || ["completed", "seeding"].includes(job.status);
          const route = job.protocol === "direct" ? "direct download" : clientLabel(job.clientKind);
          return `• **${job.title}${job.author ? ` by ${job.author}` : ""}** — ${done ? "ready in Audiobookshelf" : job.status} via ${route} (${done ? 100 : Math.round(job.progress * 100)}%)`;
        }).join("\n")
        : "Bookshelf-arr has no recent audiobook downloads.";
      await editOriginal(provider, interaction, { content });
      return;
    }
    if (interaction.data?.name !== "audiobook") return;
    await respond(provider, interaction, { type: 5 });
    const title = option(interaction, "title");
    const author = option(interaction, "author");
    const result = await searchAll({ query: title, author, quality: getSettings().quality });
    const choices = result.releases.filter((release) => release.accepted && release.downloadUrl).slice(0, 3);
    if (!choices.length) {
      await editOriginal(provider, interaction, { content: `I couldn’t find an acceptable downloadable match for **${title}**${author ? ` by **${author}**` : ""}. Try a shorter title or check Bookshelf-arr’s Sources page.`, embeds: [], components: [] });
      return;
    }
    const choiceKeys = choices.map((release) => {
      const key = crypto.randomUUID().slice(0, 12);
      pending.set(key, { result: release, book: { title, author: author || release.author }, expiresAt: Date.now() + 15 * 60_000 });
      return key;
    });
    await editOriginal(provider, interaction, {
      content: `I found ${choices.length} strong option${choices.length === 1 ? "" : "s"}. Review the language, format, bitrate, and size, then choose one:`,
      embeds: choices.map((release, index) => ({
        title: `${index + 1}. ${release.title}`.slice(0, 256),
        description: [author && `Author: **${author}**`, `Source: **${release.source}**`, `Language: **${release.language}**`, `Format: **${release.format}**`, release.bitrate && `Bitrate: **${release.bitrate} kbps**`, release.size && `Size: **${formatBytes(release.size)}**`].filter(Boolean).join("\n"),
        color: 0xf97316,
        footer: { text: `Quality score ${release.score}/100${release.qualityNotes.length ? ` · ${release.qualityNotes.slice(0, 2).join(" · ")}` : ""}`.slice(0, 2048) },
      })),
      components: [{ type: 1, components: [
        ...choiceKeys.map((key, index) => ({ type: 2, style: 3, label: `Download option ${index + 1}`, custom_id: `ss:grab:${key}` })),
        { type: 2, style: 2, label: "Cancel", custom_id: `ss:cancel:${choiceKeys[0]}` },
      ] }],
    });
  } catch (error) {
    const detail = error instanceof AppError ? [error.message, error.detail].filter(Boolean).join(" — ") : error instanceof Error ? error.message : String(error);
    const code = error instanceof AppError ? error.code : "DISCORD_COMMAND_FAILED";
    const remediation = error instanceof AppError ? error.remediation : "Review provider and download-client connection tests, then try the slash command again.";
    addLog("error", "discord", "Discord audiobook command failed", detail, code, remediation);
    try {
      const message = error instanceof Error ? error.message : String(error);
      const nextStep = error instanceof AppError && error.remediation ? `\n**Try this:** ${error.remediation}` : "";
      await editOriginal(provider, interaction, { content: `Bookshelf-arr couldn’t finish that request: ${message}${nextStep}`, embeds: [], components: [] });
    } catch { /* Discord may no longer accept this interaction token. */ }
  }
}

async function handleButton(provider: ProviderSecretRecord, interaction: DiscordInteraction) {
  const customId = String(interaction.data?.custom_id || "");
  const [, action, key] = customId.split(":");
  await respond(provider, interaction, { type: 6 });
  const item = pending.get(key);
  if (!item || item.expiresAt < Date.now()) {
    pending.delete(key);
    await editOriginal(provider, interaction, { content: "That confirmation expired. Run `/audiobook` again for a fresh search.", embeds: [], components: [] });
    return;
  }
  pending.delete(key);
  if (action === "cancel") {
    await editOriginal(provider, interaction, { content: "Cancelled — nothing was downloaded.", embeds: [], components: [] });
    return;
  }
  const job = await grabRelease({ result: item.result, book: item.book });
  if (interaction.channel_id) queueDiscordNotification(job.id, interaction.channel_id);
  await editOriginal(provider, interaction, {
    content: `Added **${job.title}** to Bookshelf-arr via **${clientLabel(job.clientKind || job.protocol)}**. Use \`/audiobook-status\` to follow it.`,
    embeds: [], components: [],
  });
}

function validateInteractionAccess(provider: ProviderSecretRecord, interaction: DiscordInteraction) {
  const guildId = setting(provider, "guildId");
  const channelId = setting(provider, "channelId");
  const roleId = setting(provider, "allowedRoleId");
  if (guildId && interaction.guild_id !== guildId) return "This Bookshelf-arr bot is not enabled for this Discord server.";
  if (channelId && interaction.channel_id !== channelId) return "Use the audiobook command in the channel configured in Bookshelf-arr.";
  if (roleId && !interaction.member?.roles?.includes(roleId)) return "You don’t have the Discord role allowed to request downloads.";
  return "";
}

function option(interaction: DiscordInteraction, name: string) {
  return String(interaction.data?.options?.find((item) => item.name === name)?.value || "").trim();
}

async function respond(provider: ProviderSecretRecord, interaction: DiscordInteraction, payload: unknown) {
  await discordJson(provider, `/interactions/${interaction.id}/${interaction.token}/callback`, { method: "POST", body: JSON.stringify(payload) });
}

async function editOriginal(provider: ProviderSecretRecord, interaction: DiscordInteraction, payload: unknown) {
  await discordJson(provider, `/webhooks/${interaction.application_id}/${interaction.token}/messages/@original`, { method: "PATCH", body: JSON.stringify(payload) });
}

function clientLabel(kind: string) {
  return kind === "qbittorrent" ? "qBittorrent" : kind === "realdebrid" ? "Real-Debrid" : kind === "torbox" ? "TorBox" : "direct download";
}

function formatBytes(value: number) {
  const units = ["B", "KB", "MB", "GB", "TB"];
  const index = Math.min(Math.floor(Math.log(Math.max(1, value)) / Math.log(1024)), units.length - 1);
  return `${(value / 1024 ** index).toFixed(index > 1 ? 1 : 0)} ${units[index]}`;
}
