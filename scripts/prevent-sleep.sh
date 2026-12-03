#!/bin/sh
# Prevent the Mac Studio from sleeping so the 24/7 personal agent stays reachable.
# Idempotent: safe to run repeatedly. The companion LaunchAgent runs this at load.
# Manual one-off:  sh scripts/prevent-sleep.sh
# Restore defaults: pmset -a sleep 10 displaysleep 10 disksleep 10
set -eu
pmset -a sleep 0 displaysleep 0 disksleep 0
