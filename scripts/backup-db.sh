#!/usr/bin/env bash
# Daily logical backup of the MOAI ERP database.
# Keeps 7 days. Runs as the `octarine` user via cron (see crontab -l).
set -euo pipefail

ENV_FILE=/etc/moai-erp/env
BACKUP_DIR=/home/octarine/backups/moai-erp
RETENTION_DAYS=7

# shellcheck disable=SC1090
set -a; . "$ENV_FILE"; set +a
: "${DATABASE_URL:?DATABASE_URL missing in $ENV_FILE}"

mkdir -p "$BACKUP_DIR"
STAMP=$(date +%Y%m%d-%H%M%S)
OUT="$BACKUP_DIR/moai_erp-$STAMP.sql.gz"

pg_dump --no-owner --no-privileges --format=plain "$DATABASE_URL" | gzip -9 > "$OUT.tmp"
mv "$OUT.tmp" "$OUT"

# Verify the dump is readable before deleting anything.
gzip -t "$OUT"
find "$BACKUP_DIR" -name 'moai_erp-*.sql.gz' -type f -mtime +$RETENTION_DAYS -delete

echo "$(date -Is) backup ok: $(basename "$OUT") $(du -h "$OUT" | cut -f1)"
