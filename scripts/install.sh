#!/bin/sh
# Install the abx CLI from a GitHub release.
#
#   curl -fsSL https://raw.githubusercontent.com/sandrinodm/agent-box/main/scripts/install.sh | sh
#
# Environment:
#   ABX_VERSION                 Release to install, e.g. 0.1.0 (default: the latest stable release).
#   ABX_INSTALL_DIR             Directory that receives the abx binary (default: $HOME/.local/bin).
#   ABX_VERIFY_ATTESTATION=1    Also verify GitHub build provenance with `gh attestation verify`.
#   ABX_RELEASES_URL            Releases base URL, for mirrors and tests
#                               (default: https://github.com/sandrinodm/agent-box/releases).
#
# The archive is always checked against the release's SHA256SUMS before anything is installed.
# Everything runs inside main(), so a partially downloaded script executes nothing.
set -eu

REPOSITORY='sandrinodm/agent-box'
DEFAULT_RELEASES_URL="https://github.com/$REPOSITORY/releases"
# Protocols curl and wget may use, including across redirects. Plain HTTP only for an explicit http:// mirror.
CURL_PROTO='=https'

say() {
  printf 'abx-install: %s\n' "$*" >&2
}

fail() {
  say "error: $*"
  exit 1
}

has() {
  command -v "$1" >/dev/null 2>&1
}

# Fetch a URL to a file, following redirects only over the allowed protocols.
download() {
  if has curl; then
    curl --fail --silent --show-error --location --retry 3 \
      --proto "$CURL_PROTO" --proto-redir "$CURL_PROTO" --output "$2" "$1"
  elif has wget; then
    if [ "$CURL_PROTO" = '=https' ]; then
      wget --quiet --tries=3 --https-only --output-document="$2" "$1"
    else
      wget --quiet --tries=3 --output-document="$2" "$1"
    fi
  else
    fail 'curl or wget is required.'
  fi
}

# Print the tag that the releases/latest URL redirects to, without the GitHub API rate limit.
latest_tag() {
  if has curl; then
    url=$(curl --fail --silent --show-error --location --retry 3 \
      --proto "$CURL_PROTO" --proto-redir "$CURL_PROTO" --output /dev/null \
      --write-out '%{url_effective}' "$1/latest") || return 1
  else
    url=$(wget --server-response --spider --https-only "$1/latest" 2>&1 | sed -n 's/^ *[Ll]ocation: *//p' | tail -n 1)
  fi

  case "$url" in
    */tag/v*) printf '%s\n' "${url##*/tag/}" ;;
    *) return 1 ;;
  esac
}

sha256_of() {
  if has sha256sum; then
    sha256sum "$1" | cut -d ' ' -f 1
  elif has shasum; then
    shasum -a 256 "$1" | cut -d ' ' -f 1
  else
    fail 'sha256sum or shasum is required to verify the download.'
  fi
}

# Print the expected checksum recorded for one archive name in a SHA256SUMS file.
expected_sha256() {
  while read -r sum name; do
    if [ "$name" = "$2" ] || [ "$name" = "*$2" ]; then
      printf '%s\n' "$sum"
      return 0
    fi
  done <"$1"
  return 1
}

# Map the host to a release archive platform suffix.
platform() {
  os=$(uname -s)
  arch=$(uname -m)
  case "$os" in
    Darwin)
      # A shell under Rosetta reports x86_64 on Apple silicon.
      if [ "$arch" = x86_64 ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || true)" = 1 ]; then
        arch=arm64
      fi
      [ "$arch" = arm64 ] || fail "macOS on $arch is not supported; abx requires Apple silicon."
      printf 'darwin-arm64\n'
      ;;
    Linux)
      if ! getconf GNU_LIBC_VERSION >/dev/null 2>&1; then
        fail 'abx Linux builds require glibc; this system does not report a GNU C library (musl is not supported).'
      fi
      case "$arch" in
        x86_64 | amd64) printf 'linux-x86_64-gnu\n' ;;
        aarch64 | arm64) printf 'linux-arm64-gnu\n' ;;
        *) fail "Linux on $arch is not supported; abx supports x86_64 and arm64." ;;
      esac
      ;;
    *) fail "$os is not supported; abx runs on macOS (Apple silicon) and Linux." ;;
  esac
}

