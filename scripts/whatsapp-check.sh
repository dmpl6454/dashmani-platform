#!/usr/bin/env bash
# Read-only check of the creator booking requests on WhatsApp. Run it ON THE SERVER:
#
#     cd /opt/dashmani-platform && bash scripts/whatsapp-check.sh
#
# It changes nothing and sends no message to anyone:
#   • reads apps/api/.env and prints no secret (lengths and the last 4 digits only);
#   • reads the database in a read-only session;
#   • reads the API's pm2 logs, nginx's access logs and the box's load (sar);
#   • asks our own API on 127.0.0.1 two harmless webhook questions (Meta's verify echo, and an
#     empty delivery signed with WHATSAPP_APP_SECRET that handles nothing), and sends that same
#     empty delivery once through the public address (marked "source=whatsapp-check", so later
#     runs leave it out of the nginx counts);
#   • makes GET calls to Meta's Graph API about our own WhatsApp number, message templates and
#     webhook subscription.
# Every problem it finds is repeated at the end under "Problems found". Paste the whole output
# back to Claude: it holds no token, secret or phone number.
set -u
export LC_ALL=C

APP_DIR="${APP_DIR:-/opt/dashmani-platform}"
ENV_FILE="${WA_CHECK_ENV_FILE:-$APP_DIR/apps/api/.env}"
NGINX_DIR="${WA_CHECK_NGINX_DIR:-/var/log/nginx}"   # test hook
SA_DIRS="${WA_CHECK_SA_DIR:-/var/log/sysstat /var/log/sa}"   # test hook
PROBLEMS=$(mktemp)
trap 'rm -f "$PROBLEMS"' EXIT

say()     { printf '%s\n' "$*"; }
head1()   { printf '\n==> %s\n' "$*"; }
okay()    { printf '    ok  %s\n' "$*"; }
note()    { printf '        %s\n' "$*"; }
problem() { printf '    !!  %s\n' "$*"; printf '%s\n' "$*" >> "$PROBLEMS"; }

[ -f "$ENV_FILE" ] || { say "No $ENV_FILE — run this on the server, in /opt/dashmani-platform."; exit 1; }

# The API loads this file with dotenv: within one file the LAST assignment of a key wins, a
# quoted value is taken as written, and an unquoted one ends at '#' and loses surrounding spaces.
envget() {
  local v
  v=$(grep -E "^[[:space:]]*(export[[:space:]]+)?$1[[:space:]]*=" "$ENV_FILE" 2>/dev/null | tail -1 \
      | sed -E "s/^[[:space:]]*(export[[:space:]]+)?$1[[:space:]]*=[[:space:]]*//" | tr -d '\r')
  case "$v" in
    \"*) v="${v#\"}"; v="${v%%\"*}" ;;
    \'*) v="${v#\'}"; v="${v%%\'*}" ;;
    *)   v="${v%%#*}"; v=$(printf '%s' "$v" | sed -E 's/[[:space:]]+$//') ;;
  esac
  printf '%s' "$v"
}
envcount() { grep -cE "^[[:space:]]*(export[[:space:]]+)?$1[[:space:]]*=" "$ENV_FILE" 2>/dev/null || true; }

say "WhatsApp booking requests: read-only check, $(date -u '+%Y-%m-%d %H:%M UTC')"
say "(nothing is changed and no message is sent)"

# ── 1. Settings ─────────────────────────────────────────────────────────────────────────────
head1 "1. WhatsApp settings in apps/api/.env (secrets are not printed)"
for k in WHATSAPP_ENABLED WHATSAPP_PHONE_NUMBER_ID WHATSAPP_ACCESS_TOKEN WHATSAPP_APP_SECRET WHATSAPP_VERIFY_TOKEN WHATSAPP_DISPLAY_NUMBER; do
  n=$(envcount "$k"); [ "${n:-0}" -gt 1 ] && problem "$k is set $n times in apps/api/.env; only the LAST line counts. Delete the others."
done
EN=$(envget WHATSAPP_ENABLED)
[ "$EN" = "1" ] && okay "WHATSAPP_ENABLED = 1" || problem "WHATSAPP_ENABLED is '${EN:-not set}' (must be 1): booking requests are switched off."
v=$(envget WHATSAPP_PHONE_NUMBER_ID)
if [ -z "$v" ]; then problem "WHATSAPP_PHONE_NUMBER_ID is not set."
elif printf '%s' "$v" | grep -qE '^[0-9]{10,20}$'; then okay "WHATSAPP_PHONE_NUMBER_ID set (${#v} digits)"
else problem "WHATSAPP_PHONE_NUMBER_ID is not a plain number (${#v} characters). It is the long ID from WhatsApp → API Setup, not the phone number."; fi
v=$(envget WHATSAPP_ACCESS_TOKEN)
if [ -z "$v" ]; then problem "WHATSAPP_ACCESS_TOKEN is not set."
else okay "WHATSAPP_ACCESS_TOKEN set (${#v} characters)"; printf '%s' "$v" | grep -q '[[:space:]]' && problem "WHATSAPP_ACCESS_TOKEN contains a space or a line break."; fi
v=$(envget WHATSAPP_APP_SECRET)
if [ -z "$v" ]; then problem "WHATSAPP_APP_SECRET is not set."
elif printf '%s' "$v" | grep -qiE '^[0-9a-f]{32}$'; then okay "WHATSAPP_APP_SECRET set (32 characters, the usual shape)"
else problem "WHATSAPP_APP_SECRET has ${#v} characters; a Meta app secret is 32 letters and digits (App settings → Basic → App secret)."; fi
v=$(envget WHATSAPP_VERIFY_TOKEN); [ -n "$v" ] && okay "WHATSAPP_VERIFY_TOKEN set" || problem "WHATSAPP_VERIFY_TOKEN is not set."
v=$(envget WHATSAPP_DISPLAY_NUMBER); v=$(printf '%s' "$v" | tr -cd '0-9')
[ -n "$v" ] && okay "WHATSAPP_DISPLAY_NUMBER ends in ${v: -4}" || problem "WHATSAPP_DISPLAY_NUMBER is not set: creators cannot see the Connect WhatsApp button."
TV=$(envget WHATSAPP_OFFER_TEMPLATE_VIDEO); TI=$(envget WHATSAPP_OFFER_TEMPLATE_IMAGE); TL=$(envget WHATSAPP_TEMPLATE_LANG); TO=$(envget WHATSAPP_OFFER_TEMPLATE_LANG); GV=$(envget WHATSAPP_GRAPH_VERSION)
note "templates: ${TV:-creator_booking_video} (video), ${TI:-creator_booking_image} (image), language ${TO:-${TL:-en}}, Graph ${GV:-v21.0}"
for k in WHATSAPP_SEND_ON_QUEUE WHATSAPP_SEND_BATCH CAMPAIGN_CRONS_ENABLED CAMPAIGN_RENDER_ENABLED CAMPAIGN_RENDER_MAX_LOAD CREATORS_ENABLED CREATOR_PUBLISH_ENABLED CAMPAIGN_MEDIA_DIR; do
  v=$(envget "$k"); [ -n "$v" ] && note "$k = $v"
done
[ "$(envget CAMPAIGN_CRONS_ENABLED)" = "0" ] && problem "CAMPAIGN_CRONS_ENABLED=0: the minute job that sends and retries WhatsApp requests never runs."

