# Security policy

## Supported versions

Security fixes are provided for the newest Bookshelf-arr release. Upgrade before reporting behavior from an older package.

## Reporting a vulnerability

Please do not publish credentials, exploit details, or a working proof of concept in a public issue. After the GitHub repository is published, use its private security-advisory form. Include the affected version, deployment type, reproduction steps, impact, and sanitized logs. Rotate any credential that may have been exposed.

## Deployment guidance

- Keep Bookshelf-arr on a trusted LAN or VPN. Do not forward port 7373 directly from the public internet.
- Set unique `APP_PASSWORD` and `APP_SECRET` values. Store the only working `.env` on the server, never in the repository or release archive.
- Treat anyone who can sign in as a trusted administrator: provider addresses can intentionally reach services on the Docker host and private network.
- Give the container access only to its config, staging, and audiobook directories. Do not mount the Docker socket or broad host directories.
- Keep Docker, ZimaOS, qBittorrent, Prowlarr, the debrid services, and the Bookshelf-arr image current.
- Review source licenses and service terms. Use the software only for content you are authorized to access.

## Built-in protections

Provider secrets are encrypted with AES-256-GCM before SQLite storage. The container runs the application as an unprivileged user, drops unnecessary Linux capabilities, and applies browser-authentication, same-origin mutation checks, anti-framing, content-type, referrer, permissions, and request-size protections. Service URLs and folder templates are validated, archive/conversion commands do not invoke a shell, and the release package excludes `.env` and runtime data.

No self-hosted service is risk-free. Put an HTTPS reverse proxy with stronger identity controls in front of Bookshelf-arr if it must be reachable beyond a private VPN.
