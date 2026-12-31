#!/usr/bin/env bash
# Sourced by the other scripts. Isolated Paseo home, port and COPILOT_HOME.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
export M0_ROOT="$ROOT/.m0" M0_HOME="${M0_HOME:-$ROOT/.m0/home}" M0_PORT="${M0_PORT:-6811}" M0_COPILOT="$ROOT/.m0/copilot"
[ "$M0_PORT" != 6767 ] || { echo "refusing: main daemon port" >&2; exit 2; }
# Only a home under this checkout's .m0, symlinks resolved: never ~/.paseo or another checkout's.
case "$M0_HOME/" in "$ROOT/.m0/"*) ;; *) echo "refusing: $M0_HOME is not in $ROOT/.m0" >&2; exit 2 ;; esac
case "$M0_HOME" in *..*) echo "refusing: .. in M0_HOME" >&2; exit 2 ;; esac
mkdir -p "$M0_HOME" "$M0_COPILOT"
case "$(cd "$M0_HOME" && pwd -P)/" in "$ROOT/.m0/"*) ;; *) echo "refusing: $M0_HOME leads outside $ROOT/.m0" >&2; exit 2 ;; esac
! grep -qs '127\.0\.0\.1:6767' "$M0_HOME/config.json" || { echo "refusing: this home listens on the main daemon port" >&2; exit 2; }
# Clean env: this shell runs inside the Copilot app, whose COPILOT_*/GH_* variables must not leak into test agents.
clean() { env -i HOME="$HOME" USER="$USER" LOGNAME="$USER" SHELL="$SHELL" PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin" \
  TMPDIR="${TMPDIR:-/tmp}" LANG=en_US.UTF-8 COPILOT_HOME="$M0_COPILOT" "$@"; }
p() { clean "${PASEO_BIN:-paseo}" "$@" --home "$M0_HOME"; }