PID=$(pm2 pid api 2>/dev/null | tail -1 | tr -cd '0-9')
UPMIN=""
if [ -n "$PID" ] && [ "$PID" != "0" ]; then
  started=$(date -d "$(ps -o lstart= -p "$PID")" +%s 2>/dev/null || echo 0)
  [ "${started:-0}" -gt 0 ] && UPMIN=$(( ($(date +%s) - started) / 60 ))
  changed=$(stat -c %Y "$ENV_FILE")
  note "API process $PID started $(date -u -d "@$started" '+%Y-%m-%d %H:%M UTC'); .env last changed $(date -u -d "@$changed" '+%Y-%m-%d %H:%M UTC')"
  [ "$changed" -gt "$started" ] && problem "apps/api/.env was changed AFTER the API last started, so the running API still has the old values. Run: pm2 restart api"
else
  problem "pm2 has no running 'api' process."
fi

# ── 2. The box ──────────────────────────────────────────────────────────────────────────────
head1 "2. The server's load (a busy server holds a request's preview for a while)"
MAXLOAD=$(envget CAMPAIGN_RENDER_MAX_LOAD); MAXLOAD=${MAXLOAD:-1.5}
BUSYMIN=$(envget WHATSAPP_BUSY_WAIT_MIN); BUSYMIN=${BUSYMIN:-10}
MINFREE=$(envget WHATSAPP_PREVIEW_MIN_FREE_MB); MINFREE=${MINFREE:-150}
note "the API counts the server as busy above load $MAXLOAD or under 300 MB free memory. With the 28 Dec 2026 fix a"
note "request then waits at most $BUSYMIN min (WHATSAPP_BUSY_WAIT_MIN), and longer only while free memory is under"
note "$MINFREE MB (WHATSAPP_PREVIEW_MIN_FREE_MB), with a 'Waiting:' note on the request. Before that fix it waited with"
note "no limit and left no note."
NODEVIEW=$(node -e 'const os=require("os");process.stdout.write(os.loadavg()[0].toFixed(2)+" "+Math.round(os.freemem()/1048576))' 2>/dev/null || echo "? ?")
set -- $NODEVIEW
note "right now: load $1, free memory $2 MB (what the API sees)"
if [ "$1" != "?" ] && awk -v l="$1" -v m="$2" -v x="$MAXLOAD" 'BEGIN{exit !(l>x || m<300)}'; then
  note "→ busy now: a request that is waiting would keep waiting this minute"
fi
if command -v sar >/dev/null 2>&1; then
  for day in 0 1; do
    f=""; for d in $SA_DIRS; do [ -f "$d/sa$(date -d "-$day day" +%d)" ] && { f="$d/sa$(date -d "-$day day" +%d)"; break; }; done
    [ -n "$f" ] || continue
    label=$([ $day = 0 ] && echo today || echo yesterday)
    sar -q -f "$f" 2>/dev/null | awk '$1 ~ /^[0-9][0-9]:[0-9][0-9]:[0-9][0-9]$/ && $4 ~ /^[0-9.]+$/ {print $1, $4}' > "$PROBLEMS.q"
    sar -r -f "$f" 2>/dev/null | awk '$1 ~ /^[0-9][0-9]:[0-9][0-9]:[0-9][0-9]$/ && $3 ~ /^[0-9]+$/ {print $1, $3}' > "$PROBLEMS.r"
    awk -v x="$MAXLOAD" -v lbl="$label" 'FILENAME == ARGV[1] {avail[$1]=$2; next} { n++; busy = ($2 > x) || (($1 in avail) && avail[$1] < 307200); if (busy) b++ }
      END { if (n) printf "        %s: busy in %d of %d ten-minute samples (%d%%)\n", lbl, b, n, 100*b/n }' "$PROBLEMS.r" "$PROBLEMS.q"
    rm -f "$PROBLEMS.q" "$PROBLEMS.r"
  done
else
  note "(sar is not installed: no history)"
fi
command -v ffmpeg >/dev/null 2>&1 && okay "ffmpeg installed" || problem "ffmpeg is not installed: the video preview for WhatsApp cannot be made."

