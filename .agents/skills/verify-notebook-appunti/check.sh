#!/usr/bin/env bash
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd -P)
cd "$here/../../.."
if ! sha256sum --strict --check "$here/covered.sha256"; then
  echo 'VERIFICA NON CONFERMATA per questo codice. Confronta i file indicati con Appunti.tla prima di aggiornare le impronte.' >&2
  exit 2
fi

version=1.7.4
digest=936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88
jar=${TLA2TOOLS:-${XDG_CACHE_HOME:-$HOME/.cache}/mentat/tla2tools-$version.jar}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
if [[ ! -f $jar && -z ${TLA2TOOLS:-} ]]; then
  curl -fsSL --proto '=https' --max-time 60 "https://github.com/tlaplus/tlaplus/releases/download/v$version/tla2tools.jar" -o "$work/tla2tools.jar"
  printf '%s  %s\n' "$digest" "$work/tla2tools.jar" | sha256sum --check --status
  mkdir -p "$(dirname "$jar")"
  mv "$work/tla2tools.jar" "$jar"
fi
if ! printf '%s  %s\n' "$digest" "$jar" | sha256sum --check --status; then
  echo "TLC non confermato: serve tla2tools $version in $jar" >&2
  exit 2
fi
jar=$(realpath "$jar")
cp "$here/Appunti.tla" "$here/Appunti.cfg" "$work/"
cd "$work"
"${JAVA:-java}" -Xmx128m -XX:+UseParallelGC -cp "$jar" tlc2.TLC -workers 1 -seed 1 -fp 0 -config Appunti.cfg Appunti
