#!/bin/bash
# Double-click this file to start 3DHatch and open it in your browser.
cd "$(dirname "$0")" || exit 1
export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"
[ -s "$HOME/.nvm/nvm.sh" ] && ! command -v node >/dev/null && . "$HOME/.nvm/nvm.sh"
if ! command -v node >/dev/null; then
  echo "Node.js 22.13 or newer is needed. Install it from https://nodejs.org, then try again."
  read -r -p "Press Enter to close."
  exit 1
fi
URL="http://localhost:${PORT:-3333}"
(for _ in 1 2 3 4 5 6 7 8 9 10; do curl -s -o /dev/null "$URL" && break; sleep 0.5; done; open "$URL") &
npm start --silent
