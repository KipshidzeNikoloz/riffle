# Deploying & Operating Riffle

Riffle ships as a single container with a SQLite WAL database. The default compose file uses a host bind mount (`./data:/data`) and publishes port `8768` on all interfaces unless `RIFFLE_BIND` is overridden.

## Environment variables

Copy `.env.example` to `.env` and adjust as needed; never commit `.env`.

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `RIFFLE_BIND` | `0.0.0.0` | Host address published by compose. Use `127.0.0.1` behind a local reverse proxy. |
| `RIFFLE_DATA_DIR` | `./data` (local) / `/data` (container) | SQLite and runtime data directory. |
| `RIFFLE_SETUP_TOKEN` | unset | Require this token when creating the first admin account. |
| `RIFFLE_ALLOWED_ORIGINS` | unset | Comma-separated allowed `scheme://host[:port]` origins for mutating API requests (no paths). Needed if a proxy rewrites `Host`. |
| `RIFFLE_TRUST_PROXY_HEADERS` | `0` | Trust rightmost `X-Forwarded-Proto` / `X-Forwarded-For` from a trusted proxy. `X-Forwarded-Host` is never trusted. |
| `RIFFLE_SYNC_BATCH_LIMIT` | `200` | Maximum due feeds polled per background/manual sync pass (1–500). |
| `RIFFLE_SYNC_RUN_RETENTION` | `200` | Number of recent `sync_runs` rows kept; older runs are pruned when recording a sync. |
| `RIFFLE_ARTICLE_RETENTION_DAYS` | `0` | Optional article retention window in days (`0` disables pruning). Pruning never removes articles referenced by saved items, highlights, reading history, liked ids, or legacy saved snapshots. |
| `RIFFLE_DISABLE_STARTUP_SYNC` | unset | Set to `1` to skip initial background feed sync (development/offline demos). |

## Reverse proxy, TLS & hosting

**Serve Riffle at the root of its origin** (`https://riffle.example.com/`). Sub-path hosting (`https://example.com/riffle/`) is not supported: the web app and service worker use root-relative API/asset paths.

Bind the container to loopback (`RIFFLE_BIND=127.0.0.1`), enable `RIFFLE_TRUST_PROXY_HEADERS=1` only behind a trusted proxy that overwrites the forwarded headers, and configure `RIFFLE_ALLOWED_ORIGINS` when the proxy rewrites `Host`.

