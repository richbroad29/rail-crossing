#!/bin/bash
# Capacity check (crossing-launch Stage 9 step 2): what the server's processor and memory do over 25 hours.
# Runs ON the server, read-only, at low priority, and stops by itself. Every 5 minutes it appends one sample of
# cumulative counters to ~/capacity/samples-<UTC start>.log; capacity-read.js (on the Mac) turns two samples into a rate.
#
# Start it (on the server, from ~/capacity/; all three streams redirected, or the ssh session never closes):
#   nohup nice -n 19 ~/capacity/capacity-sample.sh > /dev/null 2>&1 < /dev/null &
#
# One sample: "=== <UTC time>", epoch seconds, /proc/loadavg, the /proc/stat "cpu" line (user nice system idle iowait
# irq softirq steal ...), swap and major-fault counters, MemAvailable and SwapFree, then "svc <service> <pid> <utime>
# <stime> VmRSS" per service below (a pid change = a restart), then every process with CPU time (pid, seconds, RSS,
# name) for finding anything unexpected. ~530 KB a day. Same format as live-crossings ticket 02's 17-18 Dec run.
SERVICES=${SERVICES:-"rail-crossing rail-darwin-log caddy"}
HOURS=${HOURS:-25}
mkdir -p ~/capacity
OUT=~/capacity/samples-$(date -u +%Y%m%dT%H%M).log
echo "hz $(getconf CLK_TCK) cpus $(nproc)" >> "$OUT"
END=$(( $(date +%s) + HOURS * 3600 ))
while [ "$(date +%s)" -lt "$END" ]; do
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
  sleep 300
done
