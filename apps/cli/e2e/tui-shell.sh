#!/bin/sh
set -eu

/bin/stty -echo || exit 90
saved_modes=$(/bin/stty -g) || exit 91

tui_status=0
"$@" || tui_status=$?

restored_modes=$(/bin/stty -g) || exit 92
[ "$saved_modes" = "$restored_modes" ] || exit 93
printf '%s\n' 'TUI terminal modes restored'
exit "$tui_status"
