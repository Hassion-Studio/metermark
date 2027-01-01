#!/usr/bin/env bash
# The Linux agent on a real Linux box — what .github/workflows/agent-linux.yml runs on Ubuntu.
#
#   scripts/ci/agent-linux.sh agent <path-to-metermark-binary>   the built binary, on a fresh home
#   scripts/ci/agent-linux.sh installer                            the shell installer against METERMARK_SITE
#
# Every step asserts an exit code and the words a person would read, on a home directory created for
# the run (nothing touches the runner's own ~). The systemd user manager may or may not exist on a
# runner (there is no login session), so the schedule steps accept both outcomes and pin the message
# the agent gives when there is no session bus.
set -euo pipefail

export METERMARK_SITE="${METERMARK_SITE:-http://127.0.0.1:8765}" # scripts/serve-release.ts
SITE="$METERMARK_SITE"
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
FAILED=0

# ---- helpers -------------------------------------------------------------------------------------
group() { echo "::group::$*"; }
endgroup() { echo "::endgroup::"; }
pass() { echo "  ok    $*"; }
fail() { echo "::error::$*"; FAILED=1; }
fresh_home() {
  export HOME
  HOME="$(mktemp -d)"
  export XDG_CONFIG_HOME="$HOME/.config"
  mkdir -p "$XDG_CONFIG_HOME"
  unset METERMARK_HOME METERMARK_DB METERMARK_API_KEY METERMARK_ENDPOINT METERMARK_NO_SETUP METERMARK_INSTALL_VERSION 2>/dev/null || true
  export METERMARK_NO_BROWSER=1
  echo "  home  $HOME"
}
# run <label> <expected-exit> <cmd…>: captures output to $OUT, exit code to $CODE, asserts the code.
OUT=""; CODE=0
run() {
  local label="$1" want="$2"; shift 2
  set +e
  OUT="$("$@" 2>&1)"; CODE=$?
  set -e
  printf '%s\n' "$OUT" | sed 's/^/        | /'
  if [ "$CODE" = "$want" ]; then pass "$label → exit $CODE"; else fail "$label: exit $CODE, wanted $want"; fi
}
expect_out() { # expect_out <needle> <why>
  if printf '%s' "$OUT" | grep -qF -- "$1"; then pass "$2"; else fail "$2 — output lacks: $1"; fi
}
expect_not_out() {
  if printf '%s' "$OUT" | grep -qF -- "$1"; then fail "$2 — output contains: $1"; else pass "$2"; fi
}
no_stack_trace() { expect_not_out "    at " "$1: no stack trace"; }

