#!/bin/sh
# Metermark agent installer — __METERMARK_SITE__/install
#
#   curl -fsSL __METERMARK_SITE__/install | sh
#
# Installs the `metermark` agent into ~/.metermark/bin (no sudo), verifies its checksum, puts it on
# your PATH, and runs `metermark setup` (connect to this server with an API key, import your local AI-tool history, classify, sync,
# and keep syncing every 15 minutes). What is sent, and what never is:
# __METERMARK_SITE__/docs/security-review.
#
# Environment:
#   METERMARK_INSTALL_VERSION   pin a release (default: latest)
#   METERMARK_NO_SETUP=1        install only; do not run `metermark setup`
#   METERMARK_API_KEY           inherited by setup, so an install with no terminal needs no prompt
#   METERMARK_HOME              install prefix (default ~/.metermark; the agent reads the same variable)
#   METERMARK_SITE              the Metermark server to use (default: __METERMARK_SITE__)
#   NO_COLOR                    plain output (also the default under a pipe or TERM=dumb)
#
# Without a terminal (CI, a provisioning script, `ssh host 'curl … | sh'`) nobody can
# paste a key, so setup is started only when METERMARK_API_KEY is set; otherwise the script installs and
# says how to connect.
set -eu

SITE="${METERMARK_SITE:-__METERMARK_SITE__}"
VERSION="${METERMARK_INSTALL_VERSION:-latest}"
PREFIX="${METERMARK_HOME:-$HOME/.metermark}"
BIN_DIR="$PREFIX/bin"
BIN="$BIN_DIR/metermark"

# ---- output --------------------------------------------------------------------------------------
# The same visual language as the agent (src/ui): the mark, one ✓ line per step with a dim detail,
# a red ✗ with one actionable line on failure. Colour and symbols only on a terminal that can show
# them: nothing but plain text under a pipe, NO_COLOR, or TERM=dumb.
TTY=0
if [ -t 1 ] && [ -z "${NO_COLOR:-}" ] && [ "${TERM:-dumb}" != "dumb" ]; then
  TTY=1
  ESC="$(printf '\033')"
  BOLD="${ESC}[1m"; DIM="${ESC}[2m"; RESET="${ESC}[0m"
  case "${COLORTERM:-}" in
    truecolor|24bit) BRAND="${ESC}[38;2;59;63;242m"; OK="${ESC}[38;2;46;184;122m"; ERR="${ESC}[38;2;224;75;75m" ;;
    *)               BRAND="${ESC}[38;5;63m";       OK="${ESC}[38;5;36m";        ERR="${ESC}[38;5;203m" ;;
  esac
else
  BOLD=""; DIM=""; RESET=""; BRAND=""; OK=""; ERR=""
fi
case "$(uname -s 2>/dev/null || true):${LC_ALL:-}${LC_CTYPE:-}${LANG:-}" in
  Darwin:*|*UTF-8*|*utf-8*|*utf8*|*UTF8*) MARK="◆"; TICK="✓"; CROSS="✗"; DOT="·"; RULE="─" ;;
  *) MARK="#"; TICK="+"; CROSS="x"; DOT="-"; RULE="-" ;;
esac

