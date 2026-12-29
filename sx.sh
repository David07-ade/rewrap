#!/bin/sh
# Talk to the Sprites API with the saved token. Usage: sx.sh METHOD PATH [curl args...]
ST=$(python -c "import json,os; print(json.load(open(os.path.expanduser('~/.fly-agent/credentials.json')))['sprites_token'])")
M=$1; P=$2; shift 2
curl -s -X "$M" -H "Authorization: Bearer $ST" "https://api.sprites.dev/v1$P" "$@"
