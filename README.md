<div align="center">

<img src="public/og.png" alt="Bookshelf-arr interface" width="820">

# Bookshelf-arr

### Find the right audiobook. Deliver it to your shelf.

Self-hosted audiobook discovery, download orchestration, post-processing, and Discord requests for Docker and ZimaOS.

![Version](https://img.shields.io/badge/version-1.4.0-f5682a?style=flat-square)
![Docker](https://img.shields.io/badge/Docker-ready-2496ED?logo=docker&logoColor=white&style=flat-square)
![Node](https://img.shields.io/badge/Node.js-24-339933?logo=nodedotjs&logoColor=white&style=flat-square)
![Next.js](https://img.shields.io/badge/Next.js-16-black?logo=nextdotjs&style=flat-square)
![License](https://img.shields.io/badge/license-GPL--3.0-blue?style=flat-square)

[Features](#-features) · [Quick start](#-zimaos-quick-start) · [Discord bot](#-discord-bot) · [Updating](#-updating) · [Troubleshooting](#-troubleshooting)

</div>

> [!IMPORTANT]
> Bookshelf-arr is intended only for audiobooks and sources you are legally authorized to access. It does not bypass tracker rules, paywalls, DRM, authentication, or service restrictions.

## ✨ What is Bookshelf-arr?

Bookshelf-arr brings audiobook searching, release comparison, delivery, file preparation, and library organization into one interface. It can search the audiobook indexers configured in Prowlarr, rank releases against a quality profile, and send the selected result through Real-Debrid, TorBox, or qBittorrent.

Finished downloads are organized for Audiobookshelf. Archives can be extracted, unsupported audio converted, missing covers fetched, and Discord users notified when a book is ready—or when every fallback has failed.

## 🚀 Features

| Feature | What it does |
|---|---|
| 🔎 Unified search | Searches Prowlarr, Torznab, Newznab, and LibriVox from one page |
| 📚 Book metadata | Uses Open Library for cleaner titles, authors, years, and folders |
| 🎚️ Quality profiles | Filters and scores by title match, format, bitrate, size, and seeders |
| ☁️ Multiple download clients | Supports Real-Debrid, TorBox, and qBittorrent |
| ↕️ Custom delivery order | Drag clients into the exact order Bookshelf-arr should try |
| 🔁 Automatic fallback | Moves through enabled clients and alternate releases before declaring failure |
| ⏱️ Stalled-download recovery | Gives each release 20 minutes and tries up to three ranked releases |
| 🗜️ Post-processing | Extracts ZIP, RAR, 7z, tar, tgz, and gzip archives |
| 🎧 Audio preparation | Accepts MP3, M4B, and Opus; converts M4A, AAC, FLAC, OGG, WAV, and WMA to M4B |
| 🖼️ Cover artwork | Tries Open Library, Google Books, and iTunes without replacing existing art |
| 🗂️ Library organization | Uses customizable author, series, title, and year folder templates |
| 🤖 Discord bot | Searches, offers three choices, confirms downloads, reports status, and sends completion/failure alerts |
| 🧰 Diagnostics | Human-readable activity logs, connection tests, error details, and suggested fixes |
| 🔐 Self-hosted security | Browser authentication, encrypted credentials, security headers, request limits, and a non-root runtime |

## ⚙️ How it works

```text
Book title / author
        │
        ▼
Open Library metadata ──► Prowlarr / Torznab / Newznab / LibriVox
        │                                  │
        │                                  ▼
        └──────────► score and compare releases
                                           │
                                           ▼
                         Real-Debrid / TorBox / qBittorrent
                                           │
                                           ▼
                        extract → convert → cover → organize
                                           │
                                           ▼
                              Audiobookshelf + Discord notice
```

For torrent requests, Bookshelf-arr follows the enabled client order configured on the **Sources** page. If a route fails, it moves to the next enabled route. If a release remains unfinished for 20 minutes, it cancels that attempt and selects the next-ranked untried release, up to three releases total.

## 📋 Requirements

- A Docker-capable server such as ZimaOS, CasaOS, Linux, or a NAS
- Docker Compose v2
- A writable configuration folder
- A writable download/staging folder
- A writable audiobook-library folder
- At least one search source, normally Prowlarr
- At least one delivery client: Real-Debrid, TorBox, or qBittorrent
- Audiobookshelf is optional, but it is the intended library companion

## 🐳 ZimaOS quick start

### 1. Download and upload

Download the newest ZIP from the repository's **Releases** page, extract it, and upload the project folder to:

```text
/DATA/Bookshelf-arr
```

Existing ShelfSignal installations can continue using `/DATA/ShelfSignal`. Internal Compose and database names remain compatible so upgrades keep the existing configuration.

### 2. Create the environment file

Copy `.env.example` to `.env` and edit only `.env`:

```dotenv
# Host folders
SHELFSIGNAL_CONFIG=/DATA/AppData/shelfsignal
DOWNLOADS_PATH=/DATA/Downloads
AUDIOBOOKS_PATH=/DATA/Media/Audiobooks
TZ=America/New_York

# Bookshelf-arr browser login
APP_USERNAME=admin
APP_PASSWORD=replace-with-a-strong-unique-password

# Permanent secret used to encrypt saved provider credentials
APP_SECRET=replace-with-a-long-random-secret
```

Use a password of at least 12 characters and a permanent random application secret of at least 16 characters. Keep the same `APP_SECRET` after saving providers; changing it makes the previously encrypted provider credentials unreadable.

> [!WARNING]
> Never upload `.env` to GitHub, send it in a support post, or include it in a release archive. Only `.env.example` belongs in the repository.

### 3. Build and start

Sign into the ZimaOS terminal as `root` and run:

```sh
mkdir -p /var/lib/docker/.docker
export DOCKER_CONFIG=/var/lib/docker/.docker
cd /DATA/Bookshelf-arr
docker compose build --no-cache
docker compose up -d
docker compose ps
```

If upgrading in the original location, use `cd /DATA/ShelfSignal` instead.

Wait until the container reports `healthy`, then open:

```text
http://YOUR-SERVER-IP:7373
```

Tailscale users can use the ZimaOS machine's Tailscale IP. Bookshelf-arr does not require a public port forward.

## 🔌 First-time setup

### Prowlarr and audiobook indexers

1. Add and test the audiobook indexers you are authorized to use in Prowlarr.
2. In Bookshelf-arr, open **Sources → Add connection → Prowlarr**.
3. Enter the Prowlarr address reachable from the Bookshelf-arr container, for example `http://192.168.1.20:9696`.
4. Enter the API key from **Prowlarr → Settings → General → Security**.
5. Save and select **Test**.

Do not use `localhost` for another container. A Docker service name works only when both containers share a Docker network. On ZimaOS, the server's LAN address is often the simplest option.

Tracker-specific logins—including AudiobookBay or MyAnonamouse—belong in Prowlarr. Bookshelf-arr searches only the indexers Prowlarr has enabled.

### Download clients

Add one or more clients from **Sources**:

| Client | Purpose |
|---|---|
| Real-Debrid | Caches torrents and downloads completed cloud files into the library |
| TorBox | Handles supported torrent and Newznab/Usenet releases |
| qBittorrent | Downloads torrents directly on the server and reports live progress |

Test every client inside Bookshelf-arr. A qBittorrent client configured only inside Prowlarr is not enough—Bookshelf-arr needs its own tested qBittorrent connection to use it as a fallback route.

On the **Sources** page, drag the clients into the preferred order and toggle individual routes on or off for troubleshooting.

### Paths and Audiobookshelf

Bookshelf-arr and qBittorrent may see the same host directory through different container paths:

- **App paths** are the folders as Bookshelf-arr sees them, normally `/downloads` and `/audiobooks`.
- **qBittorrent paths** are the same folders as qBittorrent sees them.

If both containers use the same internal paths, keep the defaults. Otherwise, enter qBittorrent's paths separately in **Settings**.

Point an Audiobookshelf library at the same host folder used by `AUDIOBOOKS_PATH`.

## 🤖 Discord bot

### Create the bot

1. Create an application in the [Discord Developer Portal](https://discord.com/developers/applications).
2. Open **Bot**, create or reset its token, and store it privately.
3. Copy the **Application ID** from **General Information**.
4. Enable Discord Developer Mode and copy the server ID.
5. Optionally copy a channel ID and allowed role ID to restrict where requests can be made.
6. Invite the application with the `bot` and `applications.commands` scopes.
7. Give it permission to view and send messages in the selected channel.
8. Add **Discord Bot** in Bookshelf-arr, enter the token and IDs, save, and select **Test**.

Bookshelf-arr connects outward to Discord. It does not require an interaction URL, public port, or privileged Discord intent.

### Commands

| Command | Description |
|---|---|
| `/audiobook title:<book> author:<optional>` | Searches enabled sources and offers up to three ranked choices before download confirmation |
| `/audiobook-status` | Shows recent downloads, active delivery clients, progress, completed books, and failures |

Discord receives completion messages after download, extraction, conversion, cover processing, and organization have succeeded. If every route or release fails, it receives a final failure notice.

## 🎚️ Quality and file processing

Quality profiles can control:

- Minimum bitrate
- Preferred format, or **No preference**
- Minimum and maximum file size
- Minimum seeders
- Whether unknown bitrate is allowed
- Whether cover artwork is required

Known MP3, M4B, FLAC, and Opus results can be ranked by format. **No preference** does not add format text to searches and gives supported formats equal baseline treatment.

After a download completes, Bookshelf-arr:

1. Extracts supported archives.
2. Converts unsupported-but-compatible audio to M4B.
3. Confirms that MP3, M4B, or Opus audio is present.
4. Finds missing cover artwork when enabled.
5. Organizes the files using the folder template.
6. Sends the completion notice.

After usable audio is confirmed, Bookshelf-arr waits five seconds and removes the original ZIP, RAR, 7z, or tar-family archive—including multipart RAR pieces—to save space.

> [!CAUTION]
> Removing the source archive means qBittorrent cannot continue seeding that archive. This behavior prioritizes library storage space.

Cover fetching checks Open Library, Google Books, and iTunes in order. Existing `cover.jpg`, `cover.png`, `cover.webp`, `folder.jpg`, or similar artwork is never overwritten. Use **Settings → Find missing covers in library** to scan previously completed books.

## 📁 Folder organization

The default library pattern is:

```text
{author}/{series}/{title} ({year})
```

Example:

```text
/audiobooks/
  Ursula K. Le Guin/
    Earthsea/
      A Wizard of Earthsea (1968)/
        A Wizard of Earthsea.m4b
        cover.jpg
```

Available tokens are `{author}`, `{series}`, `{title}`, and `{year}`. Empty values are removed safely from the generated path.

## ⬆️ Updating

Keep these two things from the existing installation:

- The server's `.env` file
- The persistent `/DATA/AppData/shelfsignal` folder

Replace the other project files with the new release, then run:

```sh
mkdir -p /var/lib/docker/.docker
export DOCKER_CONFIG=/var/lib/docker/.docker
cd /DATA/Bookshelf-arr
docker compose down
docker compose build --no-cache
docker compose up -d
docker compose ps
```

Use `/DATA/ShelfSignal` in the `cd` command if that is the existing project location.

## 💾 Persistent data

Runtime state lives in `/config`, normally mapped to `/DATA/AppData/shelfsignal`:

| Item | Purpose |
|---|---|
| `shelfsignal.db` | Providers, settings, download jobs, and activity history |
| `.secret-key` | Generated encryption key when `APP_SECRET` is not supplied |

Back up the config directory and retain the same `APP_SECRET`. Provider API keys and passwords are encrypted with AES-256-GCM before storage.

## 🛠️ Troubleshooting

Open **Activity** for a human-readable error, technical details, and a suggested next step.

| Error | Typical cause |
|---|---|
| `CONNECTION_FAILED` | Incorrect address/port or unreachable container |
| `CONNECTION_TIMEOUT` | Service, DNS, firewall, or Docker network did not answer in time |
| `QBIT_AUTH_FAILED` | Incorrect qBittorrent Web UI credentials or temporary IP ban |
| `HTTP_401` / `HTTP_403` | Invalid token or insufficient account permission |
| `DOWNLOAD_CLIENT_REQUIRED` | No delivery client is enabled and usable |
| `CLOUD_DOWNLOAD_FAILED` | Expired/unavailable cloud file or storage write failure |
| `ARCHIVE_EXTRACTION_FAILED` | Incomplete, corrupt, or password-protected archive |
| `AUDIO_CONVERSION_FAILED` | Conversion failed or storage is full |
| `AUDIO_FILES_MISSING` | No supported audiobook audio was found |
| `COVER_REQUIRED` | Cover artwork was required but unavailable from all backup catalogs |
| `DISCORD_BOT_START_FAILED` | Invalid Discord token/IDs or Gateway connection failure |

View container logs with:

```sh
docker compose logs --tail=100 shelfsignal
```

The health check uses `/api/health`. When asking for help, sanitize logs and never post tokens, passwords, `.env`, or the database.

## 🔐 Security

- Keep Bookshelf-arr on a trusted LAN or VPN such as Tailscale.
- Do not forward port `7373` directly to the public internet.
- Use unique values for `APP_PASSWORD` and `APP_SECRET`.
- Never commit `.env`, exported databases, provider tokens, or diagnostic dumps.
- Give the container access only to its config, staging, and audiobook folders.
- Do not mount the Docker socket or broad host directories.
- Keep Docker, ZimaOS, Bookshelf-arr, Prowlarr, qBittorrent, and connected services current.
- Treat archive and media contents as untrusted input.

See [SECURITY.md](SECURITY.md) for vulnerability reporting and deployment guidance.

## 🧑‍💻 Development

Node.js 22.13 or newer is required. The production Docker image uses Node.js 24.

```sh
pnpm install --frozen-lockfile
pnpm lint
pnpm build
pnpm test
```

The production service listens on port `7373`. Local Next.js development uses its normal development port.

## 🤝 Contributing

Bug reports, feature requests, documentation improvements, and pull requests are welcome. Please:

1. Remove credentials and personal information from screenshots and logs.
2. Explain the expected behavior and the observed behavior.
3. Include the Bookshelf-arr version and delivery client involved.
4. Run lint, build, and integration tests before submitting code changes.

Security vulnerabilities should be reported privately through GitHub Security Advisories rather than a public issue.

## 📄 License

Bookshelf-arr is licensed under the [GNU General Public License v3.0](LICENSE). You may use, study, modify, and redistribute it under the terms of that license. Distributed modified versions must remain available under the same license.

## ⚖️ Legal notice

Bookshelf-arr is a search, orchestration, and file-management tool. It does not host audiobook files, provide tracker accounts, bypass DRM, or grant permission to obtain copyrighted material. Users are responsible for complying with applicable laws, source rules, account terms, and copyright permissions.

<div align="center">

If Bookshelf-arr is useful to you, consider starring the repository and sharing constructive feedback.

</div>
