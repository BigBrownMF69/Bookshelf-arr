#!/bin/sh
set -eu

app_password=${APP_PASSWORD:-}
app_secret=${APP_SECRET:-}

if [ "$app_password" = "replace-with-a-strong-password" ] || [ "${#app_password}" -lt 12 ]; then
  echo "Bookshelf-arr requires an APP_PASSWORD of at least 12 characters in .env." >&2
  exit 1
fi

if [ "$app_secret" = "replace-with-a-long-random-secret" ] || [ "${#app_secret}" -lt 16 ]; then
  echo "Bookshelf-arr requires a random APP_SECRET of at least 16 characters in .env." >&2
  exit 1
fi

mkdir -p /config /downloads /audiobooks
chown -R node:node /config

if ! gosu node test -w /downloads; then
  echo "Bookshelf-arr warning: /downloads is not writable by UID 1000 (node). Direct downloads may fail." >&2
fi

if ! gosu node test -w /audiobooks; then
  echo "Bookshelf-arr warning: /audiobooks is not writable by UID 1000 (node). Library imports may fail." >&2
fi

exec gosu node "$@"