# ---- the built binary ----------------------------------------------------------------------------
agent() {
  local BIN
  BIN="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
  chmod +x "$BIN"
  local UNITS
  fresh_home
  UNITS="$XDG_CONFIG_HOME/systemd/user"

  group "version, help"
  run "--version" 0 "$BIN" --version
  if printf '%s' "$OUT" | grep -qE '^[0-9]+\.[0-9]+\.[0-9]+'; then pass "prints a version"; else fail "--version printed: $OUT"; fi
  run "--help" 0 "$BIN" --help
  expect_out "setup" "help lists setup"
  run "no arguments" 0 "$BIN"
  endgroup

  group "status on a fresh home (offline: no request)"
  run "status --plain --offline" 0 env METERMARK_ENDPOINT=http://127.0.0.1:9 "$BIN" status --plain --offline
  expect_out "Not signed in" "says it is not signed in"
  no_stack_trace "status"
  endgroup

  group "setup with no terminal must not hang"
  run "setup --plain </dev/null" 2 timeout 90 "$BIN" setup --plain
  expect_out "metermark login" "explains how to sign in"
  expect_out "Not signed in" "names the state"
  no_stack_trace "setup"
  endgroup

  group "run on an empty machine: exit 0, zero requests"
  run "run --plain (endpoint is a closed port)" 0 env METERMARK_ENDPOINT=http://127.0.0.1:9 "$BIN" run --plain
  expect_out "nothing new, no requests" "reports an idle run"
  run "run --plain --verbose (same)" 0 env METERMARK_ENDPOINT=http://127.0.0.1:9 "$BIN" run --plain --verbose
  test -f "$HOME/.metermark/state.json" && pass "state.json written" || fail "state.json missing"
  test -f "$HOME/.metermark/logs/agent.log" && pass "logs/agent.log written" || fail "agent.log missing"
  endgroup

  group "schedule with no session bus: a clear reason, no stack trace"
  run "schedule --plain (no DBUS_SESSION_BUS_ADDRESS, no XDG_RUNTIME_DIR)" 1 env -u DBUS_SESSION_BUS_ADDRESS -u XDG_RUNTIME_DIR "$BIN" schedule --plain
  expect_out "no systemd user session" "explains the missing session"
  expect_out "loginctl enable-linger" "names the fix for headless machines"
  no_stack_trace "schedule (no bus)"
  test -f "$UNITS/metermark-agent.timer" && pass "timer unit written anyway" || fail "timer unit missing at $UNITS"
  run "resume --plain (no bus)" 1 env -u DBUS_SESSION_BUS_ADDRESS -u XDG_RUNTIME_DIR "$BIN" resume --plain
  expect_out "loginctl enable-linger" "resume explains the missing session"
  no_stack_trace "resume (no bus)"
  endgroup

  group "schedule: a systemd user timer, or a clear reason there is none"
  set +e; OUT="$("$BIN" schedule --plain 2>&1)"; CODE=$?; set -e
  printf '%s\n' "$OUT" | sed 's/^/        | /'
  test -f "$UNITS/metermark-agent.timer" && pass "timer unit written" || fail "timer unit missing at $UNITS"
  test -f "$UNITS/metermark-agent.service" && pass "service unit written" || fail "service unit missing"
  grep -qF "ExecStart=$BIN run" "$UNITS/metermark-agent.service" && pass "service runs the binary" || fail "ExecStart is wrong"
  local BUS=0
  if [ "$CODE" = 0 ]; then
    BUS=1
    pass "schedule → exit 0 (a user manager is running)"
    expect_out "systemd metermark-agent.timer" "names the timer"
    if systemctl --user is-active --quiet metermark-agent.timer; then pass "timer is active"; else fail "timer is not active"; fi
    systemctl --user list-timers --all --no-pager | sed 's/^/        | /' || true
    systemctl --user cat metermark-agent.timer 2>&1 | sed 's/^/        | /' || true
  elif [ "$CODE" = 1 ]; then
    pass "schedule → exit 1 (no user manager on this runner)"
    expect_out "no systemd user session" "explains the missing session"
    expect_out "loginctl enable-linger" "names the fix for headless machines"
    no_stack_trace "schedule"
  else
    fail "schedule: exit $CODE, wanted 0 or 1"
  fi
  if systemd-analyze --user verify "$UNITS/metermark-agent.timer" "$UNITS/metermark-agent.service" 2>&1 | sed 's/^/        | /'; then
    pass "systemd-analyze --user verify: units are valid"
  elif systemd-analyze verify "$UNITS/metermark-agent.timer" "$UNITS/metermark-agent.service" 2>&1 | sed 's/^/        | /'; then
    pass "systemd-analyze verify: units are valid"
  else
    fail "systemd-analyze rejected the units"
  fi
  run "status after schedule" 0 env METERMARK_ENDPOINT=http://127.0.0.1:9 "$BIN" status --plain --offline
  expect_out "metermark-agent.timer" "status names the timer"
  endgroup

  group "pause, resume"
  run "pause" 0 "$BIN" pause --plain
  expect_out "Paused" "pause reports"
  test -f "$HOME/.metermark/paused" && pass "paused marker written" || fail "paused marker missing"
  set +e; OUT="$("$BIN" resume --plain 2>&1)"; CODE=$?; set -e
  printf '%s\n' "$OUT" | sed 's/^/        | /'
  if [ "$BUS" = 1 ]; then
    [ "$CODE" = 0 ] && pass "resume → exit 0" || fail "resume: exit $CODE"
    expect_out "Resumed" "resume reports"
    if systemctl --user is-active --quiet metermark-agent.timer; then pass "timer is active again"; else fail "timer is not active after resume"; fi
  else
    [ "$CODE" = 1 ] && pass "resume → exit 1 (no user manager)" || fail "resume: exit $CODE, wanted 1"
    expect_out "loginctl enable-linger" "resume explains the missing session"
    no_stack_trace "resume"
  fi
  endgroup

  group "managed configuration: /etc/metermark/config.json over the user file"
  sudo mkdir -p /etc/metermark
  printf '{ "endpoint": "https://fleet.example", "sync_interval_minutes": 0, "log_level": "error" }\n' | sudo tee /etc/metermark/config.json >/dev/null
  mkdir -p "$XDG_CONFIG_HOME/metermark"
  printf '{ "endpoint": "https://user.example", "content_mode": "metadata" }\n' > "$XDG_CONFIG_HOME/metermark/config.json"
  run "status with managed files" 0 "$BIN" status --plain --offline
  expect_out "/etc/metermark/config.json" "status names the machine file"
  expect_out "$XDG_CONFIG_HOME/metermark/config.json" "status names the user file"
  expect_out "fleet.example" "the machine endpoint wins"
  expect_not_out "user.example" "the user file does not override the machine file"
  expect_out "content_mode" "the user file still contributes its own keys"
  run "run with sync_interval_minutes 0" 0 "$BIN" run --plain
  expect_out "paused by managed configuration" "a managed 0 interval pauses the machine"
  sudo rm -rf /etc/metermark
  rm -f "$XDG_CONFIG_HOME/metermark/config.json"
  endgroup

  group "uninstall"
  run "uninstall" 0 "$BIN" uninstall --plain
  test ! -e "$HOME/.metermark" && pass "removed the data directory" || fail "the data directory still exists"
  test ! -e "$UNITS/metermark-agent.timer" && pass "timer unit removed" || fail "timer unit still exists"
  test ! -e "$UNITS/metermark-agent.service" && pass "service unit removed" || fail "service unit still exists"
  if systemctl --user show-environment >/dev/null 2>&1; then
    if systemctl --user is-active --quiet metermark-agent.timer; then fail "timer still active after uninstall"; else pass "timer gone from the user manager"; fi
    systemctl --user list-unit-files 'metermark-agent*' --no-pager 2>&1 | sed 's/^/        | /' || true
  fi
  test -x "$BIN" && pass "the binary outside ~/.metermark/bin is left in place" || fail "the binary was deleted"
  endgroup

  group "setup with a fleet key that the endpoint rejects: no hang, exit 5"
  fresh_home
  local STUB
  bun -e 'Bun.serve({ port: 8799, hostname: "127.0.0.1", fetch: () => Response.json({ error: "unauthenticated", message: "invalid or revoked API key" }, { status: 401 }) })' & STUB=$!
  sleep 1
  run "setup --api-key (bogus) </dev/null" 5 timeout 90 env METERMARK_ENDPOINT=http://127.0.0.1:8799 "$BIN" setup --plain --api-key mm_enroll_ci_bogus_key_0000000000
  expect_out "Key rejected" "the key is reported as rejected"
  no_stack_trace "setup --api-key"
  kill "$STUB" 2>/dev/null || true
  endgroup
}

