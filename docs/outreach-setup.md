# Outreach — setting it up on the server

How Outreach works is in
[`docs/superpowers/specs/2026-12-02-sales-outreach-design.md`](superpowers/specs/2026-12-02-sales-outreach-design.md).
This page is the server side: what to run, what to add, and how to check it.

Every setting below is **runtime only**: edit `apps/api/.env` on the box, then `pm2 restart api`.
No rebuild. Before editing that file, back it up, and only ever **append** to it
(`>>`), never overwrite it (`>`): it holds every secret the API uses. Append with
`printf '\n…\n' >>`, so a last line without a newline can't swallow the new one.

**Paste one line at a time** on the production box, and wait for the prompt before pasting the
next. Its shell prompt asks the terminal for its size, and a multi-line paste gets swallowed by
that: the sign is `stty: invalid integer argument: …` and nothing else happening. Every command
on this page is a single line for that reason.

## 1. The database tables (applied 2026-12-03)

`scripts/apply-sales-outreach-ddl.sh` created the nine `outreach_*` tables on production before
Outreach was merged. It touches nothing that exists. If a database ever lacks them (for example
after restoring an older backup), run it again from main:

```bash
cd /opt/dashmani-platform && BRANCH=main bash scripts/apply-sales-outreach-ddl.sh
```

It must end with **ALL DONE** (ignore its sentence about merging the PR). Running it again
changes nothing.

main's `schema.prisma` has these tables, so a `prisma db push` from main keeps them. A push from a
branch made before the Outreach merge would try to drop them: always diff before `db:push`.

## 2. What works as soon as it is deployed

Nothing needs adding for these:

- Leads, parties, contacts, the do-not-contact list, the watchlist and the settings.
- Templates, approvals, and Instagram messages (a person sends them).
- Reading Instagram profiles and posts. This uses the Meta account already connected on
  **Account Growth** in the staff portal. It makes at most 120 Meta calls an hour, only when
  someone adds a lead or a party or watches an account.
- Website contact scans of a party's own site.

After a deploy, this shows the two start-up lines (`--nostream` makes it exit; without it pm2
keeps streaming):

```bash
pm2 logs api --out --lines 2000 --nostream | grep -E '\[outreach\] (background reader|email sender) scheduled' | tail -n 2
```

```
[outreach] background reader scheduled (first tick in 360s)
[outreach] email sender scheduled (no outreach mailbox configured: nothing is sent)
```

Open **Sales → Outreach**, add a lead by pasting a campaign link, and choose **Write a message**:
the first variation should be the PRD's message for that brand.

## 3. Turning on email

Emails are **off** until a mailbox used only for outreach is configured. The code never falls
back to `hr@digitalsukoon.com`, which sends every password reset on the platform.

