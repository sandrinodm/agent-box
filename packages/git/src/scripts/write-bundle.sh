#!/bin/sh
set -eu

# Write a private, size-bounded Git bundle without overwriting an existing file or symlink.
# Inputs:
#   ABX_BUNDLE_LIMIT_BLOCKS - ulimit -f block limit (512-byte blocks)
#   ABX_BUNDLE_OUTPUT       - destination bundle path (must not exist)
#   ABX_GIT_OBJECT_DIR      - Git object directory to pack from
#   "$@"                    - git binary and bundle-create arguments

test ! -e "$ABX_BUNDLE_OUTPUT" && test ! -L "$ABX_BUNDLE_OUTPUT"
umask 077
set -C
ulimit -f "$ABX_BUNDLE_LIMIT_BLOCKS"
export GIT_OBJECT_DIRECTORY="$ABX_GIT_OBJECT_DIR"
exec "$@" > "$ABX_BUNDLE_OUTPUT"
