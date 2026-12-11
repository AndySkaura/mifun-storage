# Mifan Storage （米饭云盘）

[![GitHub stars](https://img.shields.io/github/stars/AndySkaura/mifun-storage?style=flat)](https://github.com/AndySkaura/mifun-storage/stargazers)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Docker Pulls](https://img.shields.io/docker/pulls/andyskaura/mifun-storage)](https://hub.docker.com/r/andyskaura/mifun-storage)
[![CI](https://github.com/AndySkaura/mifun-storage/actions/workflows/docker-publish.yml/badge.svg)](https://github.com/AndySkaura/mifun-storage/actions/workflows/docker-publish.yml)

[简体中文](README.md) · English

**Keywords**: Telegram image hosting · self-hosted image host · Markdown image hosting · small file storage

Mifan Storage is a small-file storage system built on a Telegram Channel. It offers effectively unlimited capacity without consuming any local or server disk space, and works especially well as a **personal image host / Markdown image host** for long-term hosting of images used in blogs, notes, and forums:

- Live demo: [https://p.kuraa.cc](https://p.kuraa.cc) (preview only; the demo runs on a backup server)
- Docker image: [andyskaura/mifun-storage](https://hub.docker.com/r/andyskaura/mifun-storage)

![Mifan Storage UI preview](https://raw.githubusercontent.com/AndySkaura/mifun-storage/main/assets/a6df08d1-83e9-4010-a5a6-4005c52e0a57.png)

- SQLite or MySQL stores only directories, file metadata, and Telegram mappings;
- File binaries live exclusively in the Telegram Channel;
- Uploads and downloads are streamed with Node.js streams — no local temp files;
- Multiple storage locations with per-location anonymous access levels (hidden / read / write), optional access passwords, and admin authentication;
- No multi-user account system or file deduplication — designed for personal or small-team self-hosting.

## Requirements

- Node.js 20+
- A Telegram Bot
- A Telegram Channel for file storage

SQLite is built in and used by default; no database installation is needed. MySQL 8.x is supported when you want to connect an existing database.

Add the Bot to the Channel and grant it the "Post messages" permission. Channel IDs typically look like `-1001234567890`.

> **Important: Telegram Bot API file size limits**
>
> This project uses the official Telegram Bot API by default, so a single file is limited to **50 MiB** for uploads and **20 MiB** for downloads. These limits come from the Telegram Bot API, not from this project. Raising `MAX_UPLOAD_SIZE` / `MAX_DOWNLOAD_SIZE` cannot bypass them; only lower them if needed. To exceed these limits you would need to self-host a [Telegram Bot API Server](https://github.com/tdlib/telegram-bot-api) and adapt the integration, which is out of scope for this project.

## Use cases

### Image hosting (recommended)

Image hosting is the core use case. Uploaded images can be embedded in web pages or Markdown through public preview URLs; originals and thumbnails are stored in the Telegram Channel while the app server only streams them through, so no local disk space is required.

Typical uses:

- **Blog & static-site image hosting**: cover images, article illustrations, site assets;
- **Markdown note image hosting**: external image links for Obsidian, Typora, and similar tools;
- **Forum & profile images**: screenshots, avatars, showcase images with low traffic;
- **Automated screenshot archiving**: monitoring screenshots, test screenshots, report images.

After a successful upload, the `contentToken` in the response is a stable, unguessable access credential for that file. Use `https://your-domain/api/files/content/<contentToken>/preview` as the image URL. Content URLs never expose sequential file IDs and are suitable for long-term CDN caching.

This project targets low-concurrency personal or small-team image hosting. It does not provide a CDN, image compression/resizing, format conversion, hotlink protection, or high availability, and is not recommended as a public high-traffic image host.

### Other small-file storage

- **Log archiving**: application logs, server logs, audit records;
- **Personal cloud drive**: documents, e-books, config files, code snippets;
- **Automation archives**: scheduled reports, monitoring snapshots, build artifacts;
- **Cold backups**: infrequently accessed data that must remain downloadable.

"Unlimited" here means files keep being stored in the Telegram Channel; it is not a promise of truly infinite capacity, availability, or SLA. Per-file Bot API limits still apply, and metadata depends on your local SQLite/MySQL database. This project is not suitable as a high-concurrency cloud drive, multi-user collaboration platform, or random-access object store.

## Quick start

```bash
cp .env.example .env
npm install
npm run dev
```

Fill in a real `TELEGRAM_BOT_TOKEN` and `TELEGRAM_STORAGE_CHAT_ID` in `.env`. The default address is `http://localhost:3000`. When `DATABASE_URL` is unset or empty, the database is created automatically at `data/mifun-storage.db` with tables and seed data initialized on first start. In production you may set `SITE_URL=https://your-domain` so canonical URLs, Open Graph tags, `robots.txt`, and `sitemap.xml` use absolute addresses. Set `ABOUT_ENABLED=false` to disable the statistics page, its API, and the homepage statistics entry (default: `true`).

Production:

```bash
npm run build
npm start
```

With MySQL configured, run migrations after first deployment and after schema changes:

```bash
npm run prisma:deploy
```

## Docker deployment

Docker Hub image: [andyskaura/mifun-storage](https://hub.docker.com/r/andyskaura/mifun-storage)

```bash
mkdir mifun-storage
cd mifun-storage
curl -O https://raw.githubusercontent.com/AndySkaura/mifun-storage/main/docker-compose.yml
curl -o .env https://raw.githubusercontent.com/AndySkaura/mifun-storage/main/.env.example
# edit .env: set TELEGRAM_BOT_TOKEN and TELEGRAM_STORAGE_CHAT_ID
docker compose up -d
```

Compose pulls `andyskaura/mifun-storage:latest`, injects configuration from `.env`, persists the SQLite database in the `mifun-storage_data` volume, publishes port `3000`, and restarts the service after Docker/host restarts. Update with `docker compose pull && docker compose up -d`. Never run `docker compose down -v` unless you intend to delete the data volume.

## Security notes

- **Admin authentication**: when `ADMIN_TOKEN` is unset, admin auth is disabled and all operations allow anonymous access. When set, destructive and management operations require `Authorization: Bearer <ADMIN_TOKEN>`. Use a 32-byte random value in production (`openssl rand -hex 32`). The web UI keeps the token only in the current tab's `sessionStorage`.
- **Storage locations**: each location has an anonymous access level — `hidden` (invisible unless unlocked with its password), `read` (browse/search/preview/download), or `write` (also upload and modify). Location passwords are stored as salted `scrypt` hashes; changing or clearing a password immediately invalidates previously issued unlock tokens.
- **Content tokens**: `contentToken` is a 128-bit random 22-character Base64URL bearer credential — anyone with the link can read the file, including files in `hidden` locations. Deleting a file does not purge CDN caches; purge the URL if immediate revocation is required. Admins view hidden content through private URLs that additionally require the admin Bearer token on every request.
- **Rate limiting**: storage-location unlock (10 / 5 min per IP per location), admin verification (20 / 5 min per IP, failures included), and uploads (60 / 10 min per IP) are rate-limited with `429 RATE_LIMITED` responses.
- **Preview isolation**: user-uploaded HTML/SVG previews are served with `Content-Security-Policy: sandbox` so embedded scripts cannot access the site origin (where the admin token lives), and content responses carry `X-Robots-Tag: noindex`.

## API overview

All IDs and file sizes are returned as JSON strings to avoid JavaScript precision loss with MySQL `BIGINT`.

| Endpoint | Description |
|---|---|
| `GET /health` | Health check |
| `GET /api/files` | List a directory (`offset`, `limit`, `sortBy`, `sortOrder` supported) |
| `GET /api/files/search?q=...` | Global name search across directories |
| `POST /api/files/folder` | Create a folder |
| `POST /api/files/upload` | Stream-upload a file (multipart: `parentId`, optional `thumbnail`, then `file`) |
| `GET /api/files/content/<token>/download` | Download by content token |
| `GET /api/files/content/<token>/preview` | Inline preview (images, HTML) |
| `GET /api/files/content/<token>/thumbnail` | JPEG thumbnail |
| `DELETE /api/files/:id` | Soft-delete a file or folder (recursive) |
| `POST /api/files/:id/copy` | Copy a file or folder (reuses the Telegram message) |
| `GET/POST/PATCH/DELETE /api/storage-locations` | Manage storage locations |
| `POST /api/storage-locations/:id/unlock` | Unlock a password-protected location |

See the [Chinese README](README.md) for full API examples, CDN/cache guidance, and deployment details.

## Development

```bash
npm run typecheck
npm test
npm run build
```

The Prisma schema lives in `prisma/schema.prisma`, with the initial migration in `prisma/migrations/20260727000000_init/`.

## License

[MIT](LICENSE)
