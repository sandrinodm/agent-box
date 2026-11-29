#!/bin/sh
set -eu

# Remove build caches and writable package-manager state from the captured root filesystem.

apt-get clean
rm -rf /var/lib/apt/lists/* /root/.npm /tmp/*
