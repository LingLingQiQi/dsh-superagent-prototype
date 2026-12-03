#!/usr/bin/env bash
set -euo pipefail
# Dev: run the superagent bundle on a dsh web Host (loopback), with watch reload.
# Expects BOTMUX_BOT / BOTMUX_WORKING_DIR / BOTMUX_ALLOWED_ACTORS in the env (P1 wiring).
exec npx dsh --profile web --bundle ./cordis.patch.yml --port 0 --watch
