#!/bin/sh
# Install kimi-acp from the project's GitHub releases.
#
#   curl -fsSL https://raw.githubusercontent.com/luckzylp/kimi-code-acp/main/scripts/install.sh | sh
#
# Options (also read from the environment):
#   --version <x.y.z>   release to install (default: the latest one)
#   --dir <path>        where the executable goes (default: ~/.local/bin)
#   --base-url <url>    release host or a directory of built assets; the
#                       archive is read from <url>/kimi-acp-<target>.zip
#   --dry-run           print what would happen, change nothing
#
# The archive is checked against the `.sha256` published beside it before
# anything is installed.
set -eu

REPO="luckzylp/kimi-code-acp"
DEFAULT_BASE="https://github.com/${REPO}/releases"

VERSION="${KIMI_ACP_VERSION:-}"
INSTALL_DIR="${KIMI_ACP_INSTALL_DIR:-}"
BASE_URL="${KIMI_ACP_BASE_URL:-}"
DRY_RUN=0

say() {
  printf '%s\n' "$*" >&2
}

die() {
  printf 'kimi-acp install: %s\n' "$*" >&2
  exit 1
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --version)
      [ "$#" -ge 2 ] || die "--version needs a value"
      VERSION="$2"
      shift 2
      ;;
    --dir)
      [ "$#" -ge 2 ] || die "--dir needs a value"
      INSTALL_DIR="$2"
      shift 2
      ;;
    --base-url)
      [ "$#" -ge 2 ] || die "--base-url needs a value"
      BASE_URL="$2"
      shift 2
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    -h | --help)
      sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      die "unknown option: $1"
      ;;
  esac
done

# 1. Platform and architecture, in the names the release assets use.
os="$(uname -s)"
case "$os" in
  Linux) platform="linux" ;;
  Darwin) platform="darwin" ;;
  *) die "unsupported platform: $os (Linux and macOS are supported here; on Windows use scripts/install.ps1)" ;;
esac

arch="$(uname -m)"
case "$arch" in
  x86_64 | amd64) arch="x64" ;;
  aarch64 | arm64) arch="arm64" ;;
  *) die "unsupported architecture: $arch" ;;
esac
target="${platform}-${arch}"

# 2. Where the executable goes. `~/.local/bin` is the per-user bin directory the
# XDG layout and most modern installers use on both platforms; a system-wide
# prefix needs root and is left to a package manager.
if [ -z "$INSTALL_DIR" ]; then
  INSTALL_DIR="${HOME}/.local/bin"
fi

# The latest tag, from the release page's redirect — `github.com/<repo>/releases/latest`
# answers with `/releases/tag/vX.Y.Z` and is not subject to the API's per-IP
# limit, which a shared address reaches quickly.
resolve_latest_tag() {
  releases="https://github.com/${REPO}/releases/latest"
  if command -v curl >/dev/null 2>&1; then
    final="$(curl -fsSL -o /dev/null -w '%{url_effective}' "$releases" 2>/dev/null)" || final=""
  else
    final="$(wget -qO /dev/null --server-response "$releases" 2>&1 |
      sed -n 's/^ *Location: *\(.*\/releases\/tag\/.*\)$/\1/p' | head -n 1)" || final=""
  fi
  case "$final" in
    */releases/tag/*) printf '%s\n' "${final##*/}" ;;
    *) : ;;
  esac
}

if [ -z "$VERSION" ]; then
  if [ -n "$BASE_URL" ]; then
    die "a --base-url needs a --version (there is no 'latest' in a plain directory)"
  fi
  tag="$(resolve_latest_tag)"
  if [ -z "$tag" ]; then
    # The API answers the same question, when this address has quota left.
    api="https://api.github.com/repos/${REPO}/releases/latest"
    if command -v curl >/dev/null 2>&1; then
      tag="$(curl -fsSL "$api" 2>/dev/null | sed -n 's/.*"tag_name": *"\([^"]*\)".*/\1/p' | head -n 1)"
    else
      tag="$(wget -qO- "$api" 2>/dev/null | sed -n 's/.*"tag_name": *"\([^"]*\)".*/\1/p' | head -n 1)"
    fi
  fi
  [ -n "$tag" ] || die "could not resolve the latest release; pass --version"
  VERSION="${tag#v}"
fi
VERSION="${VERSION#v}"

archive="kimi-acp-${target}.zip"
if [ -n "$BASE_URL" ]; then
  base="${BASE_URL%/}"
  url="${base}/${archive}"
  sum_url="${url}.sha256"
else
  base="${BASE_URL:-$DEFAULT_BASE}"
  url="${base%/}/download/v${VERSION}/${archive}"
  sum_url="${url}.sha256"
fi

say "kimi-acp ${VERSION} (${target})"
say "  from ${url}"
say "  to   ${INSTALL_DIR}/kimi-acp"

if [ "$DRY_RUN" -eq 1 ]; then
  exit 0
fi

# 3. Fetch, verify, unpack.
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT INT TERM

# A dropped connection or a TLS reset mid-download is common enough on the
# networks this runs on that one attempt is not an install; both fetchers retry.
fetch() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 5 --retry-delay 2 --retry-all-errors --connect-timeout 30 "$1" -o "$2"
  else
    wget -qO "$2" --tries=5 --waitretry=2 --timeout=30 "$1"
  fi
}

fetch "$url" "${tmp}/${archive}"
fetch "$sum_url" "${tmp}/${archive}.sha256"

expected="$(cut -d' ' -f1 < "${tmp}/${archive}.sha256")"
[ -n "$expected" ] || die "the published checksum is empty"

if command -v sha256sum >/dev/null 2>&1; then
  actual="$(sha256sum "${tmp}/${archive}" | cut -d' ' -f1)"
elif command -v shasum >/dev/null 2>&1; then
  actual="$(shasum -a 256 "${tmp}/${archive}" | cut -d' ' -f1)"
else
  die "no sha256sum or shasum to verify the download"
fi
[ "$expected" = "$actual" ] || die "checksum mismatch for ${archive}
  expected ${expected}
  actual   ${actual}"

command -v unzip >/dev/null 2>&1 || die "unzip is needed to unpack ${archive}"
unzip -q "${tmp}/${archive}" -d "$tmp/unpacked"
chmod 755 "${tmp}/unpacked/kimi-acp"

mkdir -p "$INSTALL_DIR"
# Replace in one step so a running agent is not truncated mid-copy.
mv -f "${tmp}/unpacked/kimi-acp" "${INSTALL_DIR}/kimi-acp"
say "installed ${INSTALL_DIR}/kimi-acp"

# 4. Say what the shell still needs.
case ":${PATH}:" in
  *":${INSTALL_DIR}:"*)
    say "run: kimi-acp --version"
    ;;
  *)
    say ""
    say "${INSTALL_DIR} is not on PATH. Add it for this shell:"
    say "  export PATH=\"${INSTALL_DIR}:\$PATH\""
    say "and permanently in ~/.profile (or ~/.zshrc):"
    say "  echo 'export PATH=\"${INSTALL_DIR}:\$PATH\"' >> ~/.profile"
    ;;
esac

say ""
say "Point Zed at it as a custom agent:"
say "  \"command\": \"${INSTALL_DIR}/kimi-acp\""
