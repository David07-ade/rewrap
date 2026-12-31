#!/bin/sh
# Ship the elves to their Sprites. Usage: scripts/deploy.sh [head|chamber|deadline ...]   (default: all three)
# Each Sprite gets the code, a shared key that only lets the Head Elf hand out work, and one HTTP service.
set -e
cd "$(dirname "$0")/.."
SX=./sx.sh
ORG_SUFFIX=b6wwp
[ -f .elf-key ] || (umask 077; python -c "import secrets; print(secrets.token_urlsafe(32))" > .elf-key)

ex() { s=$1; shift; q=""; for a in "$@"; do q="$q&cmd=$(python -c "import urllib.parse,sys;print(urllib.parse.quote(sys.argv[1]))" "$a")"; done; $SX POST "/sprites/$s/exec?${q#&}" | tr -cd '[:print:]\n\t'; }

ship() {
  elf=$1; sprite=elves-$elf
  case $elf in
    head) files="common head data samples"; cmd=node; args='["/home/sprite/elves/head/server.ts"]'
          env="{\"PORT\":\"8080\",\"ELF_CHAMBER_URL\":\"https://elves-chamber-$ORG_SUFFIX.sprites.app\",\"ELF_DEADLINE_URL\":\"https://elves-deadline-$ORG_SUFFIX.sprites.app\",\"ELF_PUBLIC_URL\":\"https://elves-head-$ORG_SUFFIX.sprites.app\"}" ;;
    chamber) files="chamber"; cmd=python3; args='["/home/sprite/elves/chamber/receipt_elf.py"]'; env='{"PORT":"8080"}' ;;
    deadline) files="common deadline data"; cmd=node; args='["/home/sprite/elves/deadline/deadline_elf.ts"]'; env='{"PORT":"8080"}' ;;
  esac
  echo "== $sprite"
  tar czf "/tmp/$elf.tgz" $files
  $SX PUT "/sprites/$sprite/fs/write?path=/home/sprite/$elf.tgz&mkdirParents=true" -H "Content-Type: application/octet-stream" --data-binary "@/tmp/$elf.tgz" >/dev/null
  if [ "$elf" = chamber ]; then
    # The Receipt Elf keeps only a fingerprint of the pass, and gets a powerless "trap" user for its drill.
    python -c "import hashlib;print(hashlib.sha256(open('.elf-key','rb').read().strip()).hexdigest())" > /tmp/elf-key.sha256
    $SX PUT "/sprites/$sprite/fs/write?path=/home/sprite/elf-key.sha256&mode=0600" -H "Content-Type: application/octet-stream" --data-binary @/tmp/elf-key.sha256 >/dev/null
    ex "$sprite" sh -c "rm -f ~/elf-key; id trap >/dev/null 2>&1 || sudo -n useradd --no-create-home --shell /usr/sbin/nologin trap; chmod 750 ~; id trap"
  elif [ "$elf" = head ] && [ -f .workos.json ]; then
    # Optional sign-in: the WorkOS client id and API key, readable only by the Head Elf.
    $SX PUT "/sprites/$sprite/fs/write?path=/home/sprite/workos.json&mode=0600" -H "Content-Type: application/octet-stream" --data-binary @.workos.json >/dev/null
    $SX PUT "/sprites/$sprite/fs/write?path=/home/sprite/elf-key&mode=0600" -H "Content-Type: application/octet-stream" --data-binary @.elf-key >/dev/null
  else
    $SX PUT "/sprites/$sprite/fs/write?path=/home/sprite/elf-key&mode=0600" -H "Content-Type: application/octet-stream" --data-binary @.elf-key >/dev/null
  fi
  ex "$sprite" sh -c "rm -rf ~/elves && mkdir -p ~/elves && tar xzf ~/$elf.tgz -C ~/elves && rm ~/$elf.tgz && ls ~/elves"
  $SX DELETE "/sprites/$sprite/services/elf" >/dev/null 2>&1 || true
  $SX PUT "/sprites/$sprite/services/elf?duration=4s" -H "Content-Type: application/json" \
    -d "{\"cmd\":\"$cmd\",\"args\":$args,\"dir\":\"/home/sprite/elves\",\"http_port\":8080,\"env\":$env}" | tr -cd '[:print:]\n' | grep -o '"type":"[a-z]*"\|"data":"[^"]*"' | head -6
  $SX PUT "/sprites/$sprite" -H "Content-Type: application/json" -d '{"url_settings":{"auth":"public"}}' >/dev/null
}

# WorkOS keys can be pasted straight from the dashboard's .env box into .workos.env; turn them into .workos.json.
if [ -f .workos.env ]; then
  (umask 077; python -c "
import json,re
v={k:x.strip().strip('\"') for k,x in re.findall(r'^\s*(WORKOS_CLIENT_ID|WORKOS_API_KEY)\s*=\s*(.+?)\s*$', open('.workos.env').read(), re.M)}
assert v.get('WORKOS_CLIENT_ID','').startswith('client_') and v.get('WORKOS_API_KEY','').startswith('sk_'), 'check .workos.env: need WORKOS_CLIENT_ID=client_... and WORKOS_API_KEY=sk_...'
assert '...' not in v['WORKOS_API_KEY'], 'the API key is the hidden one with ...; use the copy button to get the full key'
json.dump({'client_id':v['WORKOS_CLIENT_ID'],'api_key':v['WORKOS_API_KEY']}, open('.workos.json','w'))
")
fi

for elf in ${*:-chamber deadline head}; do ship "$elf"; done
echo "done"
