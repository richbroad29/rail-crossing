#!/bin/bash
# Capacity check (crossing-launch, "The server's room"): what the server's processor and memory do. Runs ON the server, read-only,
# at low priority. One sample = cumulative counters; capacity-read.js (on the Mac) turns two samples into a rate.
#
# Always on (Rich's "go" for it first; a launch then never waits for a reading): one sample every 5 minutes from cron, into
# ~/capacity/always-<UTC date>.log, 14 days kept (~530 KB a day). One line in `crontab -e`:
#   */5 * * * * nice -n 19 $HOME/capacity/capacity-sample.sh once
# Or 25 hours that stop by themselves, into samples-<UTC start>.log (all three streams redirected, or the ssh session never closes):
#   nohup nice -n 19 ~/capacity/capacity-sample.sh > /dev/null 2>&1 < /dev/null &
#
# One sample: "=== <UTC time>", epoch seconds, /proc/loadavg, the /proc/stat "cpu" line (user nice system idle iowait
# irq softirq steal ...), swap and major-fault counters, MemAvailable and SwapFree, then "svc <service> <pid> <utime>
# <stime> VmRSS" per service below (a pid change = a restart), then every process with CPU time (pid, seconds, RSS,
# name) for finding anything unexpected.
SERVICES=${SERVICES:-"rail-crossing rail-darwin-log caddy"}
HOURS=${HOURS:-25}
DIR=${CAPACITY_DIR:-$HOME/capacity}
mkdir -p "$DIR"
sample() {
  {
    echo "=== $(date -u +%Y-%m-%dT%H:%M:%SZ)"
    date -u +%s; cat /proc/loadavg; head -1 /proc/stat
    grep -E "^(pswpin|pswpout|pgmajfault) " /proc/vmstat; grep -E "^(MemAvailable|SwapFree):" /proc/meminfo
    for s in $SERVICES; do
      p=$(systemctl show -p MainPID --value "$s")
      echo "svc $s $p $(cut -d" " -f14,15 /proc/$p/stat 2>/dev/null) $(grep VmRSS /proc/$p/status 2>/dev/null)"
    done
    ps -eo pid,times,rss,comm --no-headers | awk '$2>0'
  } >> "$OUT" 2>&1
}
if [ "$1" = once ]; then
  OUT=$DIR/always-$(date -u +%Y%m%d).log
  [ -s "$OUT" ] || echo "hz $(getconf CLK_TCK) cpus $(nproc)" >> "$OUT"
  sample
  find "$DIR" -maxdepth 1 -name 'always-*.log' -mtime +14 -delete
  exit 0
fi
OUT=$DIR/samples-$(date -u +%Y%m%dT%H%M).log
echo "hz $(getconf CLK_TCK) cpus $(nproc)" >> "$OUT"
END=$(( $(date +%s) + HOURS * 3600 ))
while [ "$(date +%s)" -lt "$END" ]; do sample; sleep 300; done
