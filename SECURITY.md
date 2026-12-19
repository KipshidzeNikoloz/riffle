# Security Policy

Riffle is a self-hosted application: report security issues responsibly and avoid posting exploit details or personal data publicly.

## Reporting a vulnerability

Use GitHub's private vulnerability reporting for `KipshidzeNikoloz/riffle` (the repository **Security → Report a vulnerability** flow). Include affected version/commit, reproduction steps, and impact. Please do not include credentials, database dumps, or other secrets.

## Deployment notes

- Serve Riffle over HTTPS when exposing it beyond localhost/LAN. The PWA service worker only works in a secure context (`https://`, `localhost`, `127.0.0.1`).
- Behind a reverse proxy, bind Riffle to loopback (`RIFFLE_BIND=127.0.0.1`), enable `RIFFLE_TRUST_PROXY_HEADERS=1` only when the proxy overwrites `X-Forwarded-Proto`/`X-Forwarded-For`, and set `RIFFLE_ALLOWED_ORIGINS` if the proxy rewrites `Host`. `X-Forwarded-Host` is never trusted.
- Review `docs/deployment.md` for backup, restore, upgrade, and reverse-proxy guidance.

Only the latest `main` release is supported for security fixes. No response-time guarantee is implied.
