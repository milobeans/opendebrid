<div align="center">

# OpenDebrid

**Fetch once. Keep it yours.**

A free, local-first download cache and media streamer for content you are authorized to access.

[Features](#what-it-does) · [Quick start](#quick-start) · [Security](#security-model) · [API](#http-api)

</div>

OpenDebrid gives one machine a tidy queue for direct downloads and BitTorrent transfers, then serves completed media back with browser-friendly byte ranges. It has no subscription, hosted account, analytics, or external control plane.

> [!IMPORTANT]
> OpenDebrid is not a premium-host bypass, paywall circumvention tool, DRM remover, or public torrent cache. It does not provide someone else's paid infrastructure for free. Use it only for files you own, public-domain or freely licensed material, and sources you are authorized to access.

## What it does

- Resumable HTTP and HTTPS downloads with safe redirect handling
- Magnet links and `.torrent` files through a private managed aria2 process
- Persistent queue with pause, resume, retry, cancellation, and deduplication
- Local cache and library that survive restarts
- HTTP Range streaming for completed audio and video
- Responsive web interface with live progress over server-sent events
- Localhost-only defaults; token authentication is required for non-loopback binds
- URL and path validation, private-network blocking, upload limits, and no telemetry
- Docker packaging and a small JSON HTTP API

### Honest comparison

| Capability | OpenDebrid |
| --- | --- |
| Direct HTTP(S) downloads | Yes |
| Authorized magnet / `.torrent` downloads | Yes |
| Download-once local cache | Yes |
| Range-based media streaming | Yes |
| Persistent queue and resume | Yes |
| Premium file-hoster unlocking | **No** — it never bypasses plans, limits, or paywalls |
| Shared cloud cache or CDN | **No** — storage and bandwidth come from your machine |
| DRM removal | **No** |
| Cost | Free and open source; you provide hardware, storage, and network access |

## Quick start

### Docker (easiest)

Docker includes Node.js and aria2. The Compose port is exposed only on your machine.

```bash
git clone https://github.com/milobeans/opendebrid.git
cd opendebrid
docker compose up --build -d
```

Open [http://127.0.0.1:8787](http://127.0.0.1:8787) and enter the default local token `opendebrid-local`. Set a strong token before exposing the service to any network:

```bash
HC_API_TOKEN="$(openssl rand -hex 24)" docker compose up --build -d
```

Use named-volume commands to see where Docker stores the library:

```bash
docker volume inspect opendebrid_opendebrid-downloads
```

### Run from source

Requirements:

- Node.js 22 or newer
- aria2 1.36 or newer (`brew install aria2`, `apt install aria2`, or equivalent)

```bash
git clone https://github.com/milobeans/opendebrid.git
cd opendebrid
npm ci
npm run build
npm start
```

Open [http://127.0.0.1:8787](http://127.0.0.1:8787). Downloads go to `./downloads` and private job state goes to `./state`.

For development, use `npm run dev`.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `HC_HOST` | `127.0.0.1` | Listen address. A token is mandatory for any non-loopback address. |
| `HC_PORT` | `8787` | HTTP port. |
| `HC_DOWNLOAD_DIR` | `./downloads` | Completed and partial content. |
| `HC_STATE_DIR` | `./state` | Queue state and uploaded torrent metadata. |
| `HC_MAX_CONCURRENT` | `2` | Concurrent transfers, from 1 to 16. |
| `HC_API_TOKEN` | unset | Bearer/UI token. Required outside localhost. |
| `HC_ALLOW_PRIVATE_NETWORKS` | `false` | Permit direct downloads from private or special-use IPs. |
| `HC_MAX_DOWNLOAD_BYTES` | `107374182400` | Per-job limit (100 GiB by default). |
| `HC_ARIA2_PATH` | `aria2c` | aria2 executable path. |
| `HC_LOG_LEVEL` | `info` | Fastify/Pino log level. |

See [`.env.example`](.env.example) for a starter configuration. Environment files are intentionally ignored by Git.

## How it works

```text
Browser UI ── JSON + SSE ──> OpenDebrid server ──> local job store
                                  │
                     ┌────────────┴────────────┐
                     │                         │
              HTTP downloader          private aria2 RPC
                     │                         │
                     └────────────┬────────────┘
                                  v
                          local download cache
                                  │
                          HTTP Range streaming
```

The server owns the queue and starts aria2 with an ephemeral random RPC secret on `127.0.0.1`. Torrent uploads are stored with owner-only permissions. aria2 stops seeding when a transfer completes. Direct downloads use `.part` files, validators, and Range requests to resume safely.

## Security model

OpenDebrid is designed for a trusted single-user machine or private home server:

- The default listener is `127.0.0.1`; changing it requires `HC_API_TOKEN`.
- Browser authentication exchanges the token for an HTTP-only, same-site session cookie.
- Direct URLs accept only HTTP(S), reject embedded credentials, validate every redirect, and block private, loopback, link-local, multicast, and special-use addresses by default.
- Paths are resolved under the configured data roots and filenames are normalized.
- Torrent uploads are limited to 10 MiB and request bodies to 11 MiB.
- API logs redact authorization, cookies, submitted URLs, magnets, and tokens.
- The container runs as an unprivileged user with a read-only root filesystem and all Linux capabilities dropped.

This is not a hardened multi-tenant service. Put a TLS reverse proxy in front of it before remote use, choose a strong token, keep Node/aria2 current, and do not expose the aria2 RPC port.

Please report vulnerabilities privately as described in [`SECURITY.md`](SECURITY.md).

## HTTP API

When authentication is enabled, send `Authorization: Bearer <token>` or authenticate through the web UI.

| Method | Route | Purpose |
| --- | --- | --- |
| `GET` | `/api/health` | Liveness check |
| `GET` | `/api/config` | Non-secret public configuration |
| `GET` | `/api/jobs` | List jobs |
| `POST` | `/api/jobs/http` | Add `{ "url": "https://…" }` |
| `POST` | `/api/jobs/magnet` | Add `{ "magnet": "magnet:?…" }` |
| `POST` | `/api/jobs/torrent` | Upload one multipart `.torrent` file |
| `POST` | `/api/jobs/:id/pause` | Pause a transfer |
| `POST` | `/api/jobs/:id/resume` | Resume or retry a transfer |
| `POST` | `/api/jobs/:id/cancel` | Cancel a transfer, retaining partial files |
| `DELETE` | `/api/jobs/:id` | Remove a job and its files (`?deleteFiles=false` retains data) |
| `GET` | `/api/events` | Live server-sent event stream |
| `GET` | `/stream/:id/:fileIndex` | Stream a completed file with Range support |

Submitted source URLs and absolute filesystem paths are never returned by the API.

## Verification

```bash
npm run check
npm audit --audit-level=high
docker build -t opendebrid:local .
```

The test suite covers URL and path security, byte ranges, atomic state persistence, complete HTTP downloads, and Range-based resume behavior. CI repeats those checks and builds the production container.

## Project status

OpenDebrid is an early `0.1.0` release. Browser playback depends on codecs supported by the browser; OpenDebrid does not transcode media. Contributions that strengthen lawful self-hosting, interoperability, accessibility, and security are welcome.

## License

[MIT](LICENSE)