A separate mailbox protects hr@'s login, not the domain. Gmail keeps reputation per domain, so
outreach marked as spam would also push password resets and invoices toward spam, and Google's
Workspace rules forbid unsolicited mass email. Keep outreach low and targeted (the daily ceiling
below), honour every opt-out, and stop if the signs in [Day to day](#day-to-day) appear. If
password resets must never be at risk, send outreach from a separate domain instead.

Production: switched on 2026-12-05 with `outreach@digitalsukoon.com` and a ceiling of 30 a day.

### The domain (once, for every email the platform sends)

- **SPF.** The `digitalsukoon.com` TXT record must be `v=spf1 include:_spf.google.com ~all`. Edit
  that record, never add a second `v=spf1` one. Until December 2026 it listed an old A2 Hosting
  server and included itself, so everything sent through Google got an SPF error. Check it:
  `curl -s 'https://dns.google/resolve?name=digitalsukoon.com&type=TXT'` shows exactly one
  `v=spf1` record.
- **DKIM.** Admin console → Apps → Google Workspace → Gmail → Authenticate email →
  `digitalsukoon.com` should say **Authenticating email with DKIM**. If it says "Not
  authenticating", compare the key shown there with the published `google._domainkey` TXT record
  before pressing **Start authentication**. If they differ, put the shown value into the
  Cloudflare record first, wait a few minutes, then press it. It needs an admin with Gmail
  settings rights.
- **DMARC** is published as `p=none`, with reports to `dmarc-reports@digitalsukoon.com`. That
  address must exist (a user, group or alias), or the reports bounce.

### The mailbox (Google Workspace)

1. Admin console → Directory → Users → **Add new user** → `outreach@digitalsukoon.com`. It is a
   paid seat, and it must be its own login, not an alias of hr@. Under "Manage user's password,
   organizational unit, and profile photo", put it in the same organizational unit as hr@.
2. Sign in as it once at mail.google.com, in a private window. A new user can take up to a day
   to get Gmail.
3. myaccount.google.com → **Security & sign-in** → **2-Step Verification**: turn it on. Then
   myaccount.google.com/apppasswords → name it "Dashmani Outreach" → **Create**. Google shows the
   16 letters once: keep the window open until the server step below says "Added".
4. If App passwords isn't available, a super admin opens Security → Authentication → 2-step
   verification for that organizational unit. "Allow users to turn on 2-Step Verification" must be
   ticked, and enforcement must not be security keys only, because that switches app passwords
   off.
5. One named person owns the mailbox and its 2-Step Verification. Give anyone else Gmail
   delegation, not the password: shared sign-ins can lock the account, and that stops the
   server's sending too.

### On the box

From `/opt/dashmani-platform`, one line at a time.

Back up the file:

```bash
cp apps/api/.env /root/api-env-backup-$(date +%Y%m%d-%H%M%S) && ls -l /root/api-env-backup-*
```

Check for Outreach lines already there (it prints names only, never values):

```bash
grep -o 'OUTREACH_[A-Z0-9_]*' apps/api/.env
```

It must not list `OUTREACH_SMTP_USER`, `OUTREACH_SMTP_PASS` or `OUTREACH_EMAIL_ENABLED`. Remove
any it lists first, e.g. `sed -i '/^OUTREACH_EMAIL_ENABLED=/d' apps/api/.env`.

Add the mailbox. Paste the app password only after `App password:` appears. Nothing shows as
you paste, the spaces are dropped, and nothing is written unless it got exactly 16 characters.
Unlike a heredoc, `read -s` keeps the password out of `/root/.bash_history`:

```bash
read -rsp 'App password: ' P; echo; P="${P// /}"; if [ "${#P}" -eq 16 ]; then printf '\nOUTREACH_SMTP_USER=%s\nOUTREACH_SMTP_PASS=%s\n' 'outreach@digitalsukoon.com' "$P" >> apps/api/.env && echo "Added (16 characters)."; else echo "Not added: got ${#P} characters, expected 16."; fi; unset P
```

Type the password on the box. Never paste it into a chat.

A daily ceiling the Settings page can't raise (recommended; production has 30):

```bash
printf '\nOUTREACH_EMAIL_HARD_DAILY_CAP=30\n' >> apps/api/.env
```

Test the login **before** restarting. It connects over IPv4 the way the API does, insists on an
encrypted connection before it sends the password, and sends no email:

```bash
cd /opt/dashmani-platform/apps/api && node -e 'require("dotenv").config({path:".env",quiet:true});const nm=require("nodemailer");require("node:dns").promises.resolve4("smtp.gmail.com").then(([ip])=>nm.createTransport({host:ip,port:587,secure:false,requireTLS:true,forceAuth:true,tls:{servername:"smtp.gmail.com"},auth:{user:process.env.OUTREACH_SMTP_USER,pass:process.env.OUTREACH_SMTP_PASS},connectionTimeout:10000,greetingTimeout:10000,socketTimeout:20000}).verify()).then(()=>console.log("Login OK for "+process.env.OUTREACH_SMTP_USER+" (nothing was sent)")).catch(e=>{console.error("Login FAILED: "+e.message);process.exit(1)})'; cd /opt/dashmani-platform
```

It should print `Login OK for outreach@digitalsukoon.com (nothing was sent)`. If it prints
`Login FAILED`, don't restart:

- `535 5.7.8 Username and Password not accepted`: the app password is wrong or was revoked.
  Changing or resetting outreach@'s Google password revokes it. Make a new one and replace it
  (see [Day to day](#day-to-day)).
- `534 5.7.9 Application-specific password required`: the account's own password was pasted,
  not the app password.
- `534 … log in … web browser`: sign in as outreach@ at mail.google.com, clear any prompt, and
  test again.

Then restart, and after about 30 seconds look for the sender's line:

```bash
pm2 restart api
```

```bash
sleep 30; pm2 logs api --out --lines 2000 --nostream | grep -F '[outreach] email sender' | tail -n 1
```

It should read `[outreach] email sender scheduled (from outreach@digitalsukoon.com)`, timed after
the restart. pm2's "Use --update-env" hint can be ignored: the API reads `apps/api/.env` itself
when it starts. **Outreach → Settings → Email** now says "Approved emails are sent from
outreach@digitalsukoon.com." That only means both lines are set; the login test is what proves
the password works.

### Settings and a test email

In **Outreach → Settings → Email** (admins only), set **Per day** (10 for the first week, then
30), check the hours (India time) and the days, and press **Save changes**. The From name is
**Sender's name**, under "Who the messages are from"; it also signs the messages.

Send a test before any real outreach:

1. **Outreach → Add a lead**: leave **Campaign link (optional)** empty, type `Mailbox test` in
   **Brand's name**, tick "I've checked … is the brand's real name", and press **Add lead**. With
   a link instead, a post that is already a lead opens that real lead.
2. On the Mailbox test brand, **Add contact** with your first name and a personal `@gmail.com`
   address. Not an `@digitalsukoon.com` one: Google says DKIM can't be checked by mailing your own
   domain. A contact you type is saved as verified.
3. **Write a message** to that contact → **Save draft**. Under the lead's messages, tick any
   warnings and press **Approve**.
4. Emails go out only on the chosen days and hours (by default Mon–Fri, 10:00–18:00 India time);
   outside them it waits. For a test you can widen them, then put them back. Inside them it goes
   out within a couple of minutes: the sender checks every minute, starting 5 minutes after a
   restart.
5. In Gmail, open it → ⋮ → **Show original**. It needs `SPF: PASS`, `DKIM: 'PASS' with domain
   digitalsukoon.com` and `DMARC: 'PASS'`, and it must not be in Spam. If SPF isn't PASS, fix the
   SPF record. If DKIM fails or names another domain, DKIM isn't on.
6. Once the message shows Sent, set the lead's status to **Skipped**. A lead with a sent email
   can't be deleted; it stays as the record. Setting it to Skipped before the email goes cancels
   the email.

### How sending behaves

One email at a time, inside the sending hours (India time), at least two minutes apart (**Seconds
apart**). If the database can't record an email the server has just sent, nothing else is sent
until it can (the Outreach page says "An earlier email is still being recorded"); the two minutes
and the daily number count from when it went out. These records wait for a database connection
as long as any other write does, so a busy database delays them rather than failing them. If the
connection drops while an email is being sent, it is marked failed with "It may have gone out —
check the mailbox's Sent folder before sending it again." and is never re-sent by itself. It also
counts as sent: a second email to the same address is flagged, and it uses up its place in the
daily number. Check the outreach mailbox's Sent folder, then press **It went out** or **It didn't —
send again**.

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

### Day to day

- **Replies.** Outreach doesn't read the mailbox, so a person does. Record each reply on its
  message with **Log a reply**. For a "no", or an "unsubscribe" email (mail apps send one to the
  reply address from the List-Unsubscribe header), also tick **They asked not to be contacted
  again**: that puts the address on the do-not-contact list, marks the party do-not-contact and
  cancels anything still waiting for it, as the line under every email promises. If **Replies go
  to** is set in Settings, replies and unsubscribe emails arrive at that address instead.
- **Bounces** that arrive later ("Address not found") aren't read either: open that contact and
  press **Wrong**.
- **Login failures.** If the app password stops working, the **Queue** tab says "The outreach
  mailbox refused the login. Sending resumes by itself; approved emails wait." and the server
  tries again every 15 minutes. Settings keeps saying "Approved emails are sent from …", so watch
  the Queue tab.
- **New app password** (from `/opt/dashmani-platform`; it keeps the old one unless the new one has
  16 characters):

  ```bash
  cd /opt/dashmani-platform && cp apps/api/.env /root/api-env-backup-$(date +%Y%m%d-%H%M%S) && read -rsp 'New app password: ' P; echo; P="${P// /}"; if [ "${#P}" -eq 16 ]; then sed -i '/^OUTREACH_SMTP_PASS=/d' apps/api/.env && printf '\nOUTREACH_SMTP_PASS=%s\n' "$P" >> apps/api/.env && echo "Replaced."; else echo "Not changed: got ${#P} characters, expected 16."; fi; unset P
  ```

  Then the login test, `pm2 restart api`, and remove the old one at
  myaccount.google.com/apppasswords.
- **Stop sending at once:**
  `cd /opt/dashmani-platform && printf '\nOUTREACH_EMAIL_ENABLED=0\n' >> apps/api/.env && pm2 restart api`.
  Approved emails wait. While it is off, the portal says no mailbox is set up and offers **Open in
  my mail app** and **Mark as sent**, so tell the team not to send them by hand. To resume:
  `cd /opt/dashmani-platform && sed -i '/^OUTREACH_EMAIL_ENABLED=/d' apps/api/.env && pm2 restart api`.
- **When to stop and rethink:** a test to a personal Gmail address lands in Spam, the Queue tab
  says the mailbox is being refused for policy reasons, or "no" and unsubscribe replies become
  common. Then stop sending and consider a separate domain.

## 4. AI variations

**Add AI variations** uses `ANTHROPIC_API_KEY` (already in `apps/api/.env`) and the model in
`OUTREACH_AI_MODEL` (default `claude-opus-5-5`). If the key has no credit, a note under the
variations says "The AI writer couldn't be reached." and the templates still work. With
`OUTREACH_AI_ENABLED=0` (or no key) the button is greyed out: "AI variations aren't set up on
this server".

The model only gets verified facts. Whatever it writes must pass every check and add no handle,
link or number that is not in those facts, or it is thrown away. It cannot be checked
mechanically for an invented **name**, so the approver reads every message before it goes.

## 5. Meta's branded content search (off until tried)

Meta's `branded_content_search` can confirm a paid partnership, but Meta does not say what
access it needs. To try it once:

1. Append `OUTREACH_BRANDED_CONTENT_ENABLED=1` to `apps/api/.env`
   (`printf '\nOUTREACH_BRANDED_CONTENT_ENABLED=1\n' >> apps/api/.env`) and `pm2 restart api`.
2. On **Outreach → Watchlist**, watch a **celebrity or creator** account you know has made a
   paid partnership post in the last two weeks, and press **Read now**.
3. When it has been read, look at that account's row:
   - a new lead marked **Confirmed paid partnership** means it works — leave it on;
   - a note starting **Branded content search:** gives Meta's reason it was refused — remove the
     line (`sed -i '/^OUTREACH_BRANDED_CONTENT_ENABLED=/d' apps/api/.env`) and restart.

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
| `OUTREACH_EMAIL_HARD_DAILY_CAP` | 100 | A daily ceiling the Settings page can't raise (production: 30) |
| `OUTREACH_AI_ENABLED=0` | on (with a key) | Turns off AI variations (the button is greyed out) |
| `OUTREACH_AI_MODEL` | `claude-opus-5-5` | The model for AI variations |

Every number is range-checked; a typo falls back to the default.
