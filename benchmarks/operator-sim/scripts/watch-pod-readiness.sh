#!/usr/bin/env bash
# Records every cluster pod's readiness once a second, one line per pod and sample:
#   <unix ms> <pod> <uid> <ip> Ready=<status>@<lastTransitionTime> gate=<status>@<lastTransitionTime>
# `gate` is valkey.io/initial-sync-complete (operator #637); "-" on operators without it.
#
#   CONTEXT=kind-bz-sim NS=valkey CLUSTER=bz ./scripts/watch-pod-readiness.sh > runs/<id>/pods.log
set -uo pipefail
CONTEXT=${CONTEXT:-kind-bz-sim} NS=${NS:-valkey} CLUSTER=${CLUSTER:-bz}
GATE=valkey.io/initial-sync-complete
TPL='{range .items[*]}{.metadata.name} {.metadata.uid} {.status.podIP} Ready={.status.conditions[?(@.type=="Ready")].status}@{.status.conditions[?(@.type=="Ready")].lastTransitionTime} gate={.status.conditions[?(@.type=="'$GATE'")].status}@{.status.conditions[?(@.type=="'$GATE'")].lastTransitionTime}{"\n"}{end}'
while :; do
  now=$(date +%s%3N)
  kubectl --context "$CONTEXT" -n "$NS" get pods -l "valkey.io/cluster=$CLUSTER" -o jsonpath="$TPL" 2>/dev/null | sed "s/^/$now /"
  sleep 1
done
