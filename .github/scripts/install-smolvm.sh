#!/bin/sh
set -eu

version=1.37.0
case "$(uname -m)" in
  x86_64)
    arch=x86_64
    sha256=899dce2a1145f0a0519a41e7a13a7c5cad49dc530d29a4f4aac19d57cd567775
    ;;
  aarch64)
    arch=arm64
    sha256=8c5658f493c52c892251af43fff687d536e2dea7d1862aaffc9f513a91a825b1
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
