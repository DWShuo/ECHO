#!/bin/sh
set -eu
umask 077
mkdir -p /data
chown bun:bun /data
chmod 700 /data
exec gosu bun "$@"
