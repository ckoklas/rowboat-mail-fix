#!/usr/bin/env bash
# usage: ab-flake.sh <runs> <nameA> <wtA> <nameB> <wtB>   -> logs/ab-summary.txt
# Alternates full core vitest runs on two trees under identical container limits
# to compare intermittent-failure rates.
N=$1; NA=$2; WA=$3; NB=$4; WB=$5
: > logs/ab-summary.txt
for i in $(seq 1 "$N"); do
  for pair in "$NA|$WA" "$NB|$WB"; do
    name=${pair%%|*}; wt=${pair##*|}
    ./run.sh "$name" "$wt" --offline -- "cd apps/x/packages/core && npx vitest run --maxWorkers=6" > "logs/ab-$name-$i.log" 2>&1
    r=$(sed 's/\x1b\[[0-9;]*m//g' "logs/ab-$name-$i.log" | grep -E "^\s+Tests " | tr -s ' ')
    f=$(sed 's/\x1b\[[0-9;]*m//g' "logs/ab-$name-$i.log" | grep " FAIL " | head -2 | tr '\n' ';')
    echo "$name run$i:$r $f" >> logs/ab-summary.txt
  done
done
echo DONE >> logs/ab-summary.txt
