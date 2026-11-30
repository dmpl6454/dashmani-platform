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

Create both, category **Utility**, language **English** (`en`). They differ only in the header.

| Name | Header |
| --- | --- |
| `creator_booking_video` | Media → Video |
| `creator_booking_image` | Media → Image |

Body (the same in both; keep the seven variables in this order):

```
New paid post request for {{1}} ({{2}}).

Brand: {{3}}
Post between: {{4}}
Your payout: {{5}}

Caption:
{{6}}

Answer by {{7}} IST. Nothing is posted until you approve.
```

Sample values for review: `Asha Eats`, `Instagram Reel`, `Brand Q`, `13 Nov 2026 to 20 Nov 2026`,
`₹3,000`, `Glow up this Diwali #diwali`, `15 Nov 2026, 6:00 pm`.

Footer: `Send STOP to turn these messages off.`

Buttons: two **Quick reply** buttons, in this order: `Approve`, then `Decline`.

Wait until both show **Active** (usually minutes, sometimes a day).

## 4. Server values

On the box, append to `/opt/dashmani-platform/apps/api/.env` (back it up first; use `>>`, never `>`):

```
WHATSAPP_ENABLED=1
WHATSAPP_PHONE_NUMBER_ID=<phone number id>
WHATSAPP_ACCESS_TOKEN=<system user token>
WHATSAPP_APP_SECRET=<the Meta app's App secret (App settings → Basic)>
WHATSAPP_VERIFY_TOKEN=<any long random string you make up>
WHATSAPP_DISPLAY_NUMBER=<the WhatsApp number, digits with country code, e.g. 919930761000>
```

Then `pm2 restart api`.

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

## Switch off

Set `WHATSAPP_ENABLED=0` and `pm2 restart api`. Nothing is queued or sent, the webhook answers 503
and the Settings card disappears. Emails and the portal are unaffected.
