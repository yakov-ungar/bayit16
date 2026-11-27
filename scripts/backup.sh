#!/usr/bin/env bash
# Backup = database dump + private file storage, in one timestamped folder.
# Usage: npm run backup            (reads DATABASE_URL and STORAGE_DIR from .env / environment)
set -euo pipefail
cd "$(dirname "$0")/.."
[ -f .env ] && set -a && . ./.env && set +a
: "${DATABASE_URL:?DATABASE_URL is not set}"
STORAGE_DIR="${STORAGE_DIR:-./storage}"
DEST="${BACKUP_DIR:-./backups}/$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$DEST"
chmod 700 "$(dirname "$DEST")" "$DEST"
pg_dump --format=custom --no-owner --dbname="$DATABASE_URL" --file="$DEST/db.dump"
tar -czf "$DEST/storage.tgz" -C "$(dirname "$STORAGE_DIR")" "$(basename "$STORAGE_DIR")"
( cd "$DEST" && sha256sum db.dump storage.tgz > SHA256SUMS )
echo "backup written to $DEST"
echo "Copy this folder off the server (encrypted). It contains personal and financial data."
