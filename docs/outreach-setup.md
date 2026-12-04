# Outreach — setting it up on the server

How Outreach works is in
[`docs/superpowers/specs/2026-12-02-sales-outreach-design.md`](superpowers/specs/2026-12-02-sales-outreach-design.md).
This page is the server side: what to run, what to add, and how to check it.

Every setting below is **runtime only**: edit `apps/api/.env` on the box, then `pm2 restart api`.
No rebuild. Before editing that file, back it up, and only ever **append** to it
(`>>`), never overwrite it (`>`): it holds every secret the API uses.

## 1. Before the PR is merged: the database tables

Run on the production box as root, **before** merging. It creates nine new tables and touches
nothing that exists.

```bash
cd /opt/dashmani-platform && git fetch origin claude/sharp-hamilton-yb5lkc:refs/remotes/origin/claude/sharp-hamilton-yb5lkc
git show origin/claude/sharp-hamilton-yb5lkc:scripts/apply-sales-outreach-ddl.sh > /root/apply-sales-outreach-ddl.sh
bash /root/apply-sales-outreach-ddl.sh
```

It must end with **ALL DONE**. It is safe to run again (the second run changes nothing). If
commits land on the PR afterwards, run it once more before merging.

Until the PR is merged and deployed, do not run `prisma db push` on the server: main's schema
would drop the new (empty) tables without asking.

## 2. What works as soon as it is deployed

Nothing needs adding for these:

- Leads, parties, contacts, the do-not-contact list, the watchlist and the settings.
- Templates, approvals, and Instagram messages (a person sends them).
- Reading Instagram profiles and posts. This uses the Meta account already connected on
  **Account Growth** in the staff portal. It makes at most 120 Meta calls an hour, only when
  someone adds a lead or a party or watches an account.
- Website contact scans of a party's own site.

After the deploy, `pm2 logs api --lines 200 | grep outreach` should show:

```
[outreach] background reader scheduled (first tick in 360s)
[outreach] email sender scheduled (no outreach mailbox configured: nothing is sent)
```

Open **Sales → Outreach**, add a lead by pasting a campaign link, and choose **Write a message**:
the first variation should be the PRD's message for that brand.

## 3. Turning on email

Emails are **off** until a mailbox used only for outreach is configured. The code never falls
back to `hr@digitalsukoon.com`, which sends every password reset on the platform.

1. Create the mailbox, for example `outreach@digitalsukoon.com`, in Google Workspace.
2. Turn on 2-Step Verification for it and create an **App password** (16 characters).
3. Check that the domain is set up for sending: in the Google Admin console, Apps → Google
   Workspace → Gmail → Authenticate email, DKIM should say "Authenticating email". Without DKIM
   and SPF, cold emails land in spam.
4. On the box:

   ```bash
   cp /opt/dashmani-platform/apps/api/.env /root/api-env-backup-$(date +%Y%m%d-%H%M%S)
   cat >> /opt/dashmani-platform/apps/api/.env <<'ENV'

   OUTREACH_SMTP_USER=outreach@digitalsukoon.com
   OUTREACH_SMTP_PASS=<the 16-character app password, no spaces>
   ENV
   pm2 restart api
   ```

   Type the password on the box. Never paste it into a chat.
5. The log should now say `[outreach] email sender scheduled (from outreach@digitalsukoon.com)`.
6. In **Outreach → Settings → Sending**, set the hours, the days and the daily number. Start low:
   the default is 30 a day and the server never sends more than 100 a day
   (`OUTREACH_EMAIL_HARD_DAILY_CAP`), whatever the settings say.

How sending behaves: one email at a time, inside the sending hours (India time), at least two
minutes apart. If the database can't record an email the server has just sent, nothing else is
sent until it can (the Outreach page says "An earlier email is still being recorded"); the two
minutes and the daily number count from when it went out. These records wait for a database
connection as long as any other write does, so a busy database delays them rather than
failing them. If the connection drops while an
email is being sent, it is marked failed with "may have gone out — check the Sent folder" and is
never re-sent by itself. It also counts as sent: a second email to the same address is flagged,
and it uses up its place in the daily number. Check the mailbox's Sent folder before pressing
**Send again**.

