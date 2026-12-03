#!/usr/bin/env bash
set -euo pipefail
# 24/7: dsh-desktop is the long-lived process; it spawns the web Host child and the named tunnel.
# This script verifies prerequisites and launches desktop in production mode.
test -n "${BOTMUX_BOT:-}" || { echo "BOTMUX_BOT required" >&2; exit 1; }
pmset -g | grep -q 'sleep *0' || echo "WARN: sleep not disabled; run scripts/prevent-sleep.sh" >&2
exec npm -C ../dsh-desktop run start -- --personal-agent
