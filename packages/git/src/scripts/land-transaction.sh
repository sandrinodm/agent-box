#!/bin/sh
set -eu

# Apply a prepared candidate under a compare-and-set Git reference transaction.
# The prepared transaction locks both the destination ref and its checked-out HEAD while Git
# updates the index and worktree. The caller clears the recovery marker after recording success.
# Inputs:
#   ABX_GIT_DIR         - destination repository Git directory
#   ABX_CONTROLLED_DIR  - isolated bare Git directory with safe checkout attributes
#   ABX_WORKTREE        - destination repository working tree
#   ABX_INDEX_FILE      - destination repository index file
#   ABX_OBJECTS_DIR     - destination repository object directory
#   ABX_ATTRIBUTES_TREE - empty tree object used as GIT_ATTR_SOURCE
#   ABX_BRANCH          - full destination ref name (refs/heads/...)
#   ABX_OLD_COMMIT      - expected destination tip commit
#   ABX_NEW_COMMIT      - reviewed result commit or tree
#   ABX_RECOVERY_FILE   - recovery marker path inside ABX_GIT_DIR
#   ABX_LAND_MODE       - fast-forward or squash
#   "$@"                - git binary and common Git config flags

DESTINATION_CHANGED=21
DIRTY_WORKTREE=22
WORKTREE_CONFLICT=23

read_reply() {
  IFS= read -r reply <&4 && test "$reply" = "$1: ok"
}

run_git_in_worktree() {
  GIT_OBJECT_DIRECTORY="$ABX_OBJECTS_DIR" \
  GIT_INDEX_FILE="$ABX_INDEX_FILE" \
  GIT_ATTR_SOURCE="$ABX_ATTRIBUTES_TREE" \
    "$@"
}

umask 077
/usr/bin/mkfifo commands replies
"$@" --git-dir="$ABX_GIT_DIR" update-ref --stdin < commands > replies &
txn=$!
trap 'kill "$txn" 2>/dev/null || :; wait "$txn" 2>/dev/null || :' EXIT
trap 'exit 1' HUP INT TERM

exec 3>commands 4<replies
printf 'start\noption no-deref\n' >&3
if [ "$ABX_LAND_MODE" = squash ]; then
  printf 'verify %s %s\n' "$ABX_BRANCH" "$ABX_OLD_COMMIT" >&3
else
  printf 'update %s %s %s\n' "$ABX_BRANCH" "$ABX_NEW_COMMIT" "$ABX_OLD_COMMIT" >&3
fi
printf 'prepare\n' >&3
read_reply start && read_reply prepare || exit "$DESTINATION_CHANGED"

head="$("$@" --git-dir="$ABX_GIT_DIR" symbolic-ref --no-recurse HEAD)"
test "$head" = "$ABX_BRANCH" || exit "$DESTINATION_CHANGED"

cd "$ABX_WORKTREE"
check="$(run_git_in_worktree "$@" --git-dir="$ABX_CONTROLLED_DIR" --work-tree="$ABX_WORKTREE" \
  status --porcelain=v1 --untracked-files=no)"
test -z "$check" || exit "$DIRTY_WORKTREE"

run_git_in_worktree "$@" --git-dir="$ABX_CONTROLLED_DIR" --work-tree="$ABX_WORKTREE" \
  read-tree -n -m -u "$ABX_OLD_COMMIT" "$ABX_NEW_COMMIT" || exit "$WORKTREE_CONFLICT"

(set -C; printf '%s\n%s\n%s\n%s\n' "$ABX_BRANCH" "$ABX_OLD_COMMIT" "$ABX_NEW_COMMIT" "$ABX_LAND_MODE" > "$ABX_RECOVERY_FILE")

run_git_in_worktree "$@" --git-dir="$ABX_CONTROLLED_DIR" --work-tree="$ABX_WORKTREE" \
  read-tree -m -u "$ABX_OLD_COMMIT" "$ABX_NEW_COMMIT"

printf 'commit\n' >&3
read_reply commit
exec 3>&- 4<&-
wait "$txn"
trap - EXIT
