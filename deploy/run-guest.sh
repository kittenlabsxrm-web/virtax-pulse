#!/bin/sh
set -eu
ROOT="/virtax/services/pulse"
exec "${ROOT}/usr/lib/x86_64-linux-gnu/ld-linux-x86-64.so.2" \
  --library-path "${ROOT}/usr/lib/x86_64-linux-gnu:${ROOT}/lib/x86_64-linux-gnu" \
  "${ROOT}/usr/local/bin/node" \
  "${ROOT}/app/guest.mjs" "$@"
