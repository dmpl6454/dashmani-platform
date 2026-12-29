# Creator booking requests on WhatsApp: one-time setup

The code ships switched off. It turns on when the steps below are done. Nothing here needs a deploy:
the values go in `apps/api/.env` on the server, then `pm2 restart api`.

## What it does

1. A creator opens **Settings → Booking requests on WhatsApp → Connect WhatsApp** in the creator
   portal and sends the code it shows from their own WhatsApp. That proves the number is theirs.
2. When our team approves a campaign, each creator who connected WhatsApp gets the request there:
   a small copy of the video (or the image), the page, the brand, the caption, the payout and the
   answer-by time, with **Approve** and **Decline** buttons. The email still goes out as before.
3. **Approve** is the same accept as in the portal. With auto-posting on, the post goes out on the
   creator's page at the launch time. **Decline** asks for a one-line reason.

## 1. WhatsApp number and Meta app (business.facebook.com)

- You need a phone number that is **not** in use on the normal WhatsApp or WhatsApp Business app.
- In Meta Business Settings → Accounts → WhatsApp accounts, create (or pick) a WhatsApp Business
  Account and add that number. Verify it by SMS or call.
- In developers.facebook.com, open the Meta app you will use (a new app is safest: the webhook URL
  is one value per app) and add the **WhatsApp** product. Link it to the WhatsApp account above.
- Note the **Phone number ID** (WhatsApp → API Setup). It is a long number, not the phone number.

## 2. Permanent token

- Business Settings → Users → System users → add a system user (Admin).
- Assign it the app (full control) and the WhatsApp account (full control).
- Generate a token for that app with `whatsapp_business_messaging` and
  `whatsapp_business_management`, expiry **Never**. Copy it once; it is not shown again.

## 3. Two message templates (WhatsApp Manager → Message templates)

Create both, category **Utility**, language **English** (`en`), the same language as the employee
alert `posting_work_alert`. If they were made as English (US) (`en_US`), add
`WHATSAPP_OFFER_TEMPLATE_LANG=en_US` in step 4 (it applies to these two only).

⚠️ Meta rejects a template whose body and footer repeat another template's word for word, so the
two bodies differ in their first line (below). The variables and their order stay the same.

| Name | Header |
| --- | --- |
| `creator_booking_video` | Media → Video |
| `creator_booking_image` | Media → Image |

Body (keep the seven variables in this order). `creator_booking_video` starts with
`New paid post request for {{1}} ({{2}}), video preview above.` and `creator_booking_image` with
`New paid post request for {{1}} ({{2}}), image preview above.`; the rest is the same:

```
New paid post request for {{1}} ({{2}}), video preview above.

Brand: {{3}}
Post between: {{4}}
Your payout: {{5}}

Caption:
{{6}}

Answer by {{7}} IST. Nothing is posted until you approve.
```

Sample values for review: `Asha Eats`, `Instagram Reel`, `Brand Q`, `13 Nov 2026 to 20 Nov 2026`,
`₹3,000`, `Caption text for the post`, `15 Nov 2026, 6:00 pm`. Keep the caption sample neutral: a
promotional sample can get the template filed as Marketing, and Meta limits how many Marketing
messages a person receives.

Footer: `Send STOP to turn these messages off.`

Buttons: two **Quick reply** buttons, in this order: `Approve`, then `Decline`. The order matters:
the first button carries "approve" and the second "decline" (a tap whose label contradicts its
action is refused and nothing is recorded).

Wait until both show **Active** (usually minutes, sometimes a day).

## 4. Server values

On the box, append to `/opt/dashmani-platform/apps/api/.env` (back it up first; use `>>`, never `>`):

```
WHATSAPP_ENABLED=1
WHATSAPP_PHONE_NUMBER_ID=<phone number id>
WHATSAPP_ACCESS_TOKEN=<system user token>
WHATSAPP_APP_SECRET=<the Meta app's App secret (App settings → Basic)>
WHATSAPP_VERIFY_TOKEN=<any long random string you make up>
WHATSAPP_DISPLAY_NUMBER=<the number we send FROM, digits with country code: 917710050250>
```

