#!/bin/sh
# Usage: URL=https://... KEY=... [DIRECT=1 | SESSION=1 | LOAD=1] [PARALLEL=1] sh run.sh <service|object|loader> <calls> <ms between calls> [seconds until the reset]
# WAIT is the number of seconds to wait before the report. The default is 20.
run="$1-$(date +%s)-$$"
get() { curl -s -H "x-probe-key: $KEY" "$URL/$1"; echo; }
get "start?run=$run&kind=$1&calls=$2&every=$3&object=$run&direct=$DIRECT&session=$SESSION&load=$LOAD&parallel=$PARALLEL"
if [ -n "$4" ]; then sleep "$4"; get "reset?object=$run"; fi
sleep "${WAIT:-20}"
echo "$run: $(get "report?run=$run&object=$run")"
