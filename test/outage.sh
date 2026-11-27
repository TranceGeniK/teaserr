#!/bin/bash
# Outage test: no title may be lost across a Seerr outage.
# Run: test/outage.sh (takes about 2 minutes)
cd "$(dirname "$0")/.." || exit 1
S=$(mktemp -d); trap 'rm -rf "$S"' EXIT; mkdir -p $S/outage/cfg
echo '{"seerrUrl":"http://127.0.0.1:5098","apiKey":"mock-key","minQuality":0,"language":"en"}' > $S/outage/cfg/settings.json
node test/mock.js & MP=$!
env -i PATH="$PATH" HOME="$HOME" PORT=18495 CONFIG_DIR=$S/outage/cfg node server.js > $S/outage/srv.log 2>&1 & SP=$!
until curl -s localhost:18495/healthz >/dev/null; do sleep 0.2; done; sleep 3
curl -s -c $S/jar -H 'Content-Type: application/json' -d '{"method":"apikey","apiKey":"mock-key"}' localhost:18495/api/auth/signin >/dev/null
feed() { curl -s -b $S/jar "localhost:18495/api/feed?section=$1&n=10"; }
keys() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const d=JSON.parse(s);for(const i of d.items)console.log(i.key);if(!d.items.length)console.error("  empty, failing="+d.failing)})'; }
: > $S/outage/got
echo "-- before outage: trending x1"; feed trending | keys >> $S/outage/got
curl -s localhost:5098/_down >/dev/null; echo "-- Seerr DOWN"
for i in 1 2 3; do for sec in trending popular upcoming foryou; do echo -n "$i $sec:" >&2; feed $sec | keys >> $S/outage/got; echo >&2; done; done
echo "-- got so far: $(sort -u $S/outage/got | wc -l)"
grep -i "failed\|warming" $S/outage/srv.log | head -12; sleep 20; curl -s localhost:5098/_up >/dev/null; echo "-- Seerr UP after ~20s more, waiting 65s for retries"
sleep 65
for i in $(seq 1 12); do for sec in trending popular upcoming foryou recommended; do feed $sec | keys >> $S/outage/got 2>/dev/null; done; done
# 99: the mock's movie:1016 is blocklisted in Seerr, never served
echo "-- distinct titles served overall: $(sort -u $S/outage/got | wc -l) / 99 (dupes: $(sort $S/outage/got | uniq -d | wc -l))"
echo "-- missing: $(comm -23 <(for b in 1000:movie 2000:movie 3000:tv 4000:movie 5000:tv; do for i in $(seq 0 19); do echo "${b#*:}:$(( ${b%:*} + i ))"; done; done | grep -vx movie:1016 | sort) <(sort -u $S/outage/got) | tr '\n' ' ')"
grep -c "failed" $S/outage/srv.log
kill $SP $MP
