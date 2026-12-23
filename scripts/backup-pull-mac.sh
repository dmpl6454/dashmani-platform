#!/bin/bash
# =============================================================
# Off-server copy of the production backups, run on the office Mac.
#
# The nightly backup (scripts/backup.sh) writes to /opt/backups/dashmani on the SAME
# server it protects, and keeps only 7 nights. This copies every complete set to the
# external "Sud" drive and keeps ~7 months there, so losing the server (or its disk,
# or the Linode account) does not lose the backups.
#
# Run daily by launchd (installed by scripts/install-backup-pull-mac.sh). Steps:
#   1. the Sud drive must be mounted (else: macOS alert, exit 1);
#   2. rsync the server's backup folder into $DEST/mirror (an exact mirror of what the
#      server holds). The SSH key is limited on the server to `rrsync -ro` of that one
#      folder, so it can read backups and nothing else;
#   3. each set in the mirror whose SHA256SUMS_<ts>.txt exists (written LAST by the
#      server, so the set is complete) is hard-linked into $DEST/sets/<ts>/ (no extra space
#      while the mirror still holds it; it survives when the server prunes it). A set
#      without that file is unfinished (the server was cut off half-way) and never taken;
#   4. there every file is checked with `shasum -a 256 -c`, and only then a VERIFIED marker
#      is written. Verified sets are never overwritten; one that fails is copied again;
#   5. old sets are thinned out: the newest KEEP_NIGHTLY sets all stay; of the older ones,
#      the newest set of each week stays, for KEEP_WEEKLY weeks. Both count sets, never
#      days, so if the server stops making backups the ones we have are not aged away.
#      At most MAX_DELETE sets go per run, so neither a mistake here nor a flood of fake
#      sets on a hacked server can empty the drive in one go;
#   6. alert when the set of the last nightly run is missing — that run failed on the server
#      (the 2026-10-25 run died in the disk-full outage, and the May–July 2026 runs failed
#      silently for 15 weeks). A set someone made by hand the day before does not hide it.
# The status of the last run is in $DEST/STATUS.txt and ~/Library/Logs/dashmani-backup-pull.log.
#
# ⚠️ The sets hold the full database (client data, password hashes) and the config
# tarball holds the server's .env files (every secret, incl. META_TOKEN_ENC_KEY, which
# is needed to read stored Meta tokens after a restore). Folders are created 0700 and
# files 0600; keep the Sud drive physically secure.
# =============================================================
set -uo pipefail

HOST="${BACKUP_HOST:-root@172.105.53.101}"
KEY="${BACKUP_KEY:-$HOME/.ssh/dashmani_backup_pull}"
DEST="${BACKUP_DEST:-/Volumes/Sud/dashmani-backups}"
KEEP_NIGHTLY="${KEEP_NIGHTLY:-31}"  # then one a week:
KEEP_WEEKLY="${KEEP_WEEKLY:-26}"    # together ~7 months, ~20 GB at 0.35 GB a set
MAX_DELETE="${MAX_DELETE:-3}"
BACKUP_HOUR_UTC="${BACKUP_HOUR_UTC:-21}"  # 02:30 IST; change it together with the server's crontab
# rsync 3.x (Homebrew). macOS's built-in openrsync sends options the server's `rrsync`
# refuses ("invalid rsync-command syntax or options"), so it cannot be used here.
RSYNC="${RSYNC:-$( [ -x /opt/homebrew/bin/rsync ] && echo /opt/homebrew/bin/rsync || echo /usr/local/bin/rsync )}"

ts() { date "+%Y-%m-%d %H:%M:%S"; }
log() { echo "[$(ts)] $*"; }
alert() {
  log "ALERT: $1"
  /usr/bin/osascript -e "display notification \"$1\" with title \"Dashmani backups\" sound name \"Basso\"" >/dev/null 2>&1 || true
}
status() { printf '%s\n%s\n' "$(ts)" "$1" > "$DEST/STATUS.txt" 2>/dev/null || true; }

if [ ! -d "$(dirname "$DEST")" ] || ! mount | grep -q " on $(dirname "$DEST") "; then
  alert "Sud drive not connected — today's backup copy was skipped."
  exit 1
fi
umask 077
mkdir -p "$DEST/mirror" "$DEST/sets" || { alert "Can't write to $DEST."; exit 1; }
chmod 700 "$DEST" "$DEST/mirror" "$DEST/sets"

log "pulling from $HOST"
# -t keeps the server's mtimes (so unchanged files are skipped), --partial resumes a cut
# transfer, --delete keeps the mirror equal to the server (history lives in sets/).
if [ ! -x "$RSYNC" ]; then
  alert "rsync 3 is missing — run: brew install rsync"
  exit 1
