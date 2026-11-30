#!/bin/sh
set -eu

version=1.37.7
case "$(uname -m)" in
  x86_64)
    arch=x86_64
    sha256=be1fc77abb10e8af9b54b72baf643aa26f2029d55581cd69e6f625c9562b6248
    ;;
  aarch64)
    arch=arm64
    sha256=212ca904eebd955a48702661746a4c1099578034ee66fa622d6fb12e353f2c22
    ;;
  *) echo 'smolvm requires an x86_64 or arm64 runner.' >&2; exit 1 ;;
esac

asset="smolvm-$version-linux-$arch.tar.gz"
archive="$RUNNER_TEMP/$asset"
curl --fail --silent --show-error --location --retry 3 --max-time 300 \
  "https://github.com/smol-machines/smolvm/releases/download/v$version/$asset" \
  --output "$archive"
printf '%s  %s\n' "$sha256" "$archive" | sha256sum --check --strict -

umask 022
mkdir -m 700 "$HOME/.smolvm"
tar -xzf "$archive" -C "$HOME/.smolvm" --strip-components=1 --no-same-permissions
mkdir -p "$HOME/.local/bin"
ln -s "$HOME/.smolvm/smolvm" "$HOME/.local/bin/smolvm"
test "$("$HOME/.local/bin/smolvm" --version)" = "smolvm $version"
