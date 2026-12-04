#!/usr/bin/env bash
# await-end.sh EXPECTED_REASON MINUTES: poll the detached session started
# earlier in this job until it ends, then check upterm's reason.
set -u
want=$1
minutes=$2
eval "$(jq -r '"export XDG_RUNTIME_DIR=\(.xdg.runtime|@sh) XDG_STATE_HOME=\(.xdg.state|@sh) XDG_CONFIG_HOME=\(.xdg.config|@sh) NAME=\(.name|@sh)"' <<<"$UPTERM_ACTION_DETACHED_SESSION")"
deadline=$(($(date +%s) + minutes * 60))
status='' reason=''
while [ "$(date +%s)" -lt "$deadline" ]; do
  info=$(upterm session info "$NAME" -o json 2>/dev/null) || info='{}'
  status=$(jq -r '.status // ""' <<<"$info")
  reason=$(jq -r '.reason // ""' <<<"$info")
  echo "$(date -u +%H:%M:%S) status=$status reason=$reason guests=$(jq -r '.guestCount // 0' <<<"$info") idleTimeout=$(jq -r '.idleTimeout // "-"' <<<"$info") idleDeadline=$(jq -r '.idleDeadline // "-"' <<<"$info") endAt=$(jq -r '.endAt // "-"' <<<"$info")"
  if [ "$status" = ended ] && [ -n "$reason" ]; then break; fi
  sleep 10
done
echo "SESSION_END status=$status reason=$reason want=$want"
[ "$status" = ended ] && [ "$reason" = "$want" ]
