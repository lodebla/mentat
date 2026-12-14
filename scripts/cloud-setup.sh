#!/usr/bin/env bash
# cloud-setup.sh — prepares a cloud agent machine (a Codex Cloud environment, a Claude cloud session) for Mentat's checks.
#
#   bash scripts/cloud-setup.sh           Postgres 17, dependencies, Playwright browser
#   bash scripts/cloud-setup.sh --start   only start Postgres again (a machine restored from a cached image)
#
# The machine needs Node 24 or newer with corepack, apt, and root or sudo. Postgres is installed from the PGDG repository and
# listens on 127.0.0.1:5432 with the user and password the tests expect (MENTAT_TEST_DATABASE_URL below). When a server
# already answers there, it is left as it is. Idempotent.
set -euo pipefail
export MENTAT_TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/postgres
as_root() { if [ "$(id -u)" = 0 ]; then "$@"; else sudo "$@"; fi; }
as_postgres() { if [ "$(id -u)" = 0 ]; then su postgres -c "$*"; else sudo -u postgres bash -c "$*"; fi; }
ready() { PGPASSWORD=postgres psql -h 127.0.0.1 -U postgres -d postgres -Atc 'select 1' >/dev/null 2>&1; }

if ! ready; then
  if ! ls /usr/lib/postgresql/17/bin/postgres >/dev/null 2>&1; then
    as_root apt-get update -qq
    as_root env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq curl ca-certificates lsb-release >/dev/null
    as_root install -d /usr/share/postgresql-common/pgdg
    as_root curl -fsSL -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc https://www.postgresql.org/media/keys/ACCC4CF8.asc
    echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt $(lsb_release -cs)-pgdg main" \
      | as_root tee /etc/apt/sources.list.d/pgdg.list >/dev/null
    as_root apt-get update -qq
    as_root env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq postgresql-17 >/dev/null
  fi
  as_root pg_ctlcluster 17 main start || true
  for _ in $(seq 1 30); do as_postgres "psql -Atc 'select 1'" >/dev/null 2>&1 && break; sleep 1; done
  # The same settings as the test server of the sandboxes: many short-lived databases, no durability.
  as_postgres "psql -c \"ALTER USER postgres PASSWORD 'postgres'\" -c 'ALTER SYSTEM SET max_connections = 500' -c 'ALTER SYSTEM SET fsync = off' -c 'ALTER SYSTEM SET synchronous_commit = off' -c 'ALTER SYSTEM SET full_page_writes = off'" >/dev/null
  as_root pg_ctlcluster 17 main restart
  for _ in $(seq 1 30); do ready && break; sleep 1; done
  ready || { echo "cloud-setup: Postgres does not answer on 127.0.0.1:5432" >&2; exit 1; }
fi
[ "${1:-}" = --start ] && { echo "cloud-setup: postgres ready"; exit 0; }

corepack enable
pnpm install --frozen-lockfile
pnpm exec playwright install --with-deps chromium
grep -qs MENTAT_TEST_DATABASE_URL ~/.profile || echo "export MENTAT_TEST_DATABASE_URL=$MENTAT_TEST_DATABASE_URL" >> ~/.profile
echo "cloud-setup: ready"
