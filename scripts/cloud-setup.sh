#!/usr/bin/env bash
# cloud-setup.sh — prepares a cloud agent machine (Codex Cloud, a Claude cloud session, a plain container) for Mentat's checks.
#
#   bash scripts/cloud-setup.sh           Node 24, Postgres 17, dependencies, Playwright browser
#   bash scripts/cloud-setup.sh --start   only start Postgres again (a machine restored from a saved image)
#
# Run it from the repository root. Postgres listens on 127.0.0.1:5432 with the user and password the tests expect
# (MENTAT_TEST_DATABASE_URL below). When a server already answers there, it is left as it is. Idempotent.
#
# Postgres comes from the first source the machine allows:
#   1. the PGDG packages, with root or sudo and a network that reaches postgresql.org (a plain container);
#   2. the postgres:17 image, with Docker (Codex Cloud has no root; a Claude cloud session does not reach postgresql.org).
#      Then pg_dump and pg_restore of version 17 are not on the machine: the tests of dump and restore do not run there.
# The Playwright browser is downloaded when the network allows it (a Claude cloud session does not reach
# cdn.playwright.dev: no e2e tests there). The last line the script prints names what is missing and what a later shell
# must set (PATH, MENTAT_TEST_DATABASE_URL).
# Verified on 15 Dec 2026: Codex Cloud (65 s), a Claude cloud session (61 s), a node:24 container as root (53 s).
set -euo pipefail
export MENTAT_TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/postgres
export CI=true COREPACK_ENABLE_DOWNLOAD_PROMPT=0 # pnpm and corepack ask nothing on a machine without a terminal
container=mentat-postgres
settings=(-c max_connections=500 -c fsync=off -c synchronous_commit=off -c full_page_writes=off)

can_root() { [ "$(id -u)" = 0 ] || command -v sudo >/dev/null 2>&1; }
as_root() { if [ "$(id -u)" = 0 ]; then "$@"; else sudo "$@"; fi; }
as_postgres() { if [ "$(id -u)" = 0 ]; then su postgres -c "$*"; else sudo -u postgres bash -c "$*"; fi; }
has_docker() {
  command -v docker >/dev/null 2>&1 || return 1
  docker ps >/dev/null 2>&1 && return 0
  # A Claude cloud session has the Docker programs, but its daemon does not run.
  [ "$(id -u)" = 0 ] && command -v dockerd >/dev/null 2>&1 || return 1
  (dockerd >/tmp/dockerd.log 2>&1 &)
  for _ in $(seq 1 30); do docker ps >/dev/null 2>&1 && return 0; sleep 1; done
  return 1
}
ready() {
  if command -v psql >/dev/null 2>&1; then
    PGPASSWORD=postgres psql -h 127.0.0.1 -U postgres -d postgres -Atc 'select 1' >/dev/null 2>&1
  else
    docker exec -e PGPASSWORD=postgres "$container" psql -h 127.0.0.1 -U postgres -d postgres -Atc 'select 1' >/dev/null 2>&1
  fi
}
wait_ready() { for _ in $(seq 1 60); do ready && return 0; sleep 1; done; return 1; }

# Every step is chained: inside an `if`, bash does not stop a function at its first failure.
install_packages() {
  as_root apt-get update -qq &&
    as_root env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq curl ca-certificates lsb-release >/dev/null &&
    as_root install -d /usr/share/postgresql-common/pgdg &&
    as_root curl -fsSL -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc https://www.postgresql.org/media/keys/ACCC4CF8.asc &&
    echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt $(lsb_release -cs)-pgdg main" \
      | as_root tee /etc/apt/sources.list.d/pgdg.list >/dev/null &&
    as_root apt-get update -qq &&
    as_root env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq postgresql-17 >/dev/null
}
start_packages() {
  as_root pg_ctlcluster 17 main start || true
  for _ in $(seq 1 30); do as_postgres "psql -Atc 'select 1'" >/dev/null 2>&1 && break; sleep 1; done
  # The same settings as the test server of the sandboxes: many short-lived databases, no durability.
  as_postgres "psql -c \"ALTER USER postgres PASSWORD 'postgres'\" -c 'ALTER SYSTEM SET max_connections = 500' -c 'ALTER SYSTEM SET fsync = off' -c 'ALTER SYSTEM SET synchronous_commit = off' -c 'ALTER SYSTEM SET full_page_writes = off'" >/dev/null
  as_root pg_ctlcluster 17 main restart
}
start_docker() {
  docker start "$container" >/dev/null 2>&1 ||
    docker run -d --name "$container" -p 127.0.0.1:5432:5432 -e POSTGRES_PASSWORD=postgres postgres:17 "${settings[@]}" >/dev/null
}

