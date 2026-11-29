#!/bin/sh
set -eu

# Base package and account setup, run as root in the disposable build VM.
# Inputs:
#   $1 - guest home directory path

guest_home=$1

export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq --no-install-recommends \
  git dtach ncurses-bin ca-certificates curl procps
groupmod -n agent node
usermod -l agent -m -d "$guest_home" node
install -d -m 0755 -o agent -g agent /work /run/agent-box
install -d -m 0755 -o root -g root /usr/local/libexec
