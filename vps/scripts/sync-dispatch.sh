#!/usr/bin/env bash
# Vendor the exact wire protocol/store from the DSH plugin into this deployment.
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
plugin="${1:?usage: sync-dispatch.sh PLUGIN_PATH [--check]}"
for name in collab-agent.mjs collab-task-http.mjs collab-shift-task-http.mjs collab-tasks.mjs collab-settings-{authority,local,schema}.mjs; do
  if [[ "${2:-}" == "--check" ]]; then
    cmp "$plugin/lib/$name" "$here/src/dispatch/$name"
  else
    install -m 644 "$plugin/lib/$name" "$here/src/dispatch/$name"
  fi
done
rewrite_cli() {
  sed "s@from '../lib/collab-@from '../src/dispatch/collab-@g" "$plugin/scripts/collab-dispatch.mjs"
}
if [[ "${2:-}" == "--check" ]]; then
  rewrite_cli | cmp - "$here/scripts/collab-dispatch.mjs"
else
  rewrite_cli > "$here/scripts/collab-dispatch.mjs"
  chmod 755 "$here/scripts/collab-dispatch.mjs"
fi
