#!/usr/bin/env bash
# Checks a restored copy: row counts, receipt numbering, ledger invariants, and that every stored file exists.
set -euo pipefail
DB="${1:?database url}"; STORAGE="${2:?storage dir}"
psql "$DB" -v ON_ERROR_STOP=1 -tA <<'SQL'
SELECT 'apartments '||count(*) FROM apartments;
SELECT 'payments '||count(*)||' total '||COALESCE(sum(amount),0) FROM payments WHERE status='active';
SELECT 'receipts '||count(*)||' max# '||COALESCE(max(number),0) FROM receipts;
SELECT 'receipt counter ok: '||((SELECT value FROM counters WHERE name='receipt') >= COALESCE((SELECT max(number) FROM receipts),0))::text;
SELECT 'over-allocated charges: '||count(*) FROM charges c WHERE c.amount < (SELECT COALESCE(sum(amount),0) FROM allocations a WHERE a.charge_id=c.id AND a.reversed_at IS NULL);
SELECT 'over-allocated payments: '||count(*) FROM payments p WHERE p.amount < (SELECT COALESCE(sum(amount),0) FROM allocations a WHERE a.payment_id=p.id AND a.reversed_at IS NULL);
SQL
MISSING=0
while IFS= read -r key; do [ -f "$STORAGE/$key" ] || { echo "missing file: $key"; MISSING=$((MISSING+1)); }; done < <(psql "$DB" -tAc "SELECT storage_key FROM files")
echo "missing files: $MISSING"
[ "$MISSING" = "0" ]
