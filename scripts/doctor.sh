#!/usr/bin/env sh
set -eu
exec node "$(dirname "$0")/../core/doctor.mjs"
