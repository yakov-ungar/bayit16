#!/usr/bin/env bash
# Nightly backup for the Docker deployment: database dump (from the db container, matching
# Postgres version) + private file storage, with checksums. Keeps the newest 30 backups.
# Usage (from the project folder): bash scripts/docker-backup.sh [backup-dir]
set -euo pipefail
cd "$(dirname "$0")/.."
DEST_ROOT="${1:-/var/backups/bayit16}"
DEST="$DEST_ROOT/$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$DEST"; chmod 700 "$DEST_ROOT" "$DEST"
docker compose exec -T db pg_dump -U bayit16 --format=custom --no-owner bayit16 > "$DEST/db.dump"
docker compose exec -T web tar -czf - -C /data storage > "$DEST/storage.tgz"
( cd "$DEST" && sha256sum db.dump storage.tgz > SHA256SUMS )
ls -1dt "$DEST_ROOT"/*/ 2>/dev/null | tail -n +31 | xargs -r rm -rf --
echo "backup written to $DEST – copy it off this server (encrypted); it contains personal and financial data"
