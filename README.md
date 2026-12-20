# Riffle — A Calm, Swipe-First RSS Reader

[![CI](https://github.com/KipshidzeNikoloz/riffle/actions/workflows/ci.yml/badge.svg)](https://github.com/KipshidzeNikoloz/riffle/actions/workflows/ci.yml)
[![Docker](https://github.com/KipshidzeNikoloz/riffle/actions/workflows/docker-publish.yml/badge.svg)](https://github.com/KipshidzeNikoloz/riffle/actions/workflows/docker-publish.yml)

> A self-hosted RSS reader with no unread lists, no folders, and no inbox guilt — just a continuous, tastefully tuned stream of independent blogs you can skim as hero cards, flip through like a carousel, or open into a full reader.

---

## What it is

Traditional RSS readers treat blogs like email: folders on the left, bold unread counters everywhere (`614 unread`), and an unspoken demand that you "clear your inbox." Because falling behind feels like homework, most people eventually quit RSS — even though independent blogs contain some of the most thoughtful, human writing on the internet.

**Riffle** borrows the effortless *entry* of short-form feeds (open the app → pick a few topics once → immediately start swiping through great posts) and pairs it with a calm, magazine-like reading experience built specifically for text.

### Why it matters

- **Zero decision fatigue:** You never stare at a list of 400 headlines. You land directly on one beautifully presented post.
- **Zero guilt:** No "unread" count and no "mark all as read." Dip back into the river whenever you like.
- **Reads at your pace:** Every post starts as a **Hero Card** (a cover with a generous opening excerpt). Swipe vertically between posts, flick horizontally through paginated **Carousel** slides, or open the clean full-page **Reader**.
- **Discovery without the algorithmic swamp:** A transparent, local-first taste model learns from the topics and writers you linger on, with curated starter packs and blogroll links to introduce new independent voices.

---

## Features

- **For You | Following** streams with onboarding (pick 3+ topics or import OPML).
- **114 curated independent feeds across 12 topics** in `backend/seed_feeds.json`, with a curated blogroll graph and a **Browse all blogs** directory with topic filters, search, and inline Follow/Read latest actions.
- **Hero Card + Carousel + Full Reader** reading loop in the Amber Tide glass-card design, with reserved cover-image space when an article has one, a visible Read action, responsive deep-dive highlight trailers, and per-device pagination.
- **Publication-style blog profiles** with cover masthead, bio/topics, Follow/Read latest/Visit site/Mute actions, latest posts, related blogs, and clickable blog identity across cards, scoped headers, and reader bylines.
- **Reader profiles & social layer:** editable display name/bio/website, opt-in public reader profiles (`/u/:username`), shared saved shelf/highlights, followed-blog lists (visible feeds only) with privacy toggles, one-click Share profile that shares only the profile card until shelves are enabled, owner-preview labeling, persistent share-link fallback, and reader-to-reader follow actions without follower counts (`GET /api/readers/following` lists the current user’s followed readers with minimal display fields).
- **Discovery hub, curated packs & daily deck:** static `backend/seed_packs.json` packs with pack-follow/OPML, an algorithmic daily story/pick of day, and a deterministic per-user daily discovery deck with topic filters and private undoable dismissals; mobile Hub navigation tabs are shared across Profile, Browse (including packs/deck), and Saved.
- **Tune drawer & Settings:** Familiar ↔ Surprise me exploration dial, article length, topic selection, followed/muted blogs, theme (Archival Paper / Espresso), reader preferences (font, Small/Medium/Large text size, card metadata, reduced motion), feed health/status, imported feeds with pause/remove/backfill progress, admin catalog backfill status, OPML import/export, and account settings (profile fields, public-profile/shared-shelf/highlights/following toggles, password, admin account creation/management, export).
- **Saved shelf + private History:** Saved, Highlights, Liked, Continue (device-local reading positions), and History tabs with search, removal Undo for highlights/saves, and clear-history.
- **Search (Ctrl/⌘K)** across cached articles and blogs with article/blog pagination, result deduplication, offline fallback, and restoration after closing a reader; plus **Like, Save, Follow, Mute, Less like this** actions with Undo.
- **Header Account menu & accounts/sessions:** first-run admin setup (optional `RIFFLE_SETUP_TOKEN`, with setup-token field in the setup screen), admin account management, per-user change-password, HttpOnly session cookies, and layered login/password rate limits.
- **OPML import/export**, RSS/Atom/JSON feed ingestion, article extraction (Trafilatura plus basic fallback, boilerplate/ad cleanup), readable normalized blocks, and reader boilerplate cleanup.
- **Installable offline-capable PWA** with bounded service-worker app shell that protects precached shell assets from eviction (network-first code/styles, stale-while-revalidate fonts/icons), persistent update-reload prompt, lean cached deck, full saved snapshots, and queued offline actions (events, taste, highlights, notes) that sync when online. Local caches/queues are cleared automatically when switching accounts or logging out (synced across tabs), and sessions rejected with 401 stop background polling.
- **Hardened self-hosted backend:** strict HTML sanitizer, CSP, SSRF guard with DNS-pinned transport, streamed fetch size caps, validated raster image proxy with concurrency bounds, CSRF/content-type/Origin guards on mutating API routes, rate limiting, OPML entity/DOCTYPE rejection, transactional SQLite migrations with pre-upgrade backups, gzip compression, and static cache headers.

---

## Run the Self-Hosted App

Requires Python 3.13 (matching the Docker image and CI).

### Local Python

```bash
# run from the repository root
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
uvicorn backend.app:app --host 127.0.0.1 --port 8768
# Open http://127.0.0.1:8768
```

Data lives in `./data` by default (SQLite WAL at `data/riffle.db`). Override with `RIFFLE_DATA_DIR`; set `RIFFLE_DISABLE_STARTUP_SYNC=1` to skip the initial background feed fetch (useful for development or offline demos), and `RIFFLE_SYNC_BATCH_LIMIT` to cap how many due feeds each background/manual sync pass polls (default `200`). `RIFFLE_SYNC_RUN_RETENTION` bounds stored sync-run history (default `200`). Optional article pruning is disabled by default: set `RIFFLE_ARTICLE_RETENTION_DAYS` to a positive number to remove old articles that are not saved, highlighted, liked, in reading history, or referenced by legacy saves.

If you serve Riffle through a reverse proxy or another origin, add the external origin(s) as a comma-separated list in `RIFFLE_ALLOWED_ORIGINS`. `RIFFLE_TRUST_PROXY_HEADERS=1` trusts only `X-Forwarded-Proto`/`X-Forwarded-For` (never `X-Forwarded-Host`) for cookie security and client IPs, so set it only behind a trusted proxy that overwrites those headers; if your proxy rewrites the `Host` header, configure `RIFFLE_ALLOWED_ORIGINS` for the public origin. Set `RIFFLE_SETUP_TOKEN` before first boot to require a setup token when creating the initial admin account.

> **Accounts:** On first run you create the admin account, then optional additional accounts from Tune (closed registration). Admins can remove accounts in Tune; every account can change its password there. Each account has its own taste, saved shelf, imported feeds, and server-persisted data; sessions use HttpOnly `SameSite=Lax` cookies (`Secure` when served over HTTPS). Mutating API calls require a same-origin `Origin` header. Use HTTPS/Tailscale behind a reverse proxy when exposing beyond localhost/LAN; set `RIFFLE_TRUST_PROXY_HEADERS=1` only behind a trusted proxy that overwrites `X-Forwarded-Proto` and `X-Forwarded-For`, and configure `RIFFLE_ALLOWED_ORIGINS` if the proxy rewrites `Host`.
>
> **Offline/PWA requires a secure context:** Service-worker caching and install prompts work on `https://` (including Tailscale HTTPS) and `localhost`/`127.0.0.1`. On plain `http://LAN-IP` the app still works online but offline caching is disabled and the stream shows an honest dismissible notice.
>
> **Container user:** The image entrypoint (PID 1, root) verifies/chowns `RIFFLE_DATA_DIR` (default `/data`) without following symlinks, then drops to unprivileged user `riffle` (UID/GID 1000); application code stays root-owned and read-only to the runtime user.

### Docker (single container)

Container images are built and published to GitHub Container Registry (`linux/amd64` and `linux/arm64`) only after the full CI workflow succeeds on `main` or on `v*` tags.

```bash
docker compose up -d
# Open http://127.0.0.1:8768
```

The example `docker-compose.yml` pulls `ghcr.io/kipshidzenikoloz/riffle:latest`, publishes `8768` on all interfaces by default (set `RIFFLE_BIND=127.0.0.1` in `.env` for loopback-only or restrict with firewall/Tailscale), mounts the host `./data` bind mount at `/data`, and sets `RIFFLE_DATA_DIR=/data`. It also runs with a read-only root filesystem (`read_only: true` plus a writable `/tmp` tmpfs), drops all Linux capabilities except the minimal set the root entrypoint needs to chown `/data` and drop privileges, and enables `no-new-privileges`; only the `./data` bind mount is persistent writable state. Copy `.env.example` to `.env` to configure `RIFFLE_BIND`, `RIFFLE_SETUP_TOKEN`, `RIFFLE_ALLOWED_ORIGINS`, and `RIFFLE_TRUST_PROXY_HEADERS`.

Riffle must be served at the root of its origin (`https://riffle.example.com/`); sub-path hosting (`https://example.com/riffle/`) is not supported. See [docs/deployment.md](docs/deployment.md) for Caddy/nginx/OpenResty reverse-proxy examples (including HSTS and `/sw.js` no-cache rules), TLS, security headers, health checks, backup/restore, and upgrade/rollback guidance.

Back up before upgrading, then pull and recreate:

```bash
docker compose pull && docker compose up -d
```

Pin a release tag (`vX.Y.Z`) instead of `latest` for deliberate upgrades; `latest` follows `main` after CI succeeds. Before migrating an existing database, Riffle writes a pre-migration backup at `/data/riffle.db.v<old>.bak`. Migrations are forward-only; restore that backup and the previous image version if an upgrade fails.

To build from source instead, run `docker build -t riffle:local .` and set `image: riffle:local` in the compose file. Published images also carry branch, commit-SHA, and semver tags. The image includes a healthcheck against `/api/health`; `/api/ready` additionally reports database readiness/schema state.

### Backup, Restore & Data Export

SQLite runs in WAL mode, so use SQLite’s online backup API (or stop the container before copying) instead of copying only `riffle.db` while it is live. From the running container (run as the unprivileged `riffle` user so the backup is writable as non-root):

```bash
docker compose exec -T -u riffle riffle python -c "import sqlite3; src=sqlite3.connect('/data/riffle.db'); dst=sqlite3.connect('/data/riffle-backup.db'); src.backup(dst); dst.close(); src.close()"
```

The example compose file uses a host bind mount (`./data:/data`), so the backup file appears at `./data/riffle-backup.db` on the host and survives `docker compose down` (do not use `-v` unless you intend to remove it). Startup chowns the data directory for UID/GID 1000, which can take a moment on large data directories. To restore: stop the service, replace `data/riffle.db` with the backup, delete stale `data/riffle.db-wal` and `data/riffle.db-shm` files, then start the service again.

Per-user data (profile, taste, saved rows/snapshots, highlights, reading history, and imported feed metadata) can be downloaded as JSON from the **Account menu → Download backup** (or **Settings → Data & Privacy → Download backup**) or `GET /api/export` while signed in.

### Opt-in Sitemap Backfill

Riffle never scrapes arbitrary sites. Owners of imported feeds can start an opt-in sitemap backfill from the **Backfill** button in Tune; admins can backfill curated catalog feeds via **Tune → Feed health → Backfill a catalog feed** (or any feed's Backfill button where shown). The API is `POST /api/feeds/{id}/backfill` (`{"sitemapUrl": "...", "maxItems": 20}`; sitemap must be on the feed's site host) and inspect progress with `GET /api/feeds/{id}/backfill`. Runs respect `robots.txt`, cap items to 1–50, pace article fetches (1s minimum plus robots crawl-delay), verify page/redirect hosts, skip already-stored full articles, and record cursor/progress/errors.

### Run Backend Tests

```bash
pip install -r requirements-dev.txt
PYTHONPATH=. pytest -q tests/
find web -name "*.js" -print0 | xargs -0 -n1 node --check
node tests/test_frontend_queue.mjs
node tests/test_frontend_paginator.mjs
node tests/test_frontend_pwa.mjs
node tests/test_frontend_amber.mjs
```

---

## Project Layout

| Path | What it contains |
|---|---|
| `backend/` | Starlette API, SQLite WAL persistence, RSS/Atom/JSON parsing, Trafilatura extraction, ranking, background sync worker, SSRF/CSRF guards, curated `seed_feeds.json`. |
| `web/` | Live PWA frontend (HTML/CSS/ES modules), service worker, manifest, icons. |
| `tests/` | Pytest suite covering API, extraction, parsing, SSRF, OPML, sync and persistence. |
| `docs/` | Product vision, UI/UX, data model, and discovery/ranking documentation. |

---

## Document Map

| Document | What it covers |
| :--- | :--- |
| [01-product-vision-and-principles.md](docs/01-product-vision-and-principles.md) | Core thesis, reader personas, intentional non-goals, reading loop, and non-commercial health metrics. |
| [02-ui-and-ux-spec.md](docs/02-ui-and-ux-spec.md) | Full UI/UX blueprint combining the **Hero Card** and **Horizontal Carousel**, full reader mode, gesture/keyboard map, wireframes, calm visual system, onboarding, and Tune drawer. |
| [03-data-and-app-model.md](docs/03-data-and-app-model.md) | Domain entities, schemas, client/server split, and the RSS-to-Card/Carousel content transformation pipeline. |
| [04-discovery-and-ranking-engine.md](docs/04-discovery-and-ranking-engine.md) | Cold-start starter packs, transparent scoring math, the 10-card Deck Composer, the Blogroll Discovery Graph, and anti-firehose safeguards. |
| [deployment.md](docs/deployment.md) | Docker env vars, reverse-proxy/TLS examples, root-origin hosting, health checks, backups, and upgrade/rollback notes. |

## License

MIT — see [LICENSE](LICENSE).

---

## The Core Loop at a Glance

```text
  [ Pick 3–5 Vibes Once ]
            │
            ▼
  ┌───────────────────────┐
  │   SLIDE 0: HERO CARD  │ ◄──── Vertical Swipe (Up/Down) = Next / Previous Post
  │  Cover · Excerpt · Meta │
  └──────────┬────────────┘
             │
     ┌───────┴──────────────────────────┐
     │                                  │
     ▼ Horizontal Swipe (Left/Right)    ▼ Tap "Read Full" / Pull Up
  ┌─────────────────────────┐       ┌─────────────────────────┐
  │   CAROUSEL SLIDES 1..N  │       │   FULL READER OVERLAY   │
  │  Paginated bite-sized   │       │  Continuous long-form   │
  │  zine pages (no scroll  │       │  reading for deep dives │
  │  conflict!)             │       │  & code-heavy essays    │
  └─────────────────────────┘       └─────────────────────────┘
```
