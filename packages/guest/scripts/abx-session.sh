#!/bin/sh
set -u

mode=${1:-}
case "$mode" in
  save-cursor)
    if [ "$#" -lt 4 ] || [ "$3" != "--" ]; then
      exit 2
    fi
    marker=$2
    shift 3
    "$@"
    status=$?
    printf '\0337'
    : > "$marker"
    exit "$status"
    ;;
  wrap)
    if [ "$#" -lt 6 ] || [ "$5" != "--" ]; then
      exit 2
    fi
    socket=$2
    ended=$3
    detached=$4
    marker="$socket.ended"
    shift 5
    rm -f "$marker"
    "$@"
    status=$?
    if [ "$status" -eq 0 ]; then
      if [ -S "$socket" ]; then
        printf '\033[2A\r\033[2K%s\r\n\033[2K' "$detached"
      elif [ -e "$marker" ]; then
        printf '\0338\033[2A\r\033[J%s\r\n' "$ended"
      else
        printf '\033[2A\r\033[2K%s\r\n\033[2K' "$ended"
      fi
    fi
    rm -f "$marker"
    exit "$status"
    ;;
  *)
    exit 2
    ;;
esac
