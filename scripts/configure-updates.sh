#!/bin/sh
# Emit a Compose env file. Never contacts Docker or starts a worker.
set -eu
export LC_ALL=C
fail() { echo "$*" >&2; exit 1; }
[ "$#" -ge 1 ] && [ "$#" -le 3 ] || fail "Usage: $0 HOST_ID [INTERVAL_HOURS [JITTER_MINUTES]]"
host=$1
case "$host" in ''|[!a-z0-9]*|*[!a-z0-9-]*) fail "Use lowercase letters, digits and hyphens for the host identifier."; esac
[ "${#host}" -le 63 ] || fail "Host identifier exceeds 63 characters."
interval=${2-24}
case "$interval" in 1|2|3|4|6|8|12|24) ;; *) fail "Interval must be a positive divisor of 24 hours."; esac
window=${3-$((interval * 60))}
case "$window" in ''|*[!0-9]*|0?*|?????*) fail "Use a decimal jitter window in minutes."; esac
[ "$window" -le $((interval * 60)) ] || fail "Jitter window must fit inside the interval."
offset=0
if [ "$window" -gt 0 ]; then
  checksum=$(printf '%s' "$host" | cksum)
  offset=$(awk -v hash="${checksum%% *}" -v minutes="$window" 'BEGIN { printf "%d", hash % (minutes * 60) }')
fi
hour=$((offset / 3600))
hours=$hour
while [ $((hour + interval)) -lt 24 ]; do
  hour=$((hour + interval))
  hours="$hours,$hour"
done
printf 'RUNWAKE_UPDATE_HOST=%s\n' "$host"
printf "RUNWAKE_UPDATE_SCHEDULE='%d %d %s * * *'\n" "$((offset % 60))" "$((offset / 60 % 60))" "$hours"
