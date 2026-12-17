# Outreach — setting it up on the server

How Outreach works is in
[`docs/superpowers/specs/2026-12-02-sales-outreach-design.md`](superpowers/specs/2026-12-02-sales-outreach-design.md).
This page is the server side: what to run, what to add, and how to check it.

## Before you start

- **The box** is the production server. From your own computer, connect with `ssh dashmani-prod`
  (never the old `linode` alias: it is another project's server). You are root, in `/root`.
  Check it is the right server and go to the repository:

  ```bash
  ls /opt/dashmani-platform && cd /opt/dashmani-platform
  ```

- **Paste one line at a time**, and wait for the prompt before pasting the next. The box's shell
  prompt asks the terminal for its size, and a multi-line paste gets swallowed by that: the sign
  is `stty: invalid integer argument: …` and nothing else happening. Every command on this page
  is a single line for that reason.
- **Settings are runtime only**: they live in `apps/api/.env`, and `pm2 restart api` applies them.
  No rebuild. That file holds every secret the API uses: back it up first, add lines with
  `printf '\n…\n' >>` (the leading newline stops a last line without one from swallowing the new
  one), or delete one named line with `sed -i '/^NAME=/d'`. Never write to it with `>`.
- **`pm2 restart api` interrupts every portal for a few seconds**, so avoid the evening
  link-submission rush. An email that was going out at that moment shows under **Failed** as "may
  have gone out" (see [How sending behaves](#how-sending-behaves)).
- **Log times are UTC** (India time minus 5:30).

## 1. The database tables (applied 2026-12-03)

`scripts/apply-sales-outreach-ddl.sh` created the nine `outreach_*` tables on production before
Outreach was merged. It touches nothing that exists. If a database ever lacks them (for example
after restoring an older backup), run it again from main:

```bash
cd /opt/dashmani-platform && BRANCH=main bash scripts/apply-sales-outreach-ddl.sh
```

Look for a line starting **ALL DONE**. The script was written before the merge: ignore its "Fetch
the PR branch" heading and the two lines after ALL DONE (about merging the PR and `prisma db
push`). Running it again changes nothing. If it ends "APPLIED AND VERIFIED … the drift check did
not run", the tables are in place; send the output to a developer. If it prints **FAIL**, stop and
send the whole output to a developer: it says whether anything was changed.

Don't run `prisma db push` on production yourself: it is a developer's job, and they check first
what it would drop.

## 2. What works as soon as it is deployed

Nothing needs adding for these:

- Leads, parties, contacts, the do-not-contact list, the watchlist and the settings.
- Templates, approvals, and Instagram messages (a person sends them).
- Reading Instagram profiles and posts. This uses the Meta account already connected on
  **Account Growth** in the staff portal. It makes at most 120 Meta calls an hour: when a lead or
  a party is added (or **Look up** or a refresh is pressed), plus a read of each watched account
  every 12 hours by default (Settings → "Read each watched account every").
- Website contact scans of a party's own site.

Within a few minutes of a deploy or restart, this shows the start-up lines (`--nostream` makes it
exit; without it pm2 keeps streaming):

```bash
pm2 logs api --out --lines 2000 --nostream | grep -E '\[outreach\] (background reader|email sender) scheduled' | tail -n 2
```

Each line comes after pm2's `<id>|api | <date and time>:` prefix:

```
[outreach] background reader scheduled (first tick in 360s)
[outreach] email sender scheduled (from outreach@digitalsukoon.com)
```

On a server without the outreach mailbox, or with `OUTREACH_EMAIL_ENABLED=0`, the second line ends
`(no outreach mailbox configured: nothing is sent)`. With `OUTREACH_DISCOVERY_ENABLED=0` there is
no first line. The API logs every web request, so later the lines are no longer in the last 2000
and the command prints nothing; that alone is not a fault.

To check the templates, open **sales.digitalsukoon.com → Outreach** (under More) → **Add a lead**:
leave **Campaign link (optional)** empty, type `Setup check` in **Brand's name**, tick "I've checked
… is the brand's real name", pick any past **Campaign date**, and press **Add lead**. Press **Write
a message**: the first variation should say "We saw your Setup check placement on …" (the PRD's
message). Press **Cancel**, then **Delete** the lead (a lead with no approved or sent message can
be deleted).

## 3. Turning on email

**Production has all of this since 2026-12-05**, sending from `outreach@digitalsukoon.com`. The
steps below are for a new server or a rebuild. To change the password, see **New app password**
under [Day to day](#day-to-day). To see production's daily ceiling (the steps set 30):
`grep -o 'OUTREACH_EMAIL_HARD_DAILY_CAP=[0-9]*' apps/api/.env`.

Emails are **off** until a mailbox used only for outreach is configured. The code never falls
back to `hr@digitalsukoon.com`, which sends every password reset on the platform.

A separate mailbox protects hr@'s login, not the domain. Gmail keeps reputation per domain, so
outreach marked as spam would also push password resets and invoices toward spam, and Google's
Workspace rules forbid unsolicited mass email. Keep outreach low and targeted (the daily ceiling
below), honour every opt-out, and stop if the signs in [Day to day](#day-to-day) appear. If
password resets must never be at risk, send outreach from a separate domain instead.

### The domain (once, for every email the platform sends)

The DNS is in Cloudflare (digitalsukoon.com → DNS → Records).

- **SPF.** The `digitalsukoon.com` TXT record must be `v=spf1 include:_spf.google.com ~all`. Edit
  that record, never add a second `v=spf1` one. Until December 2026 it listed an old A2 Hosting
  server and included itself, so everything sent through Google got an SPF error. This must print
  exactly one line, `v=spf1 include:_spf.google.com ~all`:

  ```bash
  curl -s 'https://dns.google/resolve?name=digitalsukoon.com&type=TXT' | grep -o 'v=spf1[^"]*'
  ```

- **DKIM.** Admin console → Apps → Google Workspace → Gmail → Authenticate email →
  `digitalsukoon.com` should say **Authenticating email with DKIM**. If it says "Not
  authenticating", compare the key shown there with the published one before pressing **Start
  authentication**. If they differ, put the shown value into the `google._domainkey` TXT record in
  Cloudflare first, then press it. If it says the record isn't found yet, try again later: Google
  allows up to 48 hours. It needs an admin with Gmail settings rights. The published key:

  ```bash
  curl -s 'https://dns.google/resolve?name=google._domainkey.digitalsukoon.com&type=TXT' | grep -o 'p=[A-Za-z0-9+/=]*'
  ```

- **DMARC** is published as `p=none`, with reports to `dmarc-reports@digitalsukoon.com`. That
  address must exist (a user, group or alias), or the reports bounce.

### The mailbox (Google Workspace)

1. Decide who owns the mailbox: their phone will hold its 2-Step Verification. Anyone else who
   needs the inbox gets Gmail delegation, not the password; shared sign-ins can lock the account,
   and that stops the server's sending too.
2. Admin console → Directory → Users → **Add new user** → `outreach@digitalsukoon.com`. It is a
   paid seat, and it must be its own login, not an alias of hr@. Under "Manage user's password,
   organizational unit, and profile photo", put it in the same organizational unit as hr@. Give
   the owner the temporary password the console shows.
3. The owner signs in as it at mail.google.com, in a private window, and chooses their own
   password. A new user can take up to a day to get Gmail.
4. myaccount.google.com → **Security** (called **Security & sign-in** on some screens) →
   **2-Step Verification**: turn it on. Then myaccount.google.com/apppasswords → name it
   "Dashmani Outreach" with the date → **Create**. Google shows the 16 letters once: keep the window
   open until the server step below says "Added".
5. If App passwords isn't available, a super admin opens Security → Authentication → 2-step
   verification for that organizational unit. "Allow users to turn on 2-Step Verification" must be
   ticked, and enforcement must not be security keys only, because that switches app passwords
   off.

### On the box

Back up the file:

```bash
cd /opt/dashmani-platform && cp apps/api/.env /root/api-env-backup-$(date +%Y%m%d-%H%M%S) && ls -l /root/api-env-backup-*
```

Check for Outreach lines already there (it prints names only, never values):

```bash
grep -o 'OUTREACH_[A-Z0-9_]*' apps/api/.env
```

If it lists `OUTREACH_SMTP_USER` and `OUTREACH_SMTP_PASS`, email is already set up: **stop here**
(to change the password, use **New app password** under [Day to day](#day-to-day)). If it lists
`OUTREACH_EMAIL_ENABLED`, sending was switched off on purpose; find out why before removing it
with `sed -i '/^OUTREACH_EMAIL_ENABLED=/d' apps/api/.env`. A name inside a line starting with `#`
is a comment, which the API ignores.

Add the mailbox. Paste the app password only after `App password:` appears. Nothing shows as you
paste, the spaces are dropped, and nothing is written unless it got exactly 16 characters. Unlike
a heredoc, `read -s` keeps the password out of `/root/.bash_history`:

```bash
cd /opt/dashmani-platform && { read -rsp 'App password: ' P; echo; P="${P// /}"; if [ "${#P}" -eq 16 ]; then printf '\nOUTREACH_SMTP_USER=%s\nOUTREACH_SMTP_PASS=%s\n' 'outreach@digitalsukoon.com' "$P" >> apps/api/.env && echo "Added (16 characters)."; else echo "Not added: got ${#P} characters, expected 16."; fi; unset P; } || echo "Stopped before asking for the password. Nothing was changed."
```

If it says "Not added" with another number, run it again and type the 16 letters yourself
(copied text sometimes carries invisible spaces). Enter the password only at that prompt on the
box, never in a chat, email or ticket.

A daily ceiling the Settings page can't raise (recommended):

```bash
cd /opt/dashmani-platform && printf '\nOUTREACH_EMAIL_HARD_DAILY_CAP=30\n' >> apps/api/.env
```

Test the login **before** restarting. It connects to Gmail on port 587 over IPv4, the way the API
does, insists on an encrypted connection before it sends the password, and sends no email:

```bash
cd /opt/dashmani-platform/apps/api && node -e 'require("dotenv").config({path:".env",quiet:true});const nm=require("nodemailer");require("node:dns").promises.resolve4("smtp.gmail.com").then(([ip])=>nm.createTransport({host:ip,port:587,secure:false,requireTLS:true,forceAuth:true,tls:{servername:"smtp.gmail.com"},auth:{user:process.env.OUTREACH_SMTP_USER,pass:process.env.OUTREACH_SMTP_PASS},connectionTimeout:10000,greetingTimeout:10000,socketTimeout:20000}).verify()).then(()=>console.log("Login OK for "+process.env.OUTREACH_SMTP_USER+" (nothing was sent)")).catch(e=>{console.error("Login FAILED: "+e.message);process.exit(1)})'; cd /opt/dashmani-platform
```

It should print `Login OK for outreach@digitalsukoon.com (nothing was sent)`. If it prints
`Login FAILED`, don't restart. Gmail's reply takes two or more lines; match its first line:

- `Invalid login: 535-5.7.8 Username and Password not accepted`: the app password is wrong or was
  revoked. Changing or resetting outreach@'s Google password revokes it. Make a new one and
  replace it (**New app password** under [Day to day](#day-to-day)).
- `Invalid login: 534-5.7.9 Application-specific password required`: the account's own password
  was pasted, not the app password.
- `534 … log in … web browser`: sign in as outreach@ at mail.google.com, clear any prompt, and
  test again.
- `Missing credentials for "PLAIN"`: the two lines aren't in `apps/api/.env` (the add step said
  "Not added" or "Stopped"). Add them, then test again.
- Anything else (a timeout, for example): check the two lines are in the file, don't restart, and
  ask a developer.

Then restart, and look for the sender's line (the second command waits 30 seconds before it reads
the log):

```bash
pm2 restart api
```

```bash
sleep 30; pm2 logs api --out --lines 2000 --nostream | grep -F '[outreach] email sender' | tail -n 1
```

It should read `[outreach] email sender scheduled (from outreach@digitalsukoon.com)`, timed after
the restart (in UTC). pm2's "Use --update-env" hint can be ignored: the API reads `apps/api/.env`
itself when it starts. **Outreach → Settings → Email** now says "Approved emails are sent from
outreach@digitalsukoon.com." That only means both lines are set; the login test is what proves the
password works.

### Settings and a test email

In **Outreach → Settings → Email** (admins only), set **Per day** (10 for the first week, then
30), check the hours (India time) and the days, and press **Save changes**. Per day can't go above
the server ceiling (`OUTREACH_EMAIL_HARD_DAILY_CAP`): the sender uses the smaller of the two. The
From name is **Sender's name**, under "Who the messages are from"; it also signs the messages.

Send a test before any real outreach:

1. **Outreach → Add a lead**: leave **Campaign link (optional)** empty, type `Mailbox test` in
   **Brand's name**, tick "I've checked … is the brand's real name", and press **Add lead**. With
   a link instead, a post that is already a lead opens that real lead.
2. On the Mailbox test brand, **Add contact** with your first name and a personal `@gmail.com`
   address. Not an `@digitalsukoon.com` one: Google says DKIM can't be checked by mailing your own
   domain. A contact you type is saved as verified. If an earlier test already added that
   address, choose the existing contact; an email to the same address within 30 days shows a
   warning to tick.
3. **Write a message** to that contact → **Save draft**. Under the lead's messages, tick any
   warnings and press **Approve**. Approve needs an Admin or Super Admin, unless Settings → "Who
   approves messages" is set to **Anyone on the sales team**.
4. Emails go out only on the chosen days and hours (by default Mon–Fri, 10:00–18:00 India time);
   outside them the email waits. For a test you can widen them, then put them back. Inside them it
   goes out within a couple of minutes: the sender checks every minute, starting 5 minutes after a
   restart. Emails approved earlier go first, two minutes apart, and if today's limit is used the
   test goes tomorrow.
5. In Gmail, open it → ⋮ → **Show original**. It needs `SPF: PASS`, `DKIM: 'PASS' with domain
   digitalsukoon.com` and `DMARC: 'PASS'`, and it must not be in Spam. If SPF isn't PASS, fix the
   SPF record. If DKIM fails or names another domain, DKIM isn't on.
6. Once the message shows Sent, set the lead's status to **Skipped**. A lead with a sent email
   can't be deleted; it stays as the record.

### How sending behaves

One email at a time, inside the sending hours (India time), at least two minutes apart (**Seconds
apart**). If the database can't record an email the server has just sent, nothing else is sent
until it can (the Outreach page says "An earlier email is still being recorded"); the two minutes
and the daily number count from when it went out. These records wait for a database connection
as long as any other write does, so a busy database delays them rather than failing them. If the
connection drops while an email is being sent, or the API restarts at that moment, it is marked
failed with "It may have gone out — check the mailbox's Sent folder before sending it again." and
is never re-sent by itself. It also counts as sent: a second email to the same address is flagged,
and it uses up its place in the daily number. Check the outreach mailbox's Sent folder, then press
**It went out** or **It didn't — send again**.

A lead set to **Skipped** (or any closed status) stops its approved emails: they stay under
**Approved**, marked as belonging to a closed lead, and the sender cancels each one instead of
sending it when its turn comes. Reopening the lead before then lets them go.

If the mail server refuses one email (for example Gmail's "552 5.7.0 … content presents a
potential security issue"), that email is marked failed with the server's reason and the others
carry on. A temporary refusal (4.x.x) is retried after 5, 20 and 60 minutes, then marked failed; a
permanent one (5.x.x) is marked failed at once. One email refused again and again, with no other
email tried in between, is that email's own problem.

If three different emails in a row are refused for policy reasons, the mailbox itself is probably
being blocked. The first two are already under **Failed**, because each looked like a one-off.
From the third on, a refused email goes back to waiting instead of failing, sending pauses for an
hour at a time, and the Outreach page says "The mail server refused … different emails in a row
for policy or content reasons, so sending is paused for an hour." until an email goes out again.
Look at the outreach mailbox in Gmail before sending more; once it works, use **Send again** on
the emails the block refused. If the block lasts a whole day, refused emails stop waiting and are
marked failed too. A restart (every deploy) remembers the block: it is kept in `system_settings`
under `outreach.emailBlock`. An email going out ends it by itself. To end it by hand once the
mailbox is fixed (psql answers `DELETE 1`, or `DELETE 0` if there was no block; never touch the
`sales.outreach` row next to it, which holds all the Outreach settings):

```bash
cd /opt/dashmani-platform && psql "$(grep -m1 '^DATABASE_URL=' apps/api/.env | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//' -e 's/?.*//')" -X -c "DELETE FROM system_settings WHERE key = 'outreach.emailBlock'" && pm2 restart api
```

If an approved email shows "The checks before sending keep failing with a server error", the
server could not re-check it three times in a row (a database problem, not the email's text). It
stays approved and is tried again every hour; once the cause is fixed it goes out by itself, and
the note goes away. **Take back approval** also removes the note (the email becomes a draft). The
reason is in the API's error log:

```bash
pm2 logs api --err --lines 2000 --nostream | grep -F '[outreach] re-check before sending failed' | tail -n 3
```

Without the mailbox, approved emails are sent by hand: **Copy message** and **Open in my mail
app** include the line on how to stop and the postal address, exactly as the mailbox would add
them. Press **Mark as sent** afterwards.

### Day to day

- **Replies.** Outreach doesn't read the mailbox, so a person does. Record each reply on its
  message with **Log a reply**. For a "no", or an "unsubscribe" email (mail apps send one to the
  reply address from the List-Unsubscribe header), also tick **They asked not to be contacted
  again**: that puts the address on the do-not-contact list, marks the party do-not-contact and
  cancels anything still waiting for it, as the line under every email promises. If **Replies go
  to** is set in Settings, replies and unsubscribe emails arrive at that address instead.
- **Bounces** that arrive later ("Address not found") aren't read either: open that contact and
  press **Wrong**.
- **Login failures.** The login is tried only when an approved email is due inside the sending
  hours. If the app password stops working, the **Queue** tab then says "The outreach mailbox
  refused the login. Sending resumes by itself; approved emails wait." and the server tries again
  every 15 minutes. Outside the sending hours, or with nothing approved, the page can't show it,
  and Settings keeps saying "Approved emails are sent from …". The API's error log shows it at
  any time:

  ```bash
  pm2 logs api --err --lines 2000 --nostream | grep -F '[outreach] email paused' | tail -n 3
  ```

- **New app password.** First the mailbox owner, signed in as outreach@, makes one at
  myaccount.google.com/apppasswords (put the date in its name). Then, on the box (it keeps the old
  password unless the new one has 16 characters, and paste only after `New app password:`
  appears):

  ```bash
  cd /opt/dashmani-platform && cp apps/api/.env /root/api-env-backup-$(date +%Y%m%d-%H%M%S) && { read -rsp 'New app password: ' P; echo; P="${P// /}"; if [ "${#P}" -eq 16 ]; then sed -i '/^OUTREACH_SMTP_PASS=/d' apps/api/.env && printf '\nOUTREACH_SMTP_PASS=%s\n' "$P" >> apps/api/.env && echo "Replaced."; else echo "Not changed: got ${#P} characters, expected 16."; fi; unset P; } || echo "Stopped before asking for the password (see the error above). Nothing was changed."
  ```

  Then the login test, `pm2 restart api`, and remove the old one at
  myaccount.google.com/apppasswords.
- **Stop sending at once.** Approved emails wait. While it is off, the portal says no mailbox is
  set up and offers **Open in my mail app** and **Mark as sent**, so tell the team not to send
  them by hand.

  ```bash
  cd /opt/dashmani-platform && printf '\nOUTREACH_EMAIL_ENABLED=0\n' >> apps/api/.env && pm2 restart api
  ```

  To resume:

  ```bash
  cd /opt/dashmani-platform && sed -i '/^OUTREACH_EMAIL_ENABLED=/d' apps/api/.env && pm2 restart api
  ```

- **When to stop and rethink:** a test to a personal Gmail address lands in Spam, the Queue tab
  says the mailbox is being refused for policy reasons, or "no" and unsubscribe replies become
  common. Then stop sending and consider a separate domain.

## 4. AI variations

**Add AI variations** uses `ANTHROPIC_API_KEY` (already in `apps/api/.env`) and the model in
`OUTREACH_AI_MODEL` (default `claude-opus-5-5`). If the call fails for any reason (no credit, a
wrong model name, the network), a note under the variations says "The AI writer couldn't be
reached." and the templates still work. The reason is in the error log:
`pm2 logs api --err --lines 2000 --nostream | grep -F '[outreach] AI variations failed' | tail -n 3`.
With `OUTREACH_AI_ENABLED=0` (or no key) the button is greyed out; hovering over it shows "AI
variations aren't set up on this server".

The model only gets verified facts. Whatever it writes must pass every check and add no handle,
link or number that is not in those facts, or it is thrown away. It cannot be checked
mechanically for an invented **name**, so the approver reads every message before it goes.

## 5. Meta's branded content search (off until tried)

Meta's `branded_content_search` can confirm a paid partnership, but Meta does not say what
access it needs. It runs only for watched accounts of kind **Celebrity / creator**. To try it once:

1. Switch it on:

   ```bash
   cd /opt/dashmani-platform && cp apps/api/.env /root/api-env-backup-$(date +%Y%m%d-%H%M%S) && printf '\nOUTREACH_BRANDED_CONTENT_ENABLED=1\n' >> apps/api/.env && pm2 restart api
   ```

2. On **Outreach → Watchlist**, **Watch** a **Celebrity / creator** account that isn't on the
   watchlist yet and that you know made a paid partnership post in the last two weeks (only an
   account's first read looks back two weeks). It is read on the reader's next pass, at the
   earliest 6 minutes after the restart; **Read now** asks for a pass again.
3. When its **Last read** shows a time, open **Leads** and set **Evidence** to **Confirmed paid
   partnership**:
   - a lead from that account there means it works — leave it on;
   - a note under **Last read** starting **Branded content search:** with a permission or access
     error means Meta refuses it. Switch it off:

     ```bash
     cd /opt/dashmani-platform && sed -i '/^OUTREACH_BRANDED_CONTENT_ENABLED=/d' apps/api/.env && pm2 restart api
     ```

     If the note says it will be tried again, or that this hour's lookups are used, wait for the
     next read and look again;
   - neither means Meta found nothing for that account: try another creator.

   Afterwards, remove the test account from the watchlist if it shouldn't be read twice a day.

## 6. Switches

| Setting | Default | What it does |
|---------|---------|--------------|
| `OUTREACH_DISCOVERY_ENABLED=0` | on | Stops all background reading (profiles, posts, watchlist, websites) |
| `OUTREACH_SITE_SCAN_ENABLED=0` | on | Stops website scans only |
| `OUTREACH_MAX_CALLS_PER_HOUR` | 120 | Meta calls an hour for Outreach. It reads through the Meta connection made on Account Growth, so Meta's limits are shared with Account Growth and the other features on that connection (Top Links uses a separate Meta app) |
| `OUTREACH_BRANDED_CONTENT_ENABLED=1` | off | Also asks Meta's branded content search |
| `OUTREACH_SMTP_USER`, `OUTREACH_SMTP_PASS` | empty | The outreach mailbox. Empty = no email is sent |
| `OUTREACH_SMTP_HOST` | `smtp.gmail.com` | The mail server (the login test above checks Gmail only) |
| `OUTREACH_SMTP_PORT` | 587 | Its port |
| `OUTREACH_SMTP_SECURE` | off | Only the word `true` turns on TLS from the start (port 465) |
| `OUTREACH_FROM_EMAIL` | the mailbox | An alias the mailbox sends as. Add it first in outreach@'s Gmail: Settings → Accounts → Send mail as. When set, the start-up line and Settings name the alias |
| `OUTREACH_EMAIL_ENABLED=0` | on (when configured) | Stops sending; approved emails wait |
| `OUTREACH_EMAIL_HARD_DAILY_CAP` | 100 | A daily ceiling the Settings page can't raise (the setup above sets 30) |
| `OUTREACH_AI_ENABLED=0` | on (with a key) | Turns off AI variations (the button is greyed out) |
| `OUTREACH_AI_MODEL` | `claude-opus-5-5` | The model for AI variations |

Only the exact value `0` switches something off: `false`, `off` or `no` leave it on. Every number
is range-checked, and a typo or an out-of-range value falls back to the default: for example
`OUTREACH_EMAIL_HARD_DAILY_CAP` takes 1–500, so `0` or a typo means 100 a day, not none. To stop
email, use `OUTREACH_EMAIL_ENABLED=0`.