# ── Database (read-only session) ────────────────────────────────────────────────────────────
# The URL is taken apart by node and handed to psql as PG* variables: psql then never sees the
# URL, so none of its error messages can quote the password.
eval "$(DBURL="$(envget DATABASE_URL)" node -e '
  try {
    const u = new URL(process.env.DBURL || "");
    const sh = (s) => "\x27" + String(s).replace(/\x27/g, "\x27\\\x27\x27") + "\x27";
    const out = { PGHOST: u.hostname, PGPORT: u.port || "5432", PGUSER: decodeURIComponent(u.username), PGPASSWORD: decodeURIComponent(u.password), PGDATABASE: decodeURIComponent(u.pathname.replace(/^\//, "")) };
    for (const [k, v] of Object.entries(out)) console.log("export " + k + "=" + sh(v));
  } catch { console.log("export PGHOST=__unreadable__"); }
' 2>/dev/null)"
export PGOPTIONS='-c default_transaction_read_only=on -c statement_timeout=20000'
q()  { psql -X -At -F ' | ' -v ON_ERROR_STOP=1 -c "$1" 2>&1; }
qt() { psql -X -P pager=off -P footer=off -v ON_ERROR_STOP=1 -c "$1" 2>&1 | sed 's/^/        /'; }
NOW="(now() at time zone 'UTC')"
IST() { printf "to_char((%s at time zone 'UTC') at time zone 'Asia/Kolkata', 'DD Mon HH24:MI')" "$1"; }

head1 "3. Creators who can get requests"
if [ "${PGHOST:-}" = "__unreadable__" ] || ! q "select 1" >/dev/null; then
  problem "Could not read the database with DATABASE_URL from apps/api/.env: $( [ "${PGHOST:-}" = "__unreadable__" ] && echo "the URL could not be read" || q 'select 1' | head -1 | cut -c1-200)"
else
  qt "select count(*) filter (where status='approved') as approved_creators,
             count(*) filter (where status='approved' and whatsapp_number is not null) as with_whatsapp_number,
             count(*) filter (where status='approved' and whatsapp_number is not null and whatsapp_opt_in_at is not null) as requests_on,
             count(*) filter (where whatsapp_number is not null and whatsapp_opt_in_at is null) as number_but_requests_off
      from creators"
  on=$(q "select count(*) from creators where status='approved' and whatsapp_number is not null and whatsapp_opt_in_at is not null")
  [ "$on" = "0" ] && problem "No approved creator has booking requests on WhatsApp switched on, so nothing is ever sent. (Settings → Booking requests on WhatsApp → Connect.)"

  head1 "4. Requests sent on WhatsApp in the last 30 days"
  qt "select status, count(*) as requests, max(attempts) as max_tries
      from creator_whatsapp_messages where direction='out' and kind='offer' and created_at > $NOW - interval '30 days'
      group by 1 order by 2 desc"
  note "last 15 (times in IST):"
  qt "select $(IST m.created_at) as queued, $(IST m.updated_at) as last_change, m.status, m.attempts as tries,
             coalesce(i.status,'-') as post_now, left(coalesce(m.error,''), 150) as error
      from creator_whatsapp_messages m left join campaign_booking_items i on i.id = m.item_id
      where m.direction='out' and m.kind='offer' order by m.created_at desc limit 15"
  wn=$(q "select count(*) from creator_whatsapp_messages where direction='out' and kind='offer' and status in ('queued','sending')")
  if [ "${wn:-0}" != "0" ]; then
    # Age: a 'sending' row from when it was claimed (updated_at), a queued one from when it was
    # made. Rows queued together share created_at: the one with a note comes first.
    oldest=$(q "select round(extract(epoch from ($NOW - case when status='sending' then updated_at else created_at end))/60)::int || ' | ' || attempts || ' | ' || status || ' | ' || coalesce(left(error, 160), '')
                from creator_whatsapp_messages where direction='out' and kind='offer' and status in ('queued','sending')
                order by created_at, (error is null), id limit 1")
    moved=$(q "select count(*) from creator_whatsapp_messages where direction='out' and kind='offer'
               and status not in ('queued','sending') and updated_at > $NOW - interval '5 minutes'")
    omin=$(printf '%s' "$oldest" | cut -d'|' -f1 | tr -d ' '); otries=$(printf '%s' "$oldest" | cut -d'|' -f2 | tr -d ' ')
    ostatus=$(printf '%s' "$oldest" | cut -d'|' -f3 | tr -d ' '); oerr=$(printf '%s' "$oldest" | cut -d'|' -f4- | sed 's/^ //')
    if [ "${omin:-0}" -lt 3 ]; then note "$wn request(s) about to be sent (the oldest is ${omin} min old)."
    elif [ -n "$UPMIN" ] && [ "$UPMIN" -lt 7 ]; then note "$wn request(s) waiting; the API started $UPMIN min ago and its first WhatsApp pass runs 5 min after a start. Run the check again in a few minutes."
    elif printf '%s' "$oerr" | grep -q '^Waiting:'; then problem "$wn request(s) still waiting; the oldest, ${omin} min old, says: $oerr"
    elif [ "${otries:-0}" != "0" ]; then problem "$wn request(s) still waiting; the oldest, ${omin} min old, is being retried after: ${oerr:-an error}"
    elif [ "$ostatus" = "sending" ]; then problem "$wn request(s) still waiting; the oldest has been 'sending' for ${omin} min since it was picked up (the API stopped while sending it, or is stuck); it is retried after 10 minutes."
    elif [ "${moved:-0}" != "0" ]; then note "$wn request(s) waiting, the oldest ${omin} min old: they are being worked through ($moved left the queue in the last 5 min; a few go each minute)."
    else problem "$wn request(s) still waiting, the oldest ${omin} min old, with no note, and none left the queue in the last 5 min. Before the 28 Dec 2026 fix a busy server held requests this way without a note (see section 2: was the load high?). Otherwise the minute job is not running: check CAMPAIGN_CRONS_ENABLED (section 1), the API's answers in section 9 and 'tick failed' in section 7."; fi
  fi
  fails=$(q "select count(*) from creator_whatsapp_messages where direction='out' and kind='offer' and status='failed' and created_at > $NOW - interval '30 days'")
  if [ "${fails:-0}" != "0" ]; then
    problem "$fails request(s) failed in the last 30 days. Reasons:"
    q "select count(*) || '× ' || left(coalesce(error,'(no reason)'), 220) from creator_whatsapp_messages
       where direction='out' and kind='offer' and status='failed' and created_at > $NOW - interval '30 days'
       group by error order by count(*) desc limit 6" | sed 's/^/            /' | tee -a "$PROBLEMS"
  fi

  head1 "5. Answers from creators on WhatsApp in the last 30 days"
  qt "select case when kind='button' and body like 'accept:%' then 'Approve taps'
                  when kind='button' and body like 'decline:%' then 'Decline taps'
                  when kind='button' then 'other buttons'
                  when kind='text' and body ~* '^[[:space:]]*LINK' then 'LINK codes (connect)'
                  when kind='text' then 'texts (reasons etc.)' else kind end as what,
             count(*) as count, $(IST 'max(created_at)') as last
      from creator_whatsapp_messages where direction='in' and created_at > $NOW - interval '30 days'
      group by 1 order by 2 desc"
  qt "select kind as our_reply, status, count(*) as count, left(max(coalesce(error,'')), 150) as an_error
      from creator_whatsapp_messages where direction='out' and kind <> 'offer' and created_at > $NOW - interval '30 days'
      group by 1, 2 order by 3 desc"
  inb=$(q "select count(*) from creator_whatsapp_messages where direction='in'")
  [ "${inb:-0}" = "0" ] && note "No message from a connected creator has been stored yet (sign-in messages and receipts are not stored, so this alone proves nothing; section 8 shows what reaches the server)."
  note "Connect codes (LINK) made in Settings in the last 30 days:"
  qt "select count(*) as issued, count(*) filter (where used_at is not null) as used_or_replaced,
             count(*) filter (where used_at is null and expires_at <= $NOW) as expired_unused,
             count(*) filter (where used_at is null and expires_at > $NOW) as still_valid
      from creator_tokens where purpose='whatsapp_link' and created_at > $NOW - interval '30 days'"
  linked=$(q "select count(*) from creators where whatsapp_opt_in_at > $NOW - interval '30 days'")
  tried=$(q "select count(distinct creator_id) from creator_tokens where purpose='whatsapp_link' and created_at > $NOW - interval '30 days'")
  [ "${tried:-0}" -ge 2 ] && [ "${linked:-0}" = "0" ] && problem "$tried creator(s) made connect codes in Settings in the last 30 days, but none connected. Either the codes are not reaching us (wrong WHATSAPP_DISPLAY_NUMBER, or Meta does not deliver the webhook; see sections 8–10), or they were sent after they expired (30 min), or never sent."

  head1 "6. Posts offered to creators in the last 30 days, and the WhatsApp request for each"
  qt "select $(IST i.creator_offered_at) as offered, i.status as post_now,
             case when c.whatsapp_number is null then 'no number' when c.whatsapp_opt_in_at is null then 'requests off'
                  when c.status <> 'approved' then 'creator ' || c.status else 'on' end as creator_whatsapp,
             coalesce(m.status, '— none') as whatsapp_request, left(coalesce(m.error, ''), 110) as error
      from campaign_booking_items i
      join creators c on c.id = i.creator_id
      left join lateral (select status, error from creator_whatsapp_messages w
                         where w.item_id = i.id and w.direction='out' and w.kind='offer' order by w.created_at desc limit 1) m on true
      where i.creator_offered_at > $NOW - interval '30 days'
      order by i.creator_offered_at desc limit 15"
  none=$(q "select count(*) from campaign_booking_items i join creators c on c.id=i.creator_id
            where i.creator_offered_at > $NOW - interval '30 days' and c.status='approved'
              and c.whatsapp_number is not null and c.whatsapp_opt_in_at is not null and c.whatsapp_opt_in_at < i.creator_offered_at
              and not exists (select 1 from creator_whatsapp_messages w where w.item_id=i.id and w.direction='out' and w.kind='offer')")
  [ "${none:-0}" != "0" ] && problem "$none post(s) were offered to a creator who had WhatsApp on, but no WhatsApp request was ever queued for them."
  # The same filters as the API's own sweep (queueOpenOffers): an approved creator with requests
  # on, a live campaign, offered more than 2 min ago, more than 30 min left to answer. Requests for
  # an earlier offer of the same post do not count.
  open=$(q "with o as (
              select i.id,
                     count(w.id) as reqs,
                     count(w.id) filter (where w.status not in ('failed','skipped')) as live,
                     count(w.id) filter (where w.status='failed') as failed
              from campaign_booking_items i
              join creators c on c.id=i.creator_id
              join campaign_bookings b on b.id=i.booking_id
              left join creator_whatsapp_messages w on w.item_id=i.id and w.direction='out' and w.kind='offer'
                   and w.created_at >= coalesce(i.creator_offered_at, w.created_at)
              where i.status='awaiting_creator' and i.target_type='creator_asset' and b.status in ('approved','publishing')
                and (i.creator_respond_by is null or i.creator_respond_by > $NOW + interval '30 minutes')
                and i.creator_offered_at < $NOW - interval '2 minutes'
                and c.status='approved' and c.whatsapp_number is not null and c.whatsapp_opt_in_at is not null
              group by i.id)
            select count(*) filter (where reqs=0) || ' | ' ||
                   count(*) filter (where reqs>0 and live=0 and failed<3) || ' | ' ||
                   count(*) filter (where reqs>0 and live=0 and failed>=3)
            from o")
  never=$(printf '%s' "$open" | cut -d'|' -f1 | tr -d ' '); retry=$(printf '%s' "$open" | cut -d'|' -f2 | tr -d ' '); capped=$(printf '%s' "$open" | cut -d'|' -f3 | tr -d ' ')
  [ "${never:-0}" != "0" ] && problem "$never open offer(s) to creators who have WhatsApp on never had a WhatsApp request. Before the 28 Dec 2026 fix a request was made only at the moment of the offer; with it, the API asks for these by itself within a few minutes (no restart needed)."
  [ "${retry:-0}" != "0" ] && problem "$retry open offer(s) have only failed or skipped WhatsApp requests. With the 28 Dec 2026 fix each restart of the API makes one new request for them (at most 3 failures per offer). Fix the cause shown in section 4 FIRST: a restart before that only uses up a try."
  [ "${capped:-0}" != "0" ] && note "$capped open offer(s) reached the limit of 3 failed WhatsApp requests: they are not sent again (the creator has the email and the portal)."
  note "campaign history lines about WhatsApp (last 30 days):"
  qt "select $(IST created_at) as at, left(note, 170) as note from campaign_booking_events
      where actor_type = 'system' and note ilike '%whatsapp%' and created_at > $NOW - interval '30 days' order by created_at desc limit 12"
fi

# ── 7. Logs ─────────────────────────────────────────────────────────────────────────────────
head1 "7. API log lines about WhatsApp (newest last)"
LOGS=$(ls -1t "$HOME"/.pm2/logs/api-out*.log "$HOME"/.pm2/logs/api-error*.log 2>/dev/null | head -6)
if [ -n "$LOGS" ]; then
  # shellcheck disable=SC2086
  lines=$(grep -h -E 'creator-whatsapp|whatsapp-webhook|creator-whatsapp-signin' $LOGS 2>/dev/null | sort | tail -25)
  [ -n "$lines" ] && printf '%s\n' "$lines" | cut -c1-300 | sed 's/^/        /' || note "(none in the current pm2 logs)"
else
  note "(no pm2 log files found under $HOME/.pm2/logs)"
fi

# ── 8. Webhook deliveries reaching nginx ────────────────────────────────────────────────────
head1 "8. Webhook calls from Meta that reached the server (nginx, all kept logs)"
NG=$(ls -1 "$NGINX_DIR"/*access*.log* 2>/dev/null)
if [ -n "$NG" ]; then
  # This check's own test call (marked source=whatsapp-check) is left out: it is not Meta's.
  # The whole read runs at the lowest priority: a load above 1.5 holds the WhatsApp sender too.
  IONICE=""; command -v ionice >/dev/null 2>&1 && IONICE="ionice -c3"
  # shellcheck disable=SC2086
  hits=$(nice -n 19 $IONICE sh -c 'for f in "$@"; do case "$f" in *.gz) zcat -f "$f";; *) cat "$f";; esac; done' sh $NG 2>/dev/null \
         | grep -F '"POST /v1/webhooks/whatsapp' | grep -vF 'source=whatsapp-check')
  nfiles=$(printf '%s\n' $NG | wc -l)
  # nginx's time (27/Dec/2026:10:00:00) does not sort; turn it into 2026-12-27 10:00:00 first.
  dated=$(printf '%s\n' "$hits" | awk 'BEGIN { split("Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec", m, " "); for (i = 1; i <= 12; i++) mon[m[i]] = sprintf("%02d", i) }
           NF > 8 { t = substr($4, 2); split(t, a, /[\/:]/); printf "%s-%s-%s %s:%s:%s UTC %s\n", a[3], mon[a[2]], a[1], a[4], a[5], a[6], $9 }' | sort)
  first=$(printf '%s\n' "$dated" | head -1 | cut -c1-23); latest=$(printf '%s\n' "$dated" | tail -1 | cut -c1-23)
  if [ -z "$hits" ]; then
    problem "nginx has no POST /v1/webhooks/whatsapp from Meta in its $nfiles log file(s): Meta is not sending webhook calls to this server (or Cloudflare blocks them). Approve/Decline taps and LINK codes cannot arrive."
  else
    note "read $nfiles log file(s); Meta's calls from ${first:-?} to ${latest:-?}:"
    printf '%s\n' "$hits" | awk '{print $9}' | sort | uniq -c | awk '{printf "        HTTP %s: %s calls\n", $2, $1}'
    ok200=$(printf '%s\n' "$hits" | awk '$9==200' | wc -l)
    bad=$(printf '%s\n' "$hits" | awk '$9==400' | wc -l)
    lastbad=$(printf '%s\n' "$dated" | awk '$4 == "400"' | tail -1 | cut -c1-23)
    [ "$bad" -gt 0 ] && problem "$bad webhook call(s) were refused with 400 (signature mismatch), the latest at $lastbad: if they came from Meta, WHATSAPP_APP_SECRET is not the secret of the Meta app that sends the webhook. (Anyone can post to this address, so a few odd 400s prove nothing; many, with no 200s after them, do.)"
    off=$(printf '%s\n' "$hits" | awk '$9==503' | wc -l)
    [ "$off" -gt 0 ] && problem "$off webhook call(s) got 503 (WhatsApp switched off in the running API at the time)."
    big=$(printf '%s\n' "$hits" | awk '$9==413' | wc -l)
    [ "$big" -gt 0 ] && problem "$big webhook call(s) were refused as too large (413): Meta then sends them again for days, and the messages in them are lost."
    err=$(printf '%s\n' "$hits" | awk '$9 ~ /^5/ && $9 != 503' | wc -l)
    lasterr=$(printf '%s\n' "$dated" | awk '$4 ~ /^5/ && $4 != "503"' | tail -1 | cut -c1-23)
    ok_after=$(printf '%s\n' "$dated" | awk -v t="$lasterr" 'substr($0, 1, 23) > t && $4 == "200"' | wc -l)
    if [ "$err" -gt 0 ]; then
      # A deploy restarts the API, and Meta retries what it missed: a few 5xx are routine.
      if [ "$err" -ge 10 ] || [ "$ok_after" = "0" ]; then problem "$err webhook call(s) failed with a 5xx error (the API was restarting or failing), the latest at $lasterr$( [ "$ok_after" = "0" ] && printf ', and none was accepted after it'): Meta retries those, but long runs of them lose messages."
      else note "$err webhook call(s) got a 5xx (the API restarting, e.g. a deploy), the latest at $lasterr; Meta retried them and $ok_after call(s) were accepted after it."; fi
    fi
    [ "$ok200" = "0" ] && problem "None of Meta's webhook calls was accepted (no HTTP 200): nothing creators send on WhatsApp has reached the booking flow."
  fi
  if NGT=$(nginx -T 2>/dev/null) && [ -n "$NGT" ]; then
    limit=$(printf '%s\n' "$NGT" | grep -E '^[[:space:]]*client_max_body_size' | awk '{print $2}' | tr -d ';' | sort -u | tr '\n' ' ')
    [ -n "$limit" ] || limit="none set, so the default of 1m applies"
    note "nginx body size limits (all sites): $limit (Meta sends at most 3 MB in one call)"
  else
    note "nginx body size limit: could not read nginx's configuration (nginx -T failed); section 8's 413 count shows whether it matters"
  fi
else
  note "(no nginx access logs found)"
fi

# ── 9–10. Our webhook and Meta (Node: same .env parser as the API) ──────────────────────────
APP_DIR="$APP_DIR" ENV_FILE="$ENV_FILE" PROBLEMS_FILE="$PROBLEMS" WA_CHECK_META_200="${ok200:-0}" node - <<'NODE'
const fs = require("fs"), path = require("path"), crypto = require("crypto");
const PROBLEMS = process.env.PROBLEMS_FILE;
const head = (s) => console.log(`\n==> ${s}`);
const ok = (s) => console.log(`    ok  ${s}`);
const note = (s) => console.log(`        ${s}`);
const problem = (s) => { console.log(`    !!  ${s}`); fs.appendFileSync(PROBLEMS, `${s}\n`); };

let env = {};
const raw = fs.readFileSync(process.env.ENV_FILE);
try { env = require(path.join(process.env.APP_DIR, "node_modules/dotenv")).parse(raw); }
catch {
  for (const line of raw.toString().split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([\w.-]+)\s*=\s*(.*)$/); if (!m) continue;
    env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, "$2");
  }
}
const T = (env.WHATSAPP_ACCESS_TOKEN || "").trim(), S = (env.WHATSAPP_APP_SECRET || "").trim();
const PN = (env.WHATSAPP_PHONE_NUMBER_ID || "").trim(), VT = (env.WHATSAPP_VERIFY_TOKEN || "").trim();
const V = env.WHATSAPP_GRAPH_VERSION || "v21.0", LANG = env.WHATSAPP_OFFER_TEMPLATE_LANG || env.WHATSAPP_TEMPLATE_LANG || "en";
const TV = env.WHATSAPP_OFFER_TEMPLATE_VIDEO || "creator_booking_video", TI = env.WHATSAPP_OFFER_TEMPLATE_IMAGE || "creator_booking_image";
const BASE = process.env.WA_CHECK_GRAPH_BASE || "https://graph.facebook.com"; // test hook
const LOCAL = process.env.WA_CHECK_LOCAL_API || `http://127.0.0.1:${env.PORT || 4000}`;  // test hook
const scrub = (s) => { let t = String(s ?? ""); for (const x of [T, S, VT]) if (x) t = t.split(x).join("<hidden>"); return t.slice(0, 300); };
const last4 = (s) => (s ? `…${String(s).replace(/\D/g, "").slice(-4)}` : "?");
const OUR_HOOK = "https://api.digitalsukoon.com/v1/webhooks/whatsapp";
const bare = (u) => { try { const x = new URL(u); return `${x.origin}${x.pathname.toLowerCase()}`.replace(/\/$/, ""); } catch { return u ? "(not a URL)" : ""; } };
// Another party's webhook URL can carry its own secret in the path: print only its host. Our own
// host is printed with its path (ours carries no secret), so a wrong path there can be seen.
const OUR_HOST = new URL(OUR_HOOK).host;
const shown = (u) => { const b = bare(u); if (!b || b === OUR_HOOK || b === "(not a URL)") return b; try { const x = new URL(u); return x.host === OUR_HOST ? `${x.origin}${x.pathname}` : `${x.host} (another address)`; } catch { return "(not a URL)"; } };
// The same rule as buttonContradicts in creator-whatsapp.service.ts: a label contradicts its
// action only when it has the other action's words and none of its own.
const APPROVE_WORDS = /\b(approve|approved|accept|accepted|yes|ok|okay|sure)\b/i;
const DECLINE_WORDS = /\b(decline|declined|disapprove|reject|rejected|no|not|cannot|can['’]?t|don['’]?t|won['’]?t|unable|pass)\b/i;
const contradicts = (action, label) => { const y = APPROVE_WORDS.test(label || ""), n = DECLINE_WORDS.test(label || ""); return action === "accept" ? n && !y : y && !n; };

// The API signs every Graph call with appsecret_proof (creator-whatsapp.service.ts graph()), so
// the check does too; if Meta says the proof is wrong, the rest runs without it to learn more.
let PROOF = true;
async function g(p, params = {}, opts = {}) {
  const u = new URL(`${BASE}/${V}/${p}`);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  const headers = {};
  if (opts.appToken) u.searchParams.set("access_token", opts.appToken);
  else {
    headers.Authorization = `Bearer ${T}`;
    if (PROOF && opts.proof !== false && S) u.searchParams.set("appsecret_proof", crypto.createHmac("sha256", S).update(T).digest("hex"));
  }
  try {
    const r = await fetch(u, { headers, signal: AbortSignal.timeout(20000) });
    const body = await r.json().catch(() => ({}));
    const e = body && body.error;
    return { ok: r.ok && !e, status: r.status, body, err: e ? scrub(`(#${e.code ?? "?"}${e.error_subcode ? "/" + e.error_subcode : ""}) ${e.message ?? ""}`) : r.ok ? null : `HTTP ${r.status}` };
  } catch (e) {
    return { ok: false, status: 0, body: {}, err: scrub(`could not reach Meta: ${e.message}`) };
  }
}

(async () => {
  head("9. Our API's webhook (asked on 127.0.0.1; nothing is handled)");
  let localOk = null; // true: our API accepted the signed delivery on 127.0.0.1; false: it did not answer or refused
  try {
    const ch = `check-${crypto.randomBytes(6).toString("hex")}`;
    const r = await fetch(`${LOCAL}/v1/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=${encodeURIComponent(VT)}&hub.challenge=${ch}`, { signal: AbortSignal.timeout(10000) });
    const t = await r.text();
    if (r.status === 200 && t === ch) ok("answers Meta's verification with the verify token from .env");
    else problem(`our API did not answer the verification with the .env verify token (HTTP ${r.status}). If .env changed, run: pm2 restart api`);
    const body = JSON.stringify({ object: "whatsapp_business_account", entry: [] });
    const sig = `sha256=${crypto.createHmac("sha256", S).update(body).digest("hex")}`;
    const p = await fetch(`${LOCAL}/v1/webhooks/whatsapp`, { method: "POST", headers: { "content-type": "application/json", "x-hub-signature-256": sig }, body, signal: AbortSignal.timeout(10000) });
    const pj = await p.json().catch(() => ({}));
    localOk = p.status === 200 && pj?.data?.handled === 0;
    if (localOk) ok("accepts a delivery signed with WHATSAPP_APP_SECRET");
    else if (p.status === 503) problem("the running API has WhatsApp switched OFF (it answers 503). Check section 1, then: pm2 restart api");
    else if (p.status === 400) problem("the running API refused a delivery signed with the .env secret: it holds a different WHATSAPP_APP_SECRET. Run: pm2 restart api");
    else problem(`unexpected answer to a signed test delivery: HTTP ${p.status}`);
  } catch (e) {
    localOk = false;
    problem(`could not reach our API on ${LOCAL}: ${scrub(e.message)}`);
  }
  try {
    // The same empty, signed delivery through Cloudflare and nginx. Marked, so section 8 of later
    // runs leaves it out of Meta's calls; it handles nothing.
    const pub = `${process.env.WA_CHECK_PUBLIC_URL || "https://api.digitalsukoon.com/v1/webhooks/whatsapp"}?source=whatsapp-check`; // test hook
    const body = JSON.stringify({ object: "whatsapp_business_account", entry: [] });
    const sig = `sha256=${crypto.createHmac("sha256", S).update(body).digest("hex")}`;
    const r = await fetch(pub, { method: "POST", headers: { "content-type": "application/json", "user-agent": "dashmani-whatsapp-check", "x-hub-signature-256": sig }, body, signal: AbortSignal.timeout(15000) });
    const text = await r.text().catch(() => "");
    let j = null; try { j = JSON.parse(text); } catch {}
    const code = j?.error?.code;
    if (r.status === 200 && j?.data?.handled === 0) ok("the public address passes signed webhook calls through Cloudflare and nginx to our API");
    else if (code === "WHATSAPP_OFF") problem("the public address reaches our API, but WhatsApp is switched OFF in it (503). Check section 1, then: pm2 restart api");
    else if (code === "MISSING_SIGNATURE") problem("the public address reaches our API, but our signed delivery arrived WITHOUT its signature header: something on the way (Cloudflare, nginx or a proxy) drops the X-Hub-Signature-256 header, so every real call from Meta is refused too.");
    else if (code === "BAD_SIGNATURE" && localOk) problem("the public address reaches an API that refused our signed delivery, while the API on 127.0.0.1 accepted the same one: the body or the signature header changes on the way, or nginx sends the address to another API. A restart will not fix it; check nginx's proxy_pass for api.digitalsukoon.com.");
    else if (code === "BAD_SIGNATURE") problem("the public address reaches an API that refused a delivery signed with the .env secret: the running API holds another WHATSAPP_APP_SECRET. Run: pm2 restart api");
    else if (localOk === false && (r.status === 502 || r.status === 504 || r.status === 503)) problem(`the public webhook address answered HTTP ${r.status}: our API is not answering behind nginx (see the line above). Meta's calls fail the same way while this lasts.`);
    else {
      const glimpse = text.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
      problem(`this check's own call to the public webhook address did not reach our API (HTTP ${r.status}${j ? "" : ", not our JSON"}${glimpse ? `: "${scrub(glimpse)}"` : ""}). Cloudflare may refuse a call from this server that it lets through from Meta: compare with section 8, where HTTP 200 lines are Meta's own calls that got through.`);
    }
  } catch (e) {
    problem(`could not call the public webhook address: ${scrub(e.message)}`);
  }

  head("10. Meta: the token, the number, the templates and the webhook (GET only)");
  if (!T || !PN) return problem("skipped: the token or the phone number id is missing");

  let me = await g("me", { fields: "id,name" });
  if (!me.ok && /appsecret_proof/i.test(me.err || "")) {
    const meta200 = Number(process.env.WA_CHECK_META_200 || 0);
    if (meta200 > 0) problem(`Meta refuses our calls: ${me.err}. The access token and WHATSAPP_APP_SECRET belong to different Meta apps, so every request fails to send. Meta's webhook calls are accepted (section 8), so the secret matches the app that sends the webhook: the TOKEN is the odd one out. Make a new system-user token for THAT app (Business Settings → System users → Generate token, choosing that app), put it in WHATSAPP_ACCESS_TOKEN, then pm2 restart api. Do not change WHATSAPP_APP_SECRET: that would make every webhook call fail.`);
    else problem(`Meta refuses our calls: ${me.err}. The access token and WHATSAPP_APP_SECRET belong to different Meta apps, so every request fails to send. Use the token and the secret of the SAME app: either put the secret of the token's app (App settings → Basic) in WHATSAPP_APP_SECRET, or make a new token for the app whose secret is there. The app that sends the webhook (section 10, "app webhook") is the one to keep. Then pm2 restart api.`);
    PROOF = false;
    me = await g("me", { fields: "id,name" });
    // With "Require app secret" on (the API relies on it), Meta refuses every call without the
    // proof too: nothing else can be checked, and the token is not to blame.
    if (!me.ok && /require.*appsecret_proof|appsecret_proof.*require/i.test(me.err || "")) {
      return note("the app requires appsecret_proof, so nothing else can be checked until the token and WHATSAPP_APP_SECRET belong to the same app. Run this check again after fixing it.");
    }
  }
  if (!me.ok && me.status === 0) return problem(`the server could not reach Meta (graph.facebook.com): ${me.err}. Requests cannot be sent while this lasts; check the server's internet access and DNS.`);
  if (!me.ok) return problem(`Meta refused the access token: ${me.err}. Make a new system-user token (WhatsApp permissions, never expires), put it in WHATSAPP_ACCESS_TOKEN, then pm2 restart api.`);
  ok(`Meta accepts the access token (user "${me.body.name ?? "?"}")`);
  const app = await g("app", { fields: "id,name" });
  const appId = app.ok && app.body.id ? String(app.body.id) : null;
  if (appId) ok(`the token belongs to the Meta app "${app.body.name}" (${appId})`);
  else note(`could not tell which Meta app the token belongs to (${app.err}); the app checks below are skipped`);

  const dbg = appId ? await g("debug_token", { input_token: T }, { appToken: `${appId}|${S}` }) : { ok: false, err: "no app id" };
  let wabaIds = [];
  if (dbg.ok && dbg.body.data) {
    const d = dbg.body.data;
    const scopes = d.scopes || [];
    note(`token: ${d.type || "?"}, ${d.is_valid ? "valid" : "NOT valid"}, ${d.expires_at ? `expires ${new Date(d.expires_at * 1000).toISOString().slice(0, 10)}` : "never expires"}`);
    if (!d.is_valid) problem("Meta says the access token is not valid any more. Make a new one and restart the API.");
    for (const s of ["whatsapp_business_messaging", "whatsapp_business_management"]) if (!scopes.includes(s)) problem(`the token lacks the ${s} permission.`);
    for (const gs of d.granular_scopes || []) if (/^whatsapp_business_/.test(gs.scope)) wabaIds.push(...(gs.target_ids || []));
  } else if (appId) {
    problem(`could not inspect the token with the app id and WHATSAPP_APP_SECRET (${dbg.err}). If Meta says the secret is wrong, WHATSAPP_APP_SECRET is not the secret of the app "${app.body.name}".`);
  }

  let pn = await g(PN, { fields: "id,display_phone_number,verified_name,name_status,quality_rating,messaging_limit_tier,status,code_verification_status,platform_type,is_on_biz_app,throughput,account_mode,health_status" });
  // Fields come and go between Graph versions; a field Meta no longer knows fails the whole call.
  if (!pn.ok) pn = await g(PN, { fields: "id,display_phone_number,verified_name,name_status,quality_rating,status,platform_type,is_on_biz_app" });
  if (!pn.ok) pn = await g(PN, { fields: "id,display_phone_number,verified_name,name_status,quality_rating,status,platform_type" });
  if (!pn.ok) pn = await g(PN, { fields: "id,display_phone_number,verified_name" });
  if (!pn.ok) problem(`Meta would not describe WHATSAPP_PHONE_NUMBER_ID: ${pn.err}. Is it the phone number ID from WhatsApp → API Setup, and does the token's system user have this WhatsApp account?`);
  else {
    const b = pn.body;
    note(`number ${last4(b.display_phone_number)} "${b.verified_name ?? "?"}": status ${b.status ?? "?"}, name ${b.name_status ?? "?"}, quality ${b.quality_rating ?? "?"}, limit ${b.messaging_limit_tier ?? "?"}, ${b.platform_type ?? "?"}${b.account_mode ? `, ${b.account_mode}` : ""}${b.throughput?.level ? `, throughput ${b.throughput.level}` : ""}${b.is_on_biz_app === true ? ", also on the WhatsApp Business app" : b.is_on_biz_app === false ? ", not on the WhatsApp Business app" : ""}`);
    const shown = String(env.WHATSAPP_DISPLAY_NUMBER || "").replace(/\D/g, ""), real = String(b.display_phone_number || "").replace(/\D/g, "");
    if (shown && real && shown !== real) problem(`WHATSAPP_DISPLAY_NUMBER (ends ${shown.slice(-4)}) is not the number we send from (ends ${real.slice(-4)}): creators who tap Connect WhatsApp or Continue with WhatsApp send their code to the wrong WhatsApp, so nobody can connect. Set it to the sending number's digits and pm2 restart api.`);
    const offApi = (b.status && b.status !== "CONNECTED") || (b.platform_type && b.platform_type !== "CLOUD_API");
    if (offApi && b.is_on_biz_app === true) {
      problem(`the number is not connected to the Cloud API (status ${b.status ?? "?"}, ${b.platform_type ?? "?"}), so nothing can be sent. It is shared with the WhatsApp Business app on a phone (Meta calls this "coexistence"), and the API side of that link was cut. That happens when the Business app is reinstalled, moved to a new phone or verified again, or when someone taps Disconnect under Settings → Account → Business Platform in the app. Reconnect it the way it was first connected (the "Connect to Business Platform" flow from the Business app). Do NOT use the plain register command with the PIN: it takes the number off the phone.`);
    } else if (offApi && b.is_on_biz_app === false) {
      problem(`the number is not connected to the Cloud API (status ${b.status ?? "?"}, ${b.platform_type ?? "?"}), so nothing can be sent. It must be registered for the Cloud API: one POST to /<phone number id>/register with the number's 6-digit two-step PIN (ask Claude for the command). If the number is in use in the WhatsApp app on a phone, registering takes it off that phone.`);
    } else if (offApi) {
      if (b.platform_type && b.platform_type !== "CLOUD_API") problem(`the number is on ${b.platform_type}, not the Cloud API: it must be connected to the Cloud API before anything can be sent.`);
      if (b.status && b.status !== "CONNECTED") problem(`the number's status is ${b.status} (it must be CONNECTED to send).`);
      note("(Meta did not say whether the number is also on the WhatsApp Business app: ask Claude before registering it, which would take it off a phone.)");
    }
    if (b.quality_rating && /RED|YELLOW/i.test(b.quality_rating)) problem(`the number's quality rating is ${b.quality_rating}: Meta limits or pauses its templates when people block or report it.`);
    if (b.name_status && !/APPROVED|AVAILABLE_WITHOUT_REVIEW/i.test(b.name_status)) problem(`the display name status is ${b.name_status}: Meta may hold messages until the name is approved.`);
    if (b.account_mode && b.account_mode !== "LIVE") problem(`the number is in ${b.account_mode} mode, not LIVE.`);
    const h = b.health_status;
    if (h) {
      note(`health: can send ${h.can_send_message ?? "?"}`);
      for (const e of h.entities || []) {
        if (e.can_send_message && e.can_send_message !== "AVAILABLE") {
          const why = (e.errors || []).map((x) => `${x.error_code ?? ""} ${x.error_description ?? ""}${x.possible_solution ? ` (fix: ${x.possible_solution})` : ""}`).join("; ");
          problem(`Meta says the ${e.entity_type} ${e.id ?? ""} ${e.can_send_message === "BLOCKED" ? "CANNOT send" : "can send only with limits"}: ${scrub(why) || "no reason given"}`);
        }
      }
    }
  }

  const extra = (process.env.WHATSAPP_WABA_ID || env.WHATSAPP_WABA_ID || "").trim();
  const candidates = [...new Set([...wabaIds, ...(extra ? [extra] : []), "1827185178422618"])];
  let waba = null;
  for (const id of candidates) {
    const nums = await g(`${id}/phone_numbers`, { fields: "id", limit: "50" });
    if (nums.ok && (nums.body.data || []).some((n) => String(n.id) === PN)) { waba = id; break; }
  }
  if (!waba) return problem(`could not find which WhatsApp Business Account holds the phone number (tried ${candidates.join(", ")}). Set WHATSAPP_WABA_ID=<id> when running this check.`);
  const w = await g(waba, { fields: "id,name,account_review_status,health_status" });
  const wb = w.ok ? w.body : (await g(waba, { fields: "id,name,account_review_status" })).body || {};
  note(`WhatsApp account "${wb.name ?? "?"}" (${waba}), review ${wb.account_review_status ?? "?"}`);
  if (wb.account_review_status && wb.account_review_status !== "APPROVED") problem(`the WhatsApp account's review status is ${wb.account_review_status}.`);

  // Templates
  const all = [];
  let after = null, listed = true;
  for (let page = 0; page < 10; page++) {
    let t = await g(`${waba}/message_templates`, { fields: "name,status,language,category,components,rejected_reason,quality_score", limit: "100", ...(after ? { after } : {}) });
    if (!t.ok) t = await g(`${waba}/message_templates`, { fields: "name,status,language,category,components", limit: "100", ...(after ? { after } : {}) });
    if (!t.ok) { listed = false; problem(`could not list the message templates (${t.err}), so they could not be checked. Run the check again.`); break; }
    all.push(...(t.body.data || []));
    after = t.body.paging?.cursors?.after;
    if (!t.body.paging?.next || !after) break;
  }
  const want = [
    { name: TV, header: "VIDEO", vars: 7, buttons: 2 },
    { name: TI, header: "IMAGE", vars: 7, buttons: 2 },
    { name: "posting_work_alert", header: null, vars: 3, buttons: 0, optional: true },
  ];
  for (const x of listed ? want : []) {
    const found = all.filter((t) => t.name === x.name);
    if (x.optional) { if (found.length) note(`template ${x.name} (employee alerts): ${found.map((t) => `${t.language} ${t.status} ${t.category}`).join(", ")}`); continue; }
    if (found.length === 0) { if (!x.optional) problem(`template "${x.name}" does not exist in this WhatsApp account: every ${x.header === "VIDEO" ? "video" : "image"} request fails. Create it (docs/creator-whatsapp-setup.md, step 3).`); continue; }
    note(`template ${x.name}: ${found.map((t) => `${t.language} ${t.status} ${t.category}${t.quality_score?.score ? ` quality ${t.quality_score.score}` : ""}`).join(", ")}`);
    const t = found.find((f) => f.language === LANG);
    if (!t) { problem(`template "${x.name}" exists only in ${found.map((f) => f.language).join(", ")}, but the server asks for "${LANG}" (WhatsApp then answers error 132001 and nothing is sent). Either add the "${LANG}" language to the template in WhatsApp Manager, or put WHATSAPP_OFFER_TEMPLATE_LANG=${found[0].language} in apps/api/.env and pm2 restart api (that setting needs the 28 Dec 2026 fix; before it, the only setting is WHATSAPP_TEMPLATE_LANG, which the employee alerts share).`); continue; }
    if (t.status !== "APPROVED") problem(`template "${x.name}" (${LANG}) is ${t.status}${t.rejected_reason && t.rejected_reason !== "NONE" ? ` (${t.rejected_reason})` : ""}: it cannot be sent until it is APPROVED.`);
    if (x.name !== "posting_work_alert" && t.category && t.category !== "UTILITY") problem(`template "${x.name}" is now category ${t.category} (it was made as Utility). Meta limits how many Marketing messages a person gets, so some requests are not delivered.`);
    const comps = t.components || [];
    const hd = comps.find((c) => c.type === "HEADER");
    if (x.header && (!hd || hd.format !== x.header)) problem(`template "${x.name}" has a ${hd ? hd.format : "missing"} header, but the server sends a ${x.header} header (error 132012).`);
    const bodyText = comps.find((c) => c.type === "BODY")?.text || "";
    const n = new Set(bodyText.match(/\{\{\d+\}\}/g) || []).size;
    if (n !== x.vars) problem(`template "${x.name}" body has ${n} variables, but the server sends ${x.vars} (error 132000).`);
    if (x.buttons) {
      const btns = (comps.find((c) => c.type === "BUTTONS")?.buttons) || [];
      const qr = btns.filter((b) => b.type === "QUICK_REPLY");
      if (qr.length !== x.buttons || btns.length !== x.buttons) problem(`template "${x.name}" has buttons [${btns.map((b) => `${b.type} "${b.text}"`).join(", ") || "none"}], but the server needs exactly two QUICK_REPLY buttons (Approve, Decline).`);
      else if (contradicts("accept", btns[0].text) || contradicts("decline", btns[1].text)) problem(`template "${x.name}" has its buttons the wrong way round ("${btns[0].text}", "${btns[1].text}"): the first button always carries Approve, so a tap on "${btns[0].text}" would approve the post. Make Approve the first button.`);
    }
  }

  // Webhook: the WhatsApp account must have our app subscribed, and the app must point at us.
  const sub = await g(`${waba}/subscribed_apps`);
  if (!sub.ok) problem(`could not read which apps get this WhatsApp account's webhooks: ${sub.err}`);
  else {
    const apps = (sub.body.data || []).map((a) => a.whatsapp_business_api_data || a);
    note(`apps that receive this WhatsApp account's webhooks: ${apps.map((a) => `"${a.name}" (${a.id})`).join(", ") || "none"}`);
    for (const row of sub.body.data || []) if (row.override_callback_uri) {
      note(`  this WhatsApp account sends its messages to an override: ${shown(row.override_callback_uri)}`);
      if (bare(row.override_callback_uri) !== OUR_HOOK) problem(`this WhatsApp account has an override callback (${shown(row.override_callback_uri)}), so creators' taps and texts go there, not to us. Re-subscribing the app without a body removes it (ask Claude for the command).`);
    }
    if (apps.length === 0) problem(`NO app is subscribed to this WhatsApp account's webhooks, so Meta sends us no messages: Approve/Decline taps, LINK codes and 'Continue with WhatsApp' all do nothing. The fix is one call: POST /${waba}/subscribed_apps with the system-user token from WHATSAPP_ACCESS_TOKEN (and its appsecret_proof); it subscribes the token's app${appId ? ` (${appId})` : ""}. Ask Claude for the exact command. If the number is not connected (above), reconnect it first.`);
    else if (appId && !apps.some((a) => String(a.id) === appId)) problem(`the token's app (${appId}) is not among the apps subscribed to this WhatsApp account's webhooks, so taps go to another app.`);
  }
  const wc = await g(PN, { fields: "webhook_configuration" });
  if (wc.ok && wc.body.webhook_configuration) {
    const c = wc.body.webhook_configuration;
    const effRaw = c.phone_number || c.whatsapp_business_account || c.application || "";
    const eff = bare(effRaw);
    note(`where Meta sends this number's messages: ${shown(effRaw) || "nowhere"}${c.phone_number ? " (set on the number)" : c.whatsapp_business_account ? " (set on the WhatsApp account)" : " (the app's webhook)"}`);
    if (eff !== OUR_HOOK) problem(`Meta sends this number's messages (taps, LINK codes, reasons) to ${shown(effRaw) || "no URL"}, not to ${OUR_HOOK}.`);
  } else if (!wc.ok) note(`(could not read the number's webhook_configuration: ${wc.err})`);
  if (!appId) return;
  const subs = await g(`${appId}/subscriptions`, {}, { appToken: `${appId}|${S}` });
  if (!subs.ok) problem(`could not read the app's webhook settings: ${subs.err}`);
  else {
    const wa = (subs.body.data || []).find((s) => s.object === "whatsapp_business_account");
    if (!wa) problem(`the Meta app "${app.body.name}" has no WhatsApp webhook. Set it in the app: WhatsApp → Configuration → Webhook (docs/creator-whatsapp-setup.md, step 5).`);
    else {
      const where = bare(wa.callback_url) || "?";
      const fields = (wa.fields || []).map((f) => f.name || f);
      note(`app webhook: ${shown(wa.callback_url) || "?"}, ${wa.active ? "active" : "NOT active"}, fields: ${fields.join(", ") || "none"}`);
      if (where !== OUR_HOOK) problem(`the app's WhatsApp webhook points to ${shown(wa.callback_url) || "?"}, not https://api.digitalsukoon.com/v1/webhooks/whatsapp.`);
      if (!wa.active) problem("the app's WhatsApp webhook is not active.");
      if (!fields.includes("messages")) problem("the app's WhatsApp webhook is not subscribed to the 'messages' field: taps and texts never reach us.");
    }
  }
})().catch((e) => problem(`check crashed: ${scrub(e && e.message)}`));
NODE

# ── Summary ─────────────────────────────────────────────────────────────────────────────────
head1 "Problems found"
if [ -s "$PROBLEMS" ]; then
  awk '{ if ($0 ~ /^ /) print "        " substr($0, match($0, /[^ ]/)); else print "    • " $0 }' "$PROBLEMS"
else
  say "    None by the automatic checks. Paste this whole output to Claude anyway."
fi
