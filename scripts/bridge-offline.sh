#!/bin/sh
# Offline bridge entry point: `npm run bridge:offline -- <run|validate|verify|contract> [options]`
exec sh "$(dirname "$0")/offline-exec.sh" -- node_modules/.bin/tsx src/bridge/cli.ts "$@"
