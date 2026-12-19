# Contributing to Riffle

Thanks for helping improve Riffle. Keep changes focused, calm, and self-hosted-first.

## Local checks

```bash
pip install -r requirements-dev.txt
PYTHONPATH=. pytest -q tests/
find web -name "*.js" -print0 | xargs -0 -n1 node --check
node tests/test_frontend_queue.mjs
node tests/test_frontend_paginator.mjs
node tests/test_frontend_pwa.mjs
```

For UI changes, run the app against an isolated temp data directory (`RIFFLE_DATA_DIR=/tmp/... RIFFLE_DISABLE_STARTUP_SYNC=1`) and check desktop, tablet, mobile, light, and dark states without touching `./data/riffle.db`.

## Database migrations

Schema changes use the append-only migration list in `backend/db.py`: add a new numbered migration, bump `SCHEMA_VERSION`, and never edit an already-shipped migration. Add a regression test in `tests/test_migrations.py` and keep `/api/ready` returning 503 until the new version is applied. Migrations run in a transaction and create a pre-upgrade backup for existing databases.

## Pull requests

- Keep one concern per PR and update `README.md` or `docs/` when behavior, configuration, or deployment changes.
- Follow the product guardrails in `README.md` and `docs/01-product-vision-and-principles.md`: no unread counts, folders, or inbox guilt; keep calm paper/ink tokens and accessible contrast/touch targets.
- Do not commit local databases, review notes, screenshots from internal reviews, or local `AGENTS.md` notes.