main() {
  releases=${ABX_RELEASES_URL:-$DEFAULT_RELEASES_URL}
  releases=${releases%/}
  install_dir=${ABX_INSTALL_DIR:-}
  if [ -z "$install_dir" ]; then
    [ -n "${HOME:-}" ] || fail 'HOME is not set; set ABX_INSTALL_DIR.'
    install_dir="$HOME/.local/bin"
  fi

  case "$releases" in
    https://*) ;;
    http://*) CURL_PROTO='=http,https' ;;
    *) fail "ABX_RELEASES_URL must be an http(s) URL: $releases" ;;
  esac

  target=$(platform)
  has curl || has wget || fail 'curl or wget is required.'
  has tar || fail 'tar is required.'

  version=${ABX_VERSION:-}
  if [ -z "$version" ]; then
    tag=$(latest_tag "$releases") ||
      fail "could not find a published release at $releases (set ABX_VERSION to pick one)."
    version=${tag#v}
  fi
  version=${version#v}
  case "$version" in
    '' | *[!0-9A-Za-z.+-]*) fail "invalid version: $version" ;;
  esac

  archive="abx-$(printf '%s' "$version" | tr '+' '_')-$target.tar.gz"
  base="$releases/download/v$version"

  work=$(mktemp -d 2>/dev/null || mktemp -d -t abx-install)
  trap 'rm -rf "$work"' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM

  say "downloading abx $version for $target"
  download "$base/$archive" "$work/$archive" ||
    fail "could not download $base/$archive (is $version a published release?)"
  download "$base/SHA256SUMS" "$work/SHA256SUMS" ||
    fail "could not download $base/SHA256SUMS"

  expected=$(expected_sha256 "$work/SHA256SUMS" "$archive") ||
    fail "SHA256SUMS has no entry for $archive"
  actual=$(sha256_of "$work/$archive")
  [ "$actual" = "$expected" ] ||
    fail "checksum mismatch for $archive (expected $expected, got $actual)"
  say 'checksum verified'

  if [ "${ABX_VERIFY_ATTESTATION:-0}" = 1 ]; then
    has gh || fail 'ABX_VERIFY_ATTESTATION=1 requires the GitHub CLI (gh).'
    gh attestation verify "$work/$archive" --repo "$REPOSITORY" >/dev/null ||
      fail "build provenance attestation did not verify for $archive"
    say 'build provenance verified'
  fi

  mkdir "$work/unpacked"
  tar -xzf "$work/$archive" -C "$work/unpacked" abx ||
    fail "could not extract abx from $archive"
  binary="$work/unpacked/abx"
  if [ ! -f "$binary" ] || [ -L "$binary" ]; then
    fail "$archive does not contain a regular abx binary"
  fi
  chmod 0755 "$binary"

  reported=$("$binary" --version 2>/dev/null) ||
    fail "the downloaded abx does not run on this system (on Linux, check that glibc is recent enough)."
  [ "$reported" = "abx $version" ] ||
    fail "the downloaded binary reports '$reported', expected 'abx $version'"

  mkdir -p "$install_dir" || fail "could not create $install_dir"
  staged="$install_dir/.abx.install.$$"
  cp "$binary" "$staged" || fail "could not write to $install_dir"
  chmod 0755 "$staged"
  mv -f "$staged" "$install_dir/abx" || {
    rm -f "$staged"
    fail "could not install into $install_dir"
  }

  say "installed abx $version to $install_dir/abx"
  case ":${PATH:-}:" in
    *":$install_dir:"*) ;;
    *) say "$install_dir is not on your PATH; add it, e.g. export PATH=\"$install_dir:\$PATH\"" ;;
  esac
}

main "$@"