With `RIFFLE_TRUST_PROXY_HEADERS=1`, the app treats `X-Forwarded-Proto: https` as an HTTPS request: session cookies gain `Secure`, and responses include `Strict-Transport-Security: max-age=31536000; includeSubDomains`. All responses also send `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, `Permissions-Policy: camera=(), microphone=(), geolocation=()`, and HTML responses get a CSP with `form-action 'self'`. API JSON responses use `Cache-Control: no-store`; `/api/image` and `/api/feeds/:id/icon` keep private one-day caching. Do not override those upstream.

Keep those security headers intact at the proxy: do not strip them, and avoid duplicating CSP or `X-Frame-Options` with conflicting values. In nginx/OpenResty, `add_header` directives inside a `location` block replace inherited server-level `add_header` directives; repeat HSTS (and any other headers you add yourself) in locations that define `add_header`, and use `always` so proxy-generated error responses still carry HSTS. Also enable `RIFFLE_TRUST_PROXY_HEADERS=1` only when the proxy overwrites `X-Forwarded-Proto`/`X-Forwarded-For`, otherwise session cookies will not gain `Secure` behind HTTPS.

Caddy (automatic HTTPS; preserves `Host` and sets forwarded headers):

```caddyfile
riffle.example.com {
    encode zstd gzip
    header Strict-Transport-Security "max-age=31536000; includeSubDomains"
    @nocache path /sw.js /manifest.webmanifest
    header @nocache Cache-Control "no-cache"
    reverse_proxy 127.0.0.1:8768
}
```

nginx (preserve the external host; use `$http_host` for nonstandard ports):

```nginx
server {
    listen 443 ssl;
    server_name riffle.example.com;
    # ssl_certificate /path/fullchain.pem;
    # ssl_certificate_key /path/privkey.pem;

    add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;

    location = /sw.js {
        proxy_pass http://127.0.0.1:8768;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        add_header Cache-Control "no-cache" always;
        add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;
    }

    location = /manifest.webmanifest {
        proxy_pass http://127.0.0.1:8768;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        add_header Cache-Control "no-cache" always;
        add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;
    }

    location / {
        proxy_pass http://127.0.0.1:8768;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    }
}
```

OpenResty (explicitly disable `expires` and proxy caching for `/sw.js` and `/manifest.webmanifest`, and keep HSTS in each location that defines `add_header`):

```nginx
server {
    listen 443 ssl;
    server_name riffle.example.com;
    # ssl_certificate /path/fullchain.pem;
    # ssl_certificate_key /path/privkey.pem;

    add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;

    location = /sw.js {
        proxy_pass http://127.0.0.1:8768;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        expires off;
        proxy_no_cache 1;
        proxy_cache_bypass 1;
        add_header Cache-Control "no-cache" always;
        add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;
    }

    location = /manifest.webmanifest {
        proxy_pass http://127.0.0.1:8768;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        expires off;
        proxy_no_cache 1;
        proxy_cache_bypass 1;
        add_header Cache-Control "no-cache" always;
        add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;
    }

    location / {
        proxy_pass http://127.0.0.1:8768;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    }
}
```

Do not configure long-lived proxy caching for `/sw.js` or `/manifest.webmanifest`; a proxy override (for example an OpenResty `expires`/`proxy_cache_valid` or CDN cache rule) can hide service-worker updates for hours. Verify after deployment:

```bash
curl -sI https://riffle.example.com/sw.js | grep -i '^cache-control:'
curl -sI https://riffle.example.com/manifest.webmanifest | grep -i '^cache-control:'
curl -sI https://riffle.example.com/ | grep -i '^strict-transport-security:'
```

Both cache headers must be `no-cache`, and HTTPS responses must include `Strict-Transport-Security`. If the proxy still overrides the service worker cache policy, remove its `expires`/`proxy_cache_valid` rule for those two endpoints and purge any proxy/CDN cache for `/sw.js` after deployment.

Use HTTPS/Tailscale when exposing Riffle beyond localhost/LAN. Service-worker caching and the install prompt require a secure context (`https://`, `localhost`, or `127.0.0.1`); plain `http://<LAN-IP>` works online but not offline.

## Health checks

- `GET /api/health` is the container health endpoint.
- `GET /api/ready` additionally verifies database schema readiness and returns `503` while migrating or unavailable.

## Backup & restore

SQLite runs in WAL mode, so use SQLite's online backup API (or stop the container) instead of copying only `riffle.db` while it is live. From the running container as the unprivileged app user:

```bash
docker compose exec -T -u riffle riffle python -c "import sqlite3; src=sqlite3.connect('/data/riffle.db'); dst=sqlite3.connect('/data/riffle-backup.db'); src.backup(dst); dst.close(); src.close()"
```

The backup appears at `./data/riffle-backup.db` on the host with the example bind mount. Copy dated backups off-host regularly and verify restores.

To restore: stop the service, replace `data/riffle.db` with the backup, delete stale `data/riffle.db-wal` and `data/riffle.db-shm` files, then start the service again. Startup fixes data-directory ownership for UID/GID 1000.

## Upgrades & rollback

1. Take a backup before upgrading.
2. Pull and recreate:

```bash
docker compose pull && docker compose up -d
```

Pin a version tag (for example `vX.Y.Z`) instead of `latest` if you want upgrades to be deliberate; `latest` follows `main` after CI succeeds. Published images also carry branch, commit-SHA, and semver tags.

Verify that the running container is actually the image and commit you expect (the OCI label is populated by CI):

```bash
docker inspect --format '{{.Image}}' riffle
docker image inspect "$(docker inspect --format '{{.Image}}' riffle)" \
  --format '{{index .Config.Labels "org.opencontainers.image.revision"}}'
```

Compare that SHA with `git rev-parse HEAD` (or the expected release tag) and check the container's `/api/health` in the same step. If the label is empty, inspect the resolved image digest from `docker compose images` instead.

Before migrating an existing database, Riffle writes a pre-migration copy at `/data/riffle.db.v<old>.bak` (the first backup for that version is kept). Migrations are forward-only. If an upgrade fails, stop the service, restore the `.vN.bak` file as `data/riffle.db`, remove stale `-wal`/`-shm` files, and start the previous image version.

## Container user, bind mounts & SELinux

The entrypoint runs as root, verifies and chowns `RIFFLE_DATA_DIR` without following symlinks, drops to `riffle` (UID/GID 1000), and runs the app with root-owned read-only code. The example compose file also sets `read_only: true`, drops all capabilities and re-adds only the minimal set the root entrypoint needs (`CHOWN`, `DAC_OVERRIDE`, `SETGID`, `SETUID`), enables `no-new-privileges`, and mounts a writable `/tmp` tmpfs; `/data` is the only persistent writable path, so the startup chown and privilege-drop flow still work and the app runs as UID 1000 with no effective capabilities. On a host where `./data` is already owned by `1000:1000`, you can optionally set `user: "1000:1000"` after ensuring the data directory permissions are correct; the entrypoint then skips root setup. On SELinux hosts, add the `:Z` suffix to the bind mount (`./data:/data:Z`) if needed for your policy.