fi
if ! /usr/bin/caffeinate -i "$RSYNC" -rt --partial --delete --exclude '*.tmp' \
    -e "ssh -i $KEY -o BatchMode=yes -o IdentitiesOnly=yes -o ConnectTimeout=20 -o ServerAliveInterval=30" \
    "$HOST:" "$DEST/mirror/"; then
  alert "Copying the backups from the server failed — see ~/Library/Logs/dashmani-backup-pull.log."
  status "FAILED: rsync"
  exit 1
fi
find "$DEST/mirror" -type f -exec chmod 600 {} + 2>/dev/null || true

verified_new=0
failed=0
gone() { alert "The Sud drive was disconnected during the backup copy."; exit 1; }
cd "$DEST/mirror" || gone
for stamp in $(ls -1 | sed -nE 's/^(db|uploads|config|manifest|SHA256SUMS)_([0-9]{8}_[0-9]{6}).*/\2/p' | sort -u); do
  set_dir="$DEST/sets/$stamp"
  [ -f "$set_dir/VERIFIED" ] && continue
  if [ ! -f "SHA256SUMS_${stamp}.txt" ]; then
    log "skipping $stamp: no checksum file, so the server never finished it"
    continue
  fi
  mkdir -p "$set_dir"
  for f in *_"$stamp".*; do
    ln -f "$f" "$set_dir/$f" 2>/dev/null || cp -p "$f" "$set_dir/$f" # exFAT has no hard links
  done
  # Checked where it is kept and marked last, so a set that did not arrive whole never counts.
  if ! result=$(cd "$set_dir" && /usr/bin/shasum -a 256 -c "SHA256SUMS_${stamp}.txt" 2>&1) \
    || ! printf 'verified %s by sha256 (server checksums)\n' "$(ts)" > "$set_dir/VERIFIED"; then
    log "$result"
    alert "Backup set $stamp failed its check — it will be copied again at the next run."
    rm -f ./*_"$stamp".* # the whole set: rsync would keep a damaged file of the right size
    failed=1
    continue
  fi
  log "verified $stamp"
  verified_new=$((verified_new + 1))
done

cd "$DEST/sets" || gone

# Verified sets, newest first. Exact names only: a folder kept here under any other name
# (say 20261220_020001-keep) is never counted and never deleted.
list_sets() {
  local marker
  for marker in */VERIFIED; do
    [ -f "$marker" ] && echo "${marker%/VERIFIED}"
  done | grep -E '^[0-9]{8}_[0-9]{6}$' | sort -r
}

# Reads list_sets, prints the sets that step 5 lets go. A date it can't read is kept.
sets_to_delete() {
  local name week last_week="" seen=0 weeks=0
  while read -r name; do
    seen=$((seen + 1))
    [ "$seen" -le "$KEEP_NIGHTLY" ] && continue
    week=$(date -j -f "%Y%m%d" "${name%%_*}" "+%G-%V" 2>/dev/null) || continue
    if [ "$week" != "$last_week" ]; then
      last_week=$week
      weeks=$((weeks + 1))
      [ "$weeks" -le "$KEEP_WEEKLY" ] && continue
    fi
    echo "$name"
  done
}

list_sets | sets_to_delete | sort | head -n "$MAX_DELETE" | while read -r old; do
  log "removing old set $old"
  rm -rf "$DEST/sets/$old"
done

# "Newest" ignores a set dated in the future (a wrong clock): it would hide every missed night.
newest=$(list_sets | awk -v now="$(date -u +%Y%m%d_%H%M%S)" '$0 <= now { print; exit }')
count=$(list_sets | wc -l | tr -d ' ')
if [ -z "$newest" ]; then
  alert "No verified backup on the Sud drive yet."
  status "NO VERIFIED SET"
  exit 1
fi
# The set's name is the server's clock: UTC.
newest_epoch=$(date -j -u -f "%Y%m%d_%H%M%S" "$newest" +%s 2>/dev/null || echo 0)
age_hours=$(( ( $(date +%s) - newest_epoch ) / 3600 ))
# The last nightly run that should be here by now; it gets 2 hours to finish.
due=$(( ( $(date +%s) - (BACKUP_HOUR_UTC + 2) * 3600 ) / 86400 * 86400 + BACKUP_HOUR_UTC * 3600 ))
state="OK"
if [ "$newest_epoch" -lt "$due" ]; then
  state="LATE"
  alert "Last night's backup is missing: the newest is ${age_hours} hours old. Check /var/log/dashmani-backup.log on the server."
fi
summary="$state: $count verified set(s), newest $newest (${age_hours}h old), $verified_new new this run$( [ "$failed" = 1 ] && echo ', SOME SETS FAILED')"
status "$summary"
log "$summary"
[ "$failed" = 1 ] && exit 1
exit 0
