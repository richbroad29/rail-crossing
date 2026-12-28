#!/bin/bash
# tools/pack/pack-sync.sh (from ~/rc-data/pack/pack-sync.sh, replay-speed part 3, 9 Dec 2026; in the repo for the
# crossing-launch replay check, ticket 10): bring every COMPLETE day of replay input from the VPS into the Mac's log copy
# (default ~/rc-data/pack),
# one folder per source, file names as the VPS writes them (the replay harnesses' own patterns). Read-only on the VPS
# (rsync pulls). A day is complete once the VPS has rotated its file to .gz (03:20 the morning after); today's open files
# are never copied. Then tools/pack/pack-check.js writes each day's manifest and STATUS.md (which days are whole: the
# replay check refuses the others).
# Not copied: trust/ (35 MB/day; the replays read cancellations/, the part of it the app uses), sclass survey-* (the barrier scan's working files).
# usage: tools/pack/pack-sync.sh [packDir]        (Mac; RC_SSH_KEY overrides the key's path)
set -e
P=${1:-$HOME/rc-data/pack}; KEY=${RC_SSH_KEY:-$HOME/Downloads/ssh-key-2026-03-22.key}; VPS=ubuntu@130.162.167.237; L=rail-crossing/backend/data
SSH="ssh -o BatchMode=yes -i $KEY"
mkdir -p $P/td-all $P/sclass $P/td $P/td-TB $P/vstp $P/cancellations $P/darwin $P/schedule $P/applog $P/manifest
# 2. pull the rest: rotated (.gz) files only, so a day still being written is never taken
R="rsync -a --size-only -e '$SSH'"
eval $R "$VPS:$L/logs/td-all/'td-all-*.jsonl.gz'" $P/td-all/
eval $R --exclude="'survey-*'" "$VPS:$L/logs/sclass/'*.jsonl.gz'" $P/sclass/
eval $R "$VPS:$L/logs/td/'td-*.jsonl.gz'" $P/td/
eval $R "$VPS:$L/logs/td/TB/'td-*.jsonl.gz'" $P/td-TB/
# the LA and TB logs are no longer gzipped (from 2 Dec): a plain file is finished once its London day is over
TODAY=$(TZ=Europe/London date +%Y-%m-%d)
eval $R --exclude="'td-$TODAY.jsonl'" "$VPS:$L/logs/td/'td-*.jsonl'" $P/td/
eval $R --exclude="'td-$TODAY.jsonl'" "$VPS:$L/logs/td/TB/'td-*.jsonl'" $P/td-TB/
eval $R "$VPS:$L/logs/vstp/'vstp-*.jsonl.gz'" $P/vstp/
eval $R "$VPS:$L/logs/cancellations/'cancellations-*.jsonl.gz'" $P/cancellations/ || echo "no cancellations on the server yet: tools/replay/cancellations-cut.js makes them from its TRUST log"
eval $R "$VPS:$L/logs/darwin/'darwin-*.jsonl.br'" $P/darwin/
eval $R "$VPS:$L/schedule/archive/'cif-*.json.gz'" $P/schedule/
eval $R "$VPS:$L/logs/'20*.jsonl.gz'" $P/applog/
# 3. plain copies of the LA and TB logs (the harnesses read td-<day>.jsonl unzipped)
#    (from the .gz whenever there is one: a plain copy made before its day ended — 12 Nov's stopped at 21:25 — is replaced)
for f in $P/td/td-*.jsonl.gz $P/td-TB/td-*.jsonl.gz; do [ -f "$f" ] || continue; p=${f%.gz}; gunzip -c "$f" > "$p.tmp" && { cmp -s "$p.tmp" "$p" && rm "$p.tmp" || mv "$p.tmp" "$p"; }; done
# 4. manifests + STATUS.md
node "$(dirname "$0")/pack-check.js" "$P"
