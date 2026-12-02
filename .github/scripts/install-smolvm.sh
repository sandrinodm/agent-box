#!/bin/sh
set -eu

version=1.38.2
case "$(uname -m)" in
  x86_64)
    arch=x86_64
    sha256=e3bd8e348e3c7eda4cca44fc120cd37ef5aa8f9330c827cb025b5df36fcf49b4
    ;;
  aarch64)
    arch=arm64
    sha256=e62323b2c0489b69bc7301816b3f20e1f3692978423d43bb3f1604dcfe13498a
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