if ! ready; then
  if ls /usr/lib/postgresql/17/bin/postgres >/dev/null 2>&1 && can_root; then
    start_packages
  elif can_root && install_packages; then
    start_packages
  elif has_docker; then
    # A package list that could not be read must not break the later apt calls (the Playwright libraries).
    can_root && as_root rm -f /etc/apt/sources.list.d/pgdg.list
    start_docker
  else
    echo "cloud-setup: Postgres 17 cannot be installed here: no packages (root and postgresql.org are needed) and no Docker" >&2
    exit 1
  fi
  wait_ready || { echo "cloud-setup: Postgres does not answer on 127.0.0.1:5432" >&2; exit 1; }
fi
[ "${1:-}" = --start ] && { echo "cloud-setup: postgres ready"; exit 0; }

# Node 24: `n` installs it into /usr/local, which this script puts first; a later shell must do the same.
node_major() { node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0; }
if [ "$(node_major)" -lt 24 ]; then
  can_root || { echo "cloud-setup: Node 24 or newer is needed and cannot be installed here without root" >&2; exit 1; }
  as_root env PATH="$PATH" npm install --global --silent n
  as_root env PATH="$PATH" n 24 >/dev/null
  export PATH="/usr/local/bin:$PATH"
  [ "$(node_major)" -ge 24 ] || { echo "cloud-setup: Node 24 could not be installed" >&2; exit 1; }
  grep -qs 'cloud-setup: node' ~/.profile || echo 'export PATH="/usr/local/bin:$PATH" # cloud-setup: node' >> ~/.profile
  node_note=' Node 24 is in /usr/local/bin: put it first on PATH in every shell.'
fi

# pnpm of the version package.json names: through corepack where it can write its links, else installed under ~/.local.
pnpm_wanted=$(node -p 'require("./package.json").packageManager.split("@")[1]')
pnpm_found() { pnpm --version 2>/dev/null | tail -1; }
[ "$(pnpm_found)" = "$pnpm_wanted" ] || corepack enable >/dev/null 2>&1 || true
if [ "$(pnpm_found)" != "$pnpm_wanted" ]; then
  npm install --global --silent --prefix "$HOME/.local" "pnpm@$pnpm_wanted"
  export PATH="$HOME/.local/bin:$PATH"
  grep -qs 'cloud-setup: pnpm' ~/.profile || echo 'export PATH="$HOME/.local/bin:$PATH" # cloud-setup: pnpm' >> ~/.profile
  pnpm_note=" pnpm $pnpm_wanted is in ~/.local/bin: put it first on PATH in every shell."
fi
[ "$(pnpm_found)" = "$pnpm_wanted" ] || { echo "cloud-setup: pnpm $pnpm_wanted could not be installed (found: $(pnpm_found))" >&2; exit 1; }

pnpm install --frozen-lockfile
if can_root; then
  as_root env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends tesseract-ocr tesseract-ocr-ita tesseract-ocr-eng fonts-dejavu-core >/dev/null
  pnpm exec playwright install --with-deps chromium || browser_note=' The Playwright browser could not be installed: no e2e tests here.'
else
  command -v tesseract >/dev/null || echo 'cloud-setup: Tesseract (ita+eng) required for Notebook scans and OCR tests.' >&2
  pnpm exec playwright install chromium || browser_note=' The Playwright browser could not be installed: no e2e tests here.'
fi
grep -qs MENTAT_TEST_DATABASE_URL ~/.profile || echo "export MENTAT_TEST_DATABASE_URL=$MENTAT_TEST_DATABASE_URL" >> ~/.profile
command -v pg_dump >/dev/null 2>&1 || dump_note=' No pg_dump here: the tests of dump and restore do not run.'
echo "cloud-setup: ready.${node_note:-}${pnpm_note:-}${browser_note:-}${dump_note:-} Set MENTAT_TEST_DATABASE_URL=$MENTAT_TEST_DATABASE_URL in every shell."
