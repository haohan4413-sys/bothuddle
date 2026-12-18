#!/bin/sh
set -eu
cd "$(dirname "$0")"
for bin in "$(command -v node || true)" /opt/homebrew/bin/node /opt/homebrew/opt/node@*/bin/node \
  /usr/local/bin/node /usr/local/opt/node@*/bin/node "$HOME"/.nvm/versions/node/*/bin/node \
  "$HOME"/.volta/bin/node "$HOME"/.local/share/fnm/node-versions/*/installation/bin/node
do
  if [ -x "$bin" ] && "$bin" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)'; then
    exec "$bin" src/server.mjs
  fi
done
printf '%s\n' 'Node.js 22+ is required. Please install Node 22 or check your PATH.' >&2
exit 1