# ---- the installer -------------------------------------------------------------------------------
installer() {
  local LATEST
  LATEST="$(curl -fsSL "$SITE/download/manifest.json" | node -p "JSON.parse(require('fs').readFileSync(0,'utf8')).version")"
  echo "  latest release: $LATEST"

  group "curl | sh with METERMARK_NO_SETUP=1 (install only)"
  fresh_home
  run "curl -fsSL $SITE/install | sh" 0 env METERMARK_NO_SETUP=1 sh -c "curl -fsSL '$SITE/install' | sh"
  expect_out "checksum verified" "the download was verified"
  expect_out "installed" "reports the install"
  run "installed --version" 0 "$HOME/.metermark/bin/metermark" --version
  expect_out "$LATEST" "the installed binary is the manifest's version"
  grep -qF '.metermark/bin' "$HOME/.bashrc" 2>/dev/null && pass "PATH line added to ~/.bashrc" || pass "PATH: no rc file for \$SHELL=${SHELL:-unset} (a note is printed instead)"
  run "uninstall of an installer-placed binary" 0 "$HOME/.metermark/bin/metermark" uninstall --plain
  test ! -e "$HOME/.metermark" && pass "removed the data directory, binary included" || fail "the data directory still exists"
  endgroup

  group "the repository's install.sh with no terminal: installs, does not start setup"
  fresh_home
  run "sh site/lib/install/install.sh </dev/null" 0 sh "$REPO/site/lib/install/install.sh"
  expect_out "setup was not started" "says setup was skipped"
  expect_out "metermark setup" "says how to sign in"
  run "installed --version" 0 "$HOME/.metermark/bin/metermark" --version
  expect_out "$LATEST" "the installed binary is the manifest's version"
  endgroup

  group "METERMARK_HOME prefix"
  fresh_home
  local PREFIX="$HOME/opt/metermark"
  run "METERMARK_HOME=… install.sh" 0 env METERMARK_HOME="$PREFIX" METERMARK_NO_SETUP=1 sh "$REPO/site/lib/install/install.sh"
  test -x "$PREFIX/bin/metermark" && pass "installed under the prefix" || fail "binary not under $PREFIX/bin"
  run "prefix --version" 0 "$PREFIX/bin/metermark" --version
  expect_out "$LATEST" "the prefixed binary is the manifest's version"
  endgroup

  group "a pinned release"
  fresh_home
  run "METERMARK_INSTALL_VERSION=$LATEST" 0 env METERMARK_INSTALL_VERSION="$LATEST" METERMARK_NO_SETUP=1 sh "$REPO/site/lib/install/install.sh"
  expect_out "pinned release" "the pin is reported"
  endgroup
}

case "${1:-}" in
  agent) [ -n "${2:-}" ] || { echo "usage: $0 agent <binary>"; exit 2; }; agent "$2" ;;
  installer) installer ;;
  *) echo "usage: $0 agent <binary> | installer"; exit 2 ;;
esac

if [ "$FAILED" = 1 ]; then echo "::error::some checks failed"; exit 1; fi
echo "all checks passed"
