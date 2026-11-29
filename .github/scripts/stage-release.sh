#!/bin/sh
set -eu

stage=${ABX_RELEASE_STAGE:?}
scriptc_manifest=node_modules/scriptc/bin/scriptc.exe.json
runtime_pack=$(jq -er '.runtime_pack | strings | select(length > 0)' "$scriptc_manifest")
runtime_pack="${scriptc_manifest%/*}/$runtime_pack"
license_paths=$(jq -er '.licenses[].path' "$runtime_pack/runtime-pack.json")

mkdir -p "$stage/licenses/scriptc"
install -m 0755 build/abx "$stage/abx"
cp LICENSE README.md THIRD-PARTY-NOTICES.md "$stage/"
cp licenses/scriptc-source-notices.txt licenses/pi-install-lock.txt "$stage/licenses/"

printf '%s\n' "$license_paths" | while IFS= read -r license_path; do
  test -s "$runtime_pack/$license_path"
  cp "$runtime_pack/$license_path" "$stage/licenses/scriptc/"
done
test -s "$stage/licenses/scriptc/scriptc-runtime.txt"
