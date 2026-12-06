#!/usr/bin/env bash
# Checks the Prisma migrations against a real PostgreSQL server (CI service, throwaway databases):
#  1. upgrade: data in the schema of the release before CUTOFF, then every later migration, then the expected state;
#  2. fresh install with `prisma migrate deploy`, as the container runs it;
#  3. the migrations produce exactly schema.prisma (no drift).
# Usage: POSTGRES_URL=postgresql://user:password@host:5432 scripts/check-migrations.sh
set -euo pipefail
: "${POSTGRES_URL:?Defina POSTGRES_URL (servidor PostgreSQL descartável)}"
CUTOFF="${CUTOFF:-20261205000100}"
cd "$(dirname "$0")/../apps/api"
prisma=../../node_modules/.bin/prisma

for database in upgrade_check fresh_check shadow_check; do
  psql "$POSTGRES_URL/postgres" -v ON_ERROR_STOP=1 -q -c "DROP DATABASE IF EXISTS $database" -c "CREATE DATABASE $database"
done
apply() { psql "$POSTGRES_URL/upgrade_check" -v ON_ERROR_STOP=1 -q -1 -f "$1"; }

echo "== Atualização sobre dados existentes (antes de $CUTOFF)"
for dir in prisma/migrations/*/; do
  name="$(basename "$dir")"
  if [[ "$name" < "$CUTOFF" ]]; then apply "$dir/migration.sql"; fi
done
apply prisma/checks/upgrade-seed.sql
for dir in prisma/migrations/*/; do
  name="$(basename "$dir")"
  if [[ ! "$name" < "$CUTOFF" ]]; then echo "   $name"; apply "$dir/migration.sql"; fi
done
apply prisma/checks/upgrade-assert.sql

echo "== Instalação do zero com prisma migrate deploy"
DATABASE_URL="$POSTGRES_URL/fresh_check" "$prisma" migrate deploy

echo "== Migrações equivalentes ao schema.prisma"
DATABASE_URL="$POSTGRES_URL/fresh_check" "$prisma" migrate diff --from-migrations prisma/migrations --to-schema-datamodel prisma/schema.prisma \
  --shadow-database-url "$POSTGRES_URL/shadow_check" --exit-code
echo "Migrações verificadas."
