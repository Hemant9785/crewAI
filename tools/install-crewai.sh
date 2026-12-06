#!/bin/sh
# Installs the crewai standalone binary on Linux. Windows uses install-crewai.ps1.
#
#   curl -fsSL https://aimeet.dev/install.sh | sh
#
# (The same file is also served from https://raw.githubusercontent.com/Hemant9785/crewAI/main/tools/install-crewai.sh.)
#
# Optional environment variables:
#   CREWAI_VERSION      release tag to install, for example crewai-v0.1.0 (default: newest crewai-v* release)
#   CREWAI_INSTALL_DIR  where to put crewai (default: ~/.local/bin)
#   CREWAI_NO_PATH      set to 1 to leave your shell startup files unchanged
#   CREWAI_BASE_URL     folder URL holding the binary and SHA256SUMS (testing or mirrors)
#   CREWAI_OS, CREWAI_ARCH   override detection (testing): linux, x64|arm64
set -eu

REPO="Hemant9785/crewAI"

say() { printf '%s\n' "$*"; }
fail() { printf 'crewai install: %s\n' "$*" >&2; exit 1; }
need() { command -v "$1" >/dev/null 2>&1 || fail "$1 is required but was not found."; }

need curl
need uname

os="${CREWAI_OS:-}"
if [ -z "$os" ]; then
  case "$(uname -s)" in
    Linux) os="linux" ;;
    Darwin) fail "standalone binaries are built for Linux and Windows only; macOS is not a release target." ;;
    *) fail "unsupported system $(uname -s). Standalone binaries are built for Linux and Windows only." ;;
  esac
fi
[ "$os" = "linux" ] || fail "unsupported target $os. Standalone binaries are built for Linux and Windows only."
arch="${CREWAI_ARCH:-}"
if [ -z "$arch" ]; then
  case "$(uname -m)" in
    x86_64 | amd64) arch="x64" ;;
    arm64 | aarch64) arch="arm64" ;;
    *) fail "unsupported CPU $(uname -m). crewai supports x64 and arm64." ;;
  esac
fi
file="crewai-$os-$arch"

tmp=$(mktemp -d 2>/dev/null || mktemp -d -t crewai)
trap 'rm -rf "$tmp"' EXIT INT TERM

# aimeet.dev/download/... forwards to the release files on GitHub ($REPO); "latest" is the newest release.
base="${CREWAI_BASE_URL:-}"
if [ -z "$base" ]; then
  base="https://aimeet.dev/download/${CREWAI_VERSION:-latest}"
fi
base="${base%/}"

say "Downloading $file ..."
curl -fsSL "$base/$file" -o "$tmp/$file" || fail "could not download $base/$file (releases: https://github.com/$REPO/releases)"
curl -fsSL "$base/SHA256SUMS" -o "$tmp/SHA256SUMS" || fail "could not download $base/SHA256SUMS"

expected=$(grep -E " \*?$file\$" "$tmp/SHA256SUMS" | head -n 1 | cut -d ' ' -f 1)
[ -n "$expected" ] || fail "SHA256SUMS has no entry for $file."
if command -v sha256sum >/dev/null 2>&1; then
  actual=$(sha256sum "$tmp/$file" | cut -d ' ' -f 1)
elif command -v shasum >/dev/null 2>&1; then
  actual=$(shasum -a 256 "$tmp/$file" | cut -d ' ' -f 1)
else
  fail "sha256sum or shasum is required to verify the download."
fi
[ "$expected" = "$actual" ] || fail "checksum mismatch for $file (expected $expected, got $actual). Nothing was installed."
say "Checksum verified."

dir="${CREWAI_INSTALL_DIR:-$HOME/.local/bin}"
mkdir -p "$dir" || fail "could not create $dir"
chmod +x "$tmp/$file"
mv -f "$tmp/$file" "$dir/crewai" || fail "could not write $dir/crewai. If crewai is running, close it and run this again."
case ":$PATH:" in
  *":$dir:"*) on_path=1 ;;
  *) on_path=0 ;;
esac
if [ "$on_path" = 0 ] && [ "${CREWAI_NO_PATH:-0}" != "1" ]; then
  line="export PATH=\"$dir:\$PATH\""
  uses_zsh=0
  case "${SHELL:-}" in *zsh) uses_zsh=1 ;; esac
  for rc in "$HOME/.profile" "$HOME/.bashrc" "$HOME/.zshrc"; do
    # Touch files that exist, plus .profile (so there is always one) and .zshrc for zsh users.
    if [ -f "$rc" ] || [ "$rc" = "$HOME/.profile" ] || { [ "$rc" = "$HOME/.zshrc" ] && [ "$uses_zsh" = 1 ]; }; then
      grep -qsF "$line" "$rc" 2>/dev/null || printf '\n# crewai\n%s\n' "$line" >> "$rc"
    fi
  done
  # fish keeps its own config.
  uses_fish=0
  if [ -d "$HOME/.config/fish" ]; then uses_fish=1; fi
  case "${SHELL:-}" in *fish) uses_fish=1 ;; esac
  if [ "$uses_fish" = 1 ]; then
    fish_rc="$HOME/.config/fish/config.fish"
    mkdir -p "$HOME/.config/fish"
    fish_line="fish_add_path \"$dir\""
    grep -qsF "$fish_line" "$fish_rc" 2>/dev/null || printf '\n# crewai\n%s\n' "$fish_line" >> "$fish_rc"
  fi
  say "Added $dir to your PATH in your shell startup files. Open a new terminal to pick it up."
fi

version=$("$dir/crewai" --version 2>/dev/null || echo "installed")
say ""
say "crewai $version is installed at $dir/crewai"
say "Open a project folder and run: crewai"
say "To look around first: crewai --demo"
