#!/bin/sh
# Test server only: shows the last messages from the development SMS outbox (time, phone, login code).
f=/opt/mindos/data/dev-outbox.jsonl
[ -s "$f" ] || { echo "no messages yet"; exit 0; }
tail -n 5 "$f" | sed -E 's/^\{"at":"([^"]+)","to":"([^"]+)","text":"(.*)"\}$/\1  \2  \3/; s/\\n/ /g; s/MindOS [^0-9]*: ([0-9]{4,8}) .*$/code: \1/'