Then `pm2 restart api`. `WHATSAPP_DISPLAY_NUMBER` must be the sending number: Connect WhatsApp and
Continue with WhatsApp open a chat with it, and a code sent to any other number (the support number
919930761000, for example) never reaches the API.

Every call to WhatsApp carries `appsecret_proof` (made from the token and the app secret), so the
app's **Require app secret** setting can stay on. A token or secret from the wrong app shows up as
"API calls from the server require an appsecret_proof argument" or "Invalid appsecret_proof".

## 5. Webhook (after the restart)

In the Meta app → WhatsApp → Configuration → Webhook:

- Callback URL: `https://api.digitalsukoon.com/v1/webhooks/whatsapp`
- Verify token: the same string as `WHATSAPP_VERIFY_TOKEN`
- Press **Verify and save**, then subscribe to the **messages** field.

## 6. Auto-posting on creator pages

"Approve on WhatsApp, then it posts by itself" also needs `CREATOR_PUBLISH_ENABLED=1` in the same
file. Before turning it on, post once to our own test page with a test creator account and check
the link. While it is off, an approved post is handed to the creator to post themselves, and the
WhatsApp reply says so. Posts the API can never make (a reel with a song, a story, a Facebook
video with a cover image) always go to the creator.

## Check it works

1. Sign in to creators.digitalsukoon.com as a test creator → Settings → Connect WhatsApp → send the
   message. WhatsApp answers "Connected" and the card shows the last four digits.
2. Book that creator's page from a test client, approve it in the staff portal. Within about a
   minute the request arrives on WhatsApp. The campaign's history shows "Booking request sent to
   the creator on WhatsApp".
3. Tap Approve. The history shows "Creator accepted …".

## If requests don't arrive, or the buttons do nothing

Run the read-only check on the server and send the whole output to Claude (it prints no secret
or phone number, changes nothing and sends no message):

```
cd /opt/dashmani-platform && bash scripts/whatsapp-check.sh
```

It reads the settings, the requests in the database, the API and nginx logs and the server's
load, asks our own webhook two harmless questions, and asks Meta (GET only) about the token,
the number, the two templates and where Meta sends the webhook. Every problem it finds is listed
at the end.

A quick test that needs no access: from any WhatsApp, send `LOGIN ZZZZZZZZ` to the number creators
use. Within seconds it should answer "That sign-in code has expired or was already used…". An
answer means Meta delivers to us, our checks pass and our replies go out. No answer: the webhook
does not reach us (the check's sections 8 to 10 say where it goes).

How requests behave (since 28 Dec 2026):

- A request waits while the server's load is above 1.5 (`CAMPAIGN_RENDER_MAX_LOAD`), at most
  `WHATSAPP_BUSY_WAIT_MIN` minutes (10), then goes anyway. Short of memory (under
  `WHATSAPP_PREVIEW_MIN_FREE_MB`, 150 MB free) it waits however long: the server has 2 GB. Nothing
  else holds it (the render worker's own 300 MB rule does not apply to the small preview). The
  reason is kept on the request.
- An open offer that never got a request (the creator connected WhatsApp after the offer, or
  WhatsApp was off then) gets one within about 3 minutes of the offer. A request that failed or
  was skipped is made again once after each API restart, and once when the creator connects
  again; at most 5 failed or skipped requests per offer. So after fixing a template or a setting,
  `pm2 restart api` sends the open offers — fix the Meta side before deploying a new version, or
  every deploy meanwhile uses up one of the 5. A request whose send got no answer at all from
  WhatsApp (a timeout) may have reached the creator: it is never made again.
- No request is sent with under 30 minutes left to answer, for a page our team switched off, or
  once the creator answered, turned requests off or changed number while the preview was made.
- A tap on an older request of a post that was sent back gets "this request was replaced";
  short opt-outs (`STOP.`, `please stop`, `stop sending me messages`, `unsubscribe me`) work like
  `STOP`; when a creator changes their WhatsApp number, the old number is removed from their
  account and they connect the new one in Settings (it is not moved automatically: the number is
  also their "Continue with WhatsApp" sign-in, so only the creator may set it).

## Switch off

Set `WHATSAPP_ENABLED=0` and `pm2 restart api`. Nothing is queued or sent, the webhook answers 503
and the Settings card disappears. Emails and the portal are unaffected.
