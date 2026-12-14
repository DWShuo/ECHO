#!/bin/sh
set -eu
umask 077
mkdir -p /data /cache
chown bun:bun /data /cache
chmod 700 /data /cache
exec gosu bun "$@"