If the mail server refuses one email (for example Gmail's "552 5.7.0 … content presents a
potential security issue"), that email is marked failed with the server's reason and the others
carry on. If it refuses three different emails in a row for policy reasons, the mailbox itself is
probably being blocked: sending pauses for an hour at a time, approved emails wait (none is marked
failed for it), and the Outreach page says so until an email goes out again. Look at the outreach
mailbox in Gmail before sending more. If the block lasts a whole day, refused emails stop waiting
and are marked failed, so they show under **Failed** (use **Send again** once the mailbox works).
One email refused again and again, with nothing else refused in between, just uses its tries and
is marked failed. A restart (every deploy) remembers the block: it is kept in `system_settings`
under `outreach.emailBlock`. To end a block by hand once the mailbox is fixed, delete that row
and restart the API (`pm2 restart api`); an email going out ends it by itself.

If an approved email shows "The checks before sending keep failing with a server error", the
server could not re-check it three times in a row (a database problem, not the email's text). It
stays approved and is tried again every hour. Look at the API log for lines starting
`[outreach] re-check before sending failed`; once the cause is fixed it goes out by itself, and
the note goes away. Taking the approval back, or cancelling the email, removes the note too.

Without the mailbox, approved emails are sent by hand: **Copy message** and **Open in my mail
app** include the line on how to stop and the postal address, exactly as the mailbox would add
them.

To stop sending at once: `OUTREACH_EMAIL_ENABLED=0` and `pm2 restart api`. Approved emails wait.

## 4. AI variations

**Add AI variations** uses `ANTHROPIC_API_KEY` (already in `apps/api/.env`) and the model in
`OUTREACH_AI_MODEL` (default `claude-opus-5-5`). If the key has no credit, the button says the
AI variations failed and the templates still work. `OUTREACH_AI_ENABLED=0` hides it.

The model only gets verified facts. Whatever it writes must pass every check and add no handle,
link or number that is not in those facts, or it is thrown away. It cannot be checked
mechanically for an invented **name**, so the approver reads every message before it goes.

## 5. Meta's branded content search (off until tried)

Meta's `branded_content_search` can confirm a paid partnership, but Meta does not say what
access it needs. To try it once:

1. Add `OUTREACH_BRANDED_CONTENT_ENABLED=1` to `apps/api/.env` (append, as above) and
   `pm2 restart api`.
2. On **Outreach → Watchlist**, watch a **celebrity or creator** account you know has made a
   paid partnership post in the last two weeks, and press **Scan now**.
3. When the scan has run, look at that account's row:
   - a new lead marked **Confirmed paid partnership** means it works — leave it on;
   - a note starting **Branded content search:** gives Meta's reason it was refused — remove the
     line from `apps/api/.env` and restart.

## 6. Switches

| Setting | Default | What it does |
|---------|---------|--------------|
| `OUTREACH_DISCOVERY_ENABLED=0` | on | Stops all background reading (profiles, posts, watchlist, websites) |
| `OUTREACH_SITE_SCAN_ENABLED=0` | on | Stops website scans only |
| `OUTREACH_MAX_CALLS_PER_HOUR` | 120 | Meta calls an hour for Outreach (the Meta budget is shared with Account Growth and Top Links) |
| `OUTREACH_BRANDED_CONTENT_ENABLED=1` | off | Also asks Meta's branded content search |
| `OUTREACH_SMTP_USER`, `OUTREACH_SMTP_PASS` | empty | The outreach mailbox. Empty = no email is sent |
| `OUTREACH_SMTP_HOST`, `_PORT`, `_SECURE` | Gmail, 587, false | The mail server |
| `OUTREACH_FROM_EMAIL` | the mailbox | An alias the mailbox sends as |
| `OUTREACH_EMAIL_ENABLED=0` | on (when configured) | Stops sending; approved emails wait |
| `OUTREACH_EMAIL_HARD_DAILY_CAP` | 100 | A daily ceiling the Settings page can't raise |
| `OUTREACH_AI_ENABLED=0` | on (with a key) | Hides AI variations |
| `OUTREACH_AI_MODEL` | `claude-opus-5-5` | The model for AI variations |

Every number is range-checked; a typo falls back to the default.
