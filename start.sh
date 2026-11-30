#!/bin/sh
# Djari sur cet ordinateur (Mac, Linux) : sh start.sh
cd "$(dirname "$0")"
command -v node >/dev/null 2>&1 || { echo "Djari a besoin de Node.js 20 ou plus récent : https://nodejs.org (version LTS), puis relancez."; exit 1; }
exec node scripts/start.mjs
