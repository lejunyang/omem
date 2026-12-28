#!/bin/sh
# The adapter runs inside the project environment. Its own bridge still uses the service runtime.
exec "$CODEX_OMEM_NODE" "${0%/*}/codex-prefetch.cjs" "$@"
