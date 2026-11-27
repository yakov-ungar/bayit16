#!/usr/bin/env bash
# Restore a backup folder into an EMPTY database and an empty storage directory.
# Usage: npm run restore -- <backup-folder> <target-database-url> <target-storage-dir>
set -euo pipefail
SRC="${1:?backup folder}"; TARGET_DB="${2:?target DATABASE_URL}"; TARGET_STORAGE="${3:?target storage dir}"
( cd "$SRC" && sha256sum -c SHA256SUMS )
COUNT=$(psql "$TARGET_DB" -tAc "SELECT count(*) FROM pg_tables WHERE schemaname='public'")
if [ "$COUNT" != "0" ]; then echo "Target database is not empty – refusing to restore over existing data." >&2; exit 1; fi
if [ -e "$TARGET_STORAGE" ] && [ -n "$(ls -A "$TARGET_STORAGE" 2>/dev/null)" ]; then echo "Target storage dir is not empty – refusing." >&2; exit 1; fi
pg_restore --no-owner --exit-on-error --dbname="$TARGET_DB" "$SRC/db.dump"
mkdir -p "$TARGET_STORAGE"
tar -xzf "$SRC/storage.tgz" -C "$TARGET_STORAGE" --strip-components=1
echo "restored. Verify with: scripts/verify-restore.sh $TARGET_DB $TARGET_STORAGE"
