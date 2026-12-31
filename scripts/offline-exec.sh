#!/bin/sh
# Enforced offline execution entry point for the evidence bridge and its test suite.
#   usage: scripts/offline-exec.sh -- <command> [args...]
# - Network access is denied at OS level (macOS sandbox-exec, unix sockets only).
# - Before running anything, a probe proves the denial is real. If containment is
#   unavailable or the probe fails, NOTHING is run (fail closed, exit 1).
# - The command runs with a scrubbed environment and a private temp/home directory.
# This is containment, not post-hoc inspection. Linux/other platforms: unsupported -> fails closed.
set -u
umask 077
fail() {
  printf '{"contract_version":"1","command":"run","status":"error","exit_code":1,"synthetic":false,"release_state":"not_released","blocks":[{"code":"CONTAINMENT_UNAVAILABLE","message":"%s"}],"checks":[],"source":{"pinned_rev":null,"live_ref":null,"live_rev_at_start":null,"live_rev_at_release":null},"eligibility":null,"artifacts":{"quarantine_dir":null,"release_dir":null,"files":{}},"tools":{"node":null,"python":null,"pdf_engine":null}}\n' "$1"
  exit 1
}
[ "${1:-}" = "--" ] && shift
[ "$#" -ge 1 ] || fail "no command given"
NODE=$(command -v node) || fail "node not found"
PY=$(command -v "${BRIDGE_PYTHON:-python3}" 2>/dev/null || true)
PROBE='const s=require("net").connect({port:9,host:"127.0.0.1"});s.on("error",e=>{process.stdout.write(e.code);process.exit(0)});s.on("connect",()=>{process.stdout.write("CONNECTED");process.exit(0)});setTimeout(()=>{process.stdout.write("TIMEOUT");process.exit(0)},3000)'
SB=${BRIDGE_SANDBOX_EXEC:-/usr/bin/sandbox-exec}
PRIV=$(mktemp -d "${TMPDIR:-/tmp}/bridge-offline.XXXXXX") || fail "cannot create private directory"
chmod 700 "$PRIV"
trap 'rm -rf "$PRIV"' EXIT INT TERM
PROFILE=${BRIDGE_SANDBOX_PROFILE:-}
if [ -z "$PROFILE" ]; then
  PROFILE="$PRIV/offline.sb"
  printf '(version 1)\n(allow default)\n(deny network*)\n(allow network* (local unix-socket) (remote unix-socket))\n' > "$PROFILE"
fi
WRAP=""
if [ "${BRIDGE_OFFLINE_CONTAINED:-}" = "1" ] && [ "${BRIDGE_SANDBOX_EXEC:-}" = "" ] && [ "${BRIDGE_SANDBOX_PROFILE:-}" = "" ]; then
  # Already inside this entry point's sandbox (nested sandboxes are impossible): the probe below must still prove denial.
  WRAP=""
else
  [ -x "$SB" ] || fail "sandbox-exec is not available; refusing to run without enforced network denial"
  WRAP="$SB -f $PROFILE"
fi
GOT=$($WRAP "$NODE" -e "$PROBE" 2>/dev/null || true)
case "$GOT" in EPERM|EACCES) ;; *) fail "network denial could not be established (probe returned '${GOT:-nothing}'); refusing to run" ;; esac
NODEDIR=$(dirname "$NODE"); PYDIR=""; [ -n "$PY" ] && PYDIR=$(dirname "$PY")
$WRAP /usr/bin/env -i \
  PATH="$NODEDIR:${PYDIR:+$PYDIR:}/usr/bin:/bin" HOME="$PRIV" TMPDIR="$PRIV" LANG=C LC_ALL=C \
  ${PY:+BRIDGE_PYTHON="$PY"} BRIDGE_OFFLINE_CONTAINED=1 NEXT_TELEMETRY_DISABLED=1 CI=1 \
  "$@"
rc=$?
exit $rc