# `say "what happened" "dim detail"` → "  ✓ what happened · dim detail"
say()  { if [ $# -gt 1 ]; then printf '  %s%s%s %s %s%s %s%s\n' "$OK" "$TICK" "$RESET" "$1" "$DIM" "$DOT" "$2" "$RESET"; else printf '  %s%s%s %s\n' "$OK" "$TICK" "$RESET" "$1"; fi; }
note() { printf '  %s%s%s\n' "$DIM" "$*" "$RESET"; }
fail() { printf '  %s%s %s%s\n' "$ERR" "$CROSS" "$1" "$RESET" >&2; [ $# -gt 1 ] && printf '  %s\n' "$2" >&2; exit 1; }
rule() { i=0; r=""; while [ $i -lt 60 ]; do r="$r$RULE"; i=$((i + 1)); done; printf '  %s%s%s\n' "$DIM" "$r" "$RESET"; }
home() { case "$1" in "$HOME"/*) printf '~%s' "${1#"$HOME"}" ;; *) printf '%s' "$1" ;; esac; }

printf '%s%s%s %sMetermark%s %sinstaller%s\n\n' "$BRAND" "$MARK" "$RESET" "$BOLD" "$RESET" "$DIM" "$RESET"

command -v curl >/dev/null 2>&1 || fail "curl is required" "Install curl and run this again."

# ---- platform ------------------------------------------------------------------------------------
OS="$(uname -s 2>/dev/null || echo unknown)"
ARCH="$(uname -m 2>/dev/null || echo unknown)"
case "$OS" in
  Darwin) PLAT_OS="darwin" ;;
  Linux)  PLAT_OS="linux" ;;
  MINGW*|MSYS*|CYGWIN*) fail "this is the macOS/Linux installer" "On Windows, run in PowerShell:  irm $SITE/install.ps1 | iex  (WSL can use this script). See $SITE/docs/self-install" ;;
  *) fail "unsupported operating system: $OS" "Metermark runs on macOS, Linux and Windows (PowerShell: irm $SITE/install.ps1 | iex). See $SITE/docs/self-install" ;;
esac
case "$ARCH" in
  arm64|aarch64) PLAT_ARCH="arm64" ;;
  x86_64|amd64)  PLAT_ARCH="x64" ;;
  *) fail "unsupported CPU architecture: $ARCH" "Builds exist for arm64 and x64." ;;
esac
PLATFORM="$PLAT_OS-$PLAT_ARCH"
case "$PLATFORM" in
  darwin-arm64|darwin-x64|linux-x64) ;;
  *) fail "no build for $PLATFORM yet" "See $SITE/docs/self-install" ;;
esac
say "platform" "$PLATFORM"

# ---- which release -------------------------------------------------------------------------------
if [ "$VERSION" = "latest" ]; then
  ASSET_URL="$SITE/download/metermark-$PLATFORM"
  SUM_URL="$SITE/download/metermark-$PLATFORM.sha256"
  MANIFEST="$(curl -fsSL "$SITE/download/manifest.json" 2>/dev/null || true)"
  RESOLVED="$(printf '%s' "$MANIFEST" | sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)"
  [ -n "$RESOLVED" ] || fail "could not read $SITE/download/manifest.json" "If this is a fresh deployment the release may not be published yet; try again in a minute, or see $SITE/docs/self-install."
  say "latest release" "$RESOLVED"
else
  RESOLVED="$VERSION"
  ASSET_URL="$SITE/download/metermark-$PLATFORM?version=$VERSION"
  SUM_URL="$SITE/download/metermark-$PLATFORM.sha256?version=$VERSION"
  say "pinned release" "$VERSION"
fi

# ---- download + verify ---------------------------------------------------------------------------
TMP="$(mktemp -d 2>/dev/null || mktemp -d -t metermark)"
trap 'rm -rf "$TMP"' EXIT
if [ "$TTY" = 1 ]; then
  printf '  %s%s%s downloading metermark %s %s%s %s%s\n' "$BRAND" "$DOT" "$RESET" "$RESOLVED" "$DIM" "$DOT" "$PLATFORM" "$RESET"
  curl -fL --retry 3 --progress-bar -o "$TMP/metermark" "$ASSET_URL" || fail "download failed" "from $ASSET_URL"
  printf '%s[1A%s[2K' "$ESC" "$ESC"   # replace the finished progress bar with the settled line
else
  curl -fsSL --retry 3 -o "$TMP/metermark" "$ASSET_URL" || fail "download failed" "from $ASSET_URL"
fi
SIZE_MB="$(awk -v b="$(wc -c < "$TMP/metermark" | tr -d ' ')" 'BEGIN { printf "%.0f", b / 1048576 }')"
say "downloaded metermark $RESOLVED" "$PLATFORM $DOT ${SIZE_MB} MB"
curl -fsSL --retry 3 -o "$TMP/metermark.sha256" "$SUM_URL" || fail "checksum download failed" "from $SUM_URL"
EXPECTED="$(awk '{print $1}' "$TMP/metermark.sha256" | head -n 1)"
if command -v shasum >/dev/null 2>&1; then
  ACTUAL="$(shasum -a 256 "$TMP/metermark" | awk '{print $1}')"
elif command -v sha256sum >/dev/null 2>&1; then
  ACTUAL="$(sha256sum "$TMP/metermark" | awk '{print $1}')"
else
  fail "neither shasum nor sha256sum is available to verify the download."
fi
if [ -z "$EXPECTED" ] || [ "$EXPECTED" != "$ACTUAL" ]; then
  fail "checksum mismatch for $ASSET_URL" "expected $EXPECTED, got $ACTUAL. Nothing was installed; try again, or ask whoever runs $SITE."
fi
say "checksum verified" "sha256 $(printf '%.12s' "$EXPECTED")…"

# ---- install (into the home folder; never needs root) -------------------------------------------
mkdir -p "$BIN_DIR"
# A previous install leaves a symlink to ~/Applications/Metermark.app; replace it with the new binary
# and let setup move it back into the bundle.
[ -L "$BIN" ] && rm -f "$BIN"
mv "$TMP/metermark" "$BIN"
chmod 755 "$BIN"
say "installed" "$(home "$BIN")"

# ---- PATH ----------------------------------------------------------------------------------------
add_path_line() {
  rc="$1"; line="$2"
  if [ -f "$rc" ] && grep -Fq "$BIN_DIR" "$rc"; then say "PATH" "already in $(home "$rc")"; return 0; fi
  printf '\n# Metermark agent\n%s\n' "$line" >> "$rc"
  say "PATH" "added $(home "$BIN_DIR") in $(home "$rc")"
}
case "${SHELL:-}" in
  */zsh)  add_path_line "$HOME/.zshrc"  "export PATH=\"$BIN_DIR:\$PATH\"" ;;
  */bash) add_path_line "$HOME/.bashrc" "export PATH=\"$BIN_DIR:\$PATH\""
          if [ -f "$HOME/.bash_profile" ]; then add_path_line "$HOME/.bash_profile" "export PATH=\"$BIN_DIR:\$PATH\""; fi ;;
  */fish) mkdir -p "$HOME/.config/fish/conf.d"; add_path_line "$HOME/.config/fish/conf.d/metermark.fish" "fish_add_path $BIN_DIR" ;;
  *)      note "add $(home "$BIN_DIR") to your PATH to use metermark from any directory" ;;
esac

# ---- setup ---------------------------------------------------------------------------------------
if [ "${METERMARK_NO_SETUP:-0}" = "1" ]; then
  printf '\n'
  note "skipping setup (METERMARK_NO_SETUP=1). Run METERMARK_ENDPOINT=$SITE $(home "$BIN") setup when ready."
  exit 0
fi
printf '\n  %sHanding off to metermark setup%s %s%s connect, import, classify, sync, and the background schedule%s\n' "$BOLD" "$RESET" "$DIM" "$DOT" "$RESET"
rule
printf '\n'
# setup remembers the server it was installed from.
export METERMARK_ENDPOINT="${METERMARK_ENDPOINT:-$SITE}"
# Under `curl … | sh` stdin is the script itself, so hand setup the terminal when there is one.
if [ -t 1 ] && [ -r /dev/tty ]; then
  exec "$BIN" setup </dev/tty
fi
# No terminal: only a fleet key (METERMARK_API_KEY, inherited by setup) can connect without someone to paste one.
if [ -n "${METERMARK_API_KEY:-}" ]; then
  exec "$BIN" setup
fi
printf '\n'
note "no terminal here, so setup was not started."
note "Run METERMARK_ENDPOINT=$SITE $(home "$BIN") setup from a terminal to connect, or set METERMARK_API_KEY for an unattended install."
exit 0
