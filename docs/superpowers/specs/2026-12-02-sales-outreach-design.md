# Outreach in the sales portal — design (2026-12-02)

Owner's brief: the "Smart Brand Intelligence & Outreach Agent" PRD. This document says how that
brief was built into sales.digitalsukoon.com, what is automatic, what a person does, and why.

Setup steps for the server are in [`docs/outreach-setup.md`](../../outreach-setup.md).

## 1. What it does

A sales person notices a paid campaign on Instagram (the PRD's example: a Drools placement on
19 Nov). In **Sales → Outreach** they add it as a **lead**. The portal then:

1. records the campaign (link, date, who posted it, the caption) and says how sure it is that it
   was paid, with the evidence;
2. keeps a directory of the **parties** involved — the brand, the celebrity or creator, an agency,
   a production house, talent management — and how they are linked to each campaign;
3. reads each party's public Instagram profile through Meta's official API and looks for public
   business contacts on the party's own website;
4. offers ready messages for the chosen recipient, filled in from **verified facts only**;
5. sends an approved **email** from a dedicated mailbox, or prepares an **Instagram message** that a
   person copies and sends;
6. tracks what was sent, the replies, and where the lead stands (new → contacted → replied →
   opportunity → won / lost).

The PRD's own example comes out word for word:

```
Hi Drools Team,

We saw your Drools placement on 19 Nov. We can put that same campaign in front of 300M+ views a day across our network.

Happy to talk tomorrow if useful.

+91 60001 89766
Kapil
```

## 2. The ten PRD goals

| # | PRD goal | How it is met | Automatic? |
|---|----------|---------------|------------|
| 1 | Detect paid Instagram campaigns | A lead is added by link; the **watchlist** reads chosen accounts' new posts every 12 h and turns the paid-looking ones into leads | Watchlist: yes. Anything else: a person adds the link |
| 2 | Identify the brand and its official handle | Typed when adding the lead, or picked from the accounts tagged in the caption; the profile is read from Meta | Profile read: yes. Saying "this is the brand": a person |
| 3 | Identify celebrities, influencers, production houses | The account that posted is linked as the creator; tagged accounts are listed as "not classified" until a person says what each is | Listing: yes. Classifying: a person |
| 4 | Discover official websites and public business contacts | The website comes from the Instagram profile; the scan reads the home page and up to three contact pages of that site and keeps the addresses it finds as **candidates** with the page they came from | Yes, within robots.txt |
| 5 | Identify potential decision-makers | A contact can be marked as a decision-maker; role mailboxes (marketing@, partnerships@, press@) are labelled | Labelling role mailboxes: yes. Naming a person: a person |
| 6 | Generate personalised messages | Ten built-in templates across the four recipient types, plus optional AI variations | Yes |
| 7 | Customise by recipient, brand, handle, campaign | Fifteen variables from the PRD plus four helper variables | Yes |
| 8 | Send approved emails | A background sender, one email at a time, inside office hours | Yes, after approval |
| 9 | Prepare Instagram DM drafts | Approved DM shows **Copy message** and **Open Instagram chat** | The draft: yes. Sending: a person |
| 10 | Track conversations, replies, opportunities | Lead status, the message history, logged replies, a trail of every step, and a link to a sales client | Status moves by itself on send and on a logged reply |

## 3. What Meta allows, and what that decided

Checked against Meta's documentation on 2026-12-02.

- **Public profile and posts of a business or creator account** can be read through *business
  discovery* using one of our own connected Instagram accounts. This gives the name, bio,
  follower count, website and recent posts with captions. Personal accounts are not readable.
- **The "Paid partnership" label is not in that data.** So the label is a tick box: the person who
  saw it on the post ticks it. It is the strongest evidence short of Meta's own record.
- **Branded content search** (`GET /branded_content_search`) exists and returns the creator, the
  partners and the post for a declared paid partnership. Meta does not document what access it
  needs. An adapter is built and switched **off** (`OUTREACH_BRANDED_CONTENT_ENABLED`). It must be
  tried once on production before it is relied on.
- **The Ad Library API does not return ordinary Indian ads** (only ads shown in the EU, or
  political ones). So a person pastes the Ad Library link; the portal offers the search link.
- **Instagram's messaging API cannot start a conversation.** It can only answer someone who
  wrote first. So the portal never sends a DM. It prepares the text, and a person sends it.
- **No scraping.** Nothing reads instagram.com pages, and nothing logs in anywhere.

## 4. The rule everything else rests on: verified facts only

A message may state only what a person has confirmed.

- A party's **name** is used only once "This is the real name" is ticked. Until then the message
  uses the handle ("Hi Team @droolsindia,").
- A brand, celebrity, agency or production house is **named in a message** only once its part in
  *this* campaign is ticked as verified.
- An account that was only **tagged in the caption** is "not classified". It fills no variable,
  and screens show "Not classified", never a guess.
- A message with anything left in `{…}`, or a bracketed placeholder such as "[Recipient's Name]",
  cannot be approved, and a template with a `{…}` that is not exactly a variable cannot be saved.
  Nor can a message that names an unverified party, uses a name nobody has verified (a
  two-letter name such as "LG" is checked as written), links to another Instagram or Facebook
  post than this campaign's (with or without https://), or, as a DM, greets one of the party's
  contacts (however the greeting is written: "Dear Mr. Rahul,", "Hiii Rahul!", "Hi R. K. Singh,",
  "Dear Mr. Sharma,", "Ram Ram Rahul ji", "Hi, Rahul hope you're well", "👋 Hi Rahul!", "Thanks
  Rahul!", "Hi Drools team & Rahul,", "Happy Deepawali Rahul ji!" for any festival; a
  self-introduction such as "Hi, this is Kapil" is not a greeting, and neither is the sentence
  after a greeting, "Hi there! Rahul suggested we write" or "Hi Drools Team, Rahul and team asked
  us to DM you", a phrase that only mentions a name, "Hi! As Rahul mentioned,", "Thanks to
  Rahul's team", "Thanks Rahul's team for the collab!", or "Happy to help Rahul's team"), or, as
  an email, greets another of the party's contacts than the one it goes to. An email is judged by
  the names in its greeting only ("Hi Rahul, Priya from your team suggested we write" greets
  Rahul); greeting both, "Hi Rahul & Priya," or "Hi Rahul, Hi Priya,", is fine; a name the
  recipient shares with another contact is the recipient's ("Hi Ramesh," to S. Ramesh beside
  Ramesh Kumar) unless the greeting has a word only the other's name has ("Dear Ramesh Kumar,").
  After a comma, a name is part of the greeting only when it is set off by a mark, an emoji or
  the end of the line ("Hi Rahul, Priya,"), and a second greeting there is not a name ("Hi Drools
  Team, Happy Diwali!"); after "Hi," a second and a third greeting are read as greetings ("Hi,
  good morning Rahul!", "Hi, Happy Diwali, Hi Priya,"), and a word without a capital after a name
  starts a sentence ("Hi Drools Team, Rahul and Priya referred us." greets nobody by name). A name
  joined by "and" or "&" straight after a greeting word is greeted up to that sentence, however
  long the first name is ("Hi R. K. Singh and Priya referred us." greets both, as "Hi Rahul and
  Priya referred us." does), as long as every word before the join could be a name ("Hi Rahul hope
  you and Priya are well" and "Thanks to you and Priya" greet nobody after it) and no mark stands
  between the join and the name. A name is read whole however it is written: "R. K. Singh ji" is
  two words, "Dr.Priya" is "Dr. Priya", and initials with a surname are the contact ("Mr. A.
  Sharma" is Amit Sharma); a possessive anywhere in it is a mention ("Priya Shah's team"). "Hope
  you're well", "Happy to help", "Trust…" and "Wishing…" start the sentence: a name it mentions is
  not greeted ("Hi hope you and Priya are well"), a name that ends it is ("Hi hope you're well
  Priya!", "Hope you're well, Priya"), and after "Happy to help" only one set off by a comma.
  "Thanks so much Rahul!", "Thanks again Rahul" and "Welcome back Rahul!" greet Rahul; "Rahul &
  Priya referred us to you." and "Hello from Kapil and Priya" greet nobody. A
  contact called Happy is told from "Happy Diwali" by the party's own contact names. A festival
  whose second word is a fixed part of it greets nobody ("Happy Durga Puja!", "Happy Christmas
  Eve!" beside a contact called Puja or Eve); "Happy Navratri Utsav!" may greet a contact called
  Utsav and is read that way. Common spellings of a festival's ending are listed ("Happy Ram
  Navmi!"); a contact's name followed by any other capitalised word is still that contact ("Happy
  Puja Mam!"). Shree and Sushri are given names as well as titles: "Shree Saini" is greeted "Hi
  Shree,", "Shree Rahul Sharma" "Hi Rahul,"; with a full stop after it, "Shree." is a title only
  before a set-off name ("Dear Shree. Rahul Sharma," greets Rahul, "Hi Shree. Rahul suggested we
  write" greets Shree). A party's own name is never one of its contacts, initials included ("Hi
  A. R. Rahman," in a DM to his account, nor its initials: "Dear Mr. A. Sharma," to Amit
  Sharma's). A possessive takes only its own name out ("Hi Rahul's team!" greets nobody, "Thanks
  Rahul for today's call!" greets Rahul); a name set off after the comma of a "from …" phrase is
  greeted ("Greetings from Digital Sukoon, Rahul!"). In the sentence "Hope…" starts, a wish, a
  festival or a name a word acts on is no name ("Hope you had a Happy Diwali, Priya!" and "Hope
  you enjoyed Durga Puja Rahul!" greet Priya and Rahul; "Hope you enjoyed Durga Puja!" and "Hoping
  to work with Priya!" greet nobody), a title or
  a new sentence after the name ends it ("Hi hope you're well Rahul sir", "…Rahul we loved your
  reel"), names after its comma are read at any distance ("Hope you are doing well, Priya!"), and
  "I hope…" starts it too. Beside a contact called Happy or Hope, "Hi Happy how are you?" greets
  them. After "Thanks" nothing joined after other words is greeted ("Thanks to you and Priya!").
  Names the greeting carries on after are greeted, with no greeting word or after "Hi," ("Rahul &
  Priya hope you're well"); "Hi, Rahul and Priya and Neha referred us." greets nobody. An email's
  greeting with another contact's whole name greets them ("Hi S. Ramesh," to Ramesh Kumar), and
  the recipient's own names are theirs even when the party is named after them. Titles in a row
  and "&" typed without spaces read as spaced ("Dr.Mrs.Priya", "Mr.&Mrs. Sharma", "Rahul&Priya"),
  "Warm greetings" is a greeting, a possessive on the ji / sir after a name is a mention ("Priya
  ji's team"), and after "Hi," a name of any length is read before "hope you're well" ("Hi, R. K.
  Singh hope you're well").
  Removing
  a party from a lead, or correcting its name or handle, takes back approved messages that name
  it, and notes the drafts that do, so an approval already on its way is refused.
- Only the claims in **Settings → Approved claims** may be made ("300M+ views a day"). Any other
  number-with-a-claim is flagged for the approver, with up to four describing words of any kind
  in between, joined by spaces, "and" / "or", "&", "/" or a comma after a platform's name ("10M
  monthly views", "5M+ happy users", "50,000 new followers in a week", "10 lakh+ Gen Z viewers",
  "3M+ Instagram & Facebook followers", "2M+ IG/FB followers", "a 10M+ and growing audience"). A
  plural or a word such as for / who / that in between means the number counts something else, so
  it is not a claim ("200+ brands and reach", "50,000 for story views"), and so does "and" right
  before the audience word or before a / the / our ("₹50,000 and reach 500M+ a day": a price), or
  a currency sign or Rs / INR before the number; after a number that can be a year (1900 to 2099
  written bare) only a fixed list of describing words is read, plus new / more / extra /
  additional ("2000 new followers"). A figure written after what it counts is flagged too:
  "Followers: 25M+", "Reach - 500M+ a day", "a reach of 500M+", "our reach is 500M+ a day", "our
  pages reach 500M+ a day", "our followers have crossed 25M+", "Followers: ~25M", "Reach: 2-3 crore
  a day", "Views per reel: 2,00,000", "Followers on Instagram: 25M+" (not an age, a small count or
  a place: "viewers are 18+", "reach 100+ brands", "we reach 700+ Indian cities"). In a list of
  stats the words before the label count too ("Indian viewers: 50M+" is not "50M+ viewers"), and a
  second figure written inline ("Followers: 1,20,000. Views per reel: 2,00,000.") is read on its
  own, never lost to the first. A claim must match an approved one as a whole, whichever way
  round either is written, time frame included:
  "50 million followers" is not covered by an approved "250 million followers", and "300M+ views
  an hour" is not "300M+ views a day" ("every day" and "daily" read as "a day"). A time frame
  counts in the usual spellings ("every 2 hours", "every two hours", "in a few hours", "in 2hrs",
  "hourly", "/wk", "p.d.", "every Sunday", "this month", "overnight", "per post"); a bare number of
  days ("365 days a year") is not one. A number that looks like a year is a year, not a count,
  only when it clearly is one, because a missed claim is worse than a false warning. It must be
  from 2001 to 2039 (a fixed range, so a message's checks never change with the calendar; it
  needs widening before 2040), and stand after a month or FY ("March 2025 views a day",
  "mid-2025"), after "in", "since" or "during" opening the clause ("In 2025 views per day
  doubled"; not inside a handle or a site: "@netflix_in 2025 followers" is a count, and not after
  an aside closed inside a sentence: "resulted (so far!) in 2025 followers") or ending its phrase ("We worked with Drools in 2025. People loved it"), before a
  singular word ("Diwali 2026 fan fest"), or after "your" with describing words and no rate
  ("your 2026 reel views"; also after a name that follows your / their / his / her / its: "your
  IPL 2026 reel views"; a platform or page word is not such a name: "got her Instagram 2025 real
  followers" is a count). "In March 2000 followers joined our pages", "grows by 2025 followers a
  day", "got her 2025 organic followers", "our 2025 active followers" and "has OVER 2025 active
  followers" are claims.
- A generic opener ("Hope you are doing well") is flagged.

Every check has a code. **Errors** block approval. **Warnings** must each be ticked by the
approver, so nobody approves a warning they did not read.

### Variables

The PRD's fifteen: `{brand_name}` `{brand_handle}` `{contact_name}` `{celebrity_name}`
`{celebrity_handle}` `{agency_name}` `{agency_handle}` `{production_house}`
`{production_handle}` `{campaign_date}` `{campaign_name}` `{campaign_url}` `{product_name}`
`{sender_name}` `{sender_phone}`.

Four helpers that make the rules above automatic:

| Helper | Becomes |
|--------|---------|
| `{greeting}` | "Hi Rahul," (an email to a named contact; titles such as Mr or Dr are skipped, and "R. K. Singh" is greeted in full) · "Hi Drools Team," (verified name) · "Hi Team @droolsindia," (handle only) · "Hi," |
| `{brand_ref}` | the verified brand name, else its handle |
| `{celebrity_ref}` | the verified celebrity name, else the handle |
| `{network_reach}` | the approved reach claim from Settings |

A template that needs a variable with no value is not offered; the composer says which fact is
missing ("The brand's name isn't verified yet").

### Was it paid?

| Label | Decided by |
|-------|-----------|
| Confirmed paid partnership | Meta's branded content search, or a person ticking the "Paid partnership" label |
| Confirmed active advertisement | An Ad Library link for the campaign |
| Likely paid campaign | Disclosure words or hashtags in the caption (#ad, #sponsored, "in partnership with") |
| Organic brand mention | A brand is tagged and nothing says it was paid |
| Insufficient evidence | Nothing to go on |

Each lead lists its evidence, the source link, the date and a confidence figure. A person can
set the label by hand; the rules then stop changing it until they hand it back.

## 5. Approval and sending

```
draft ──approve──▶ approved ──(email: the sender)──▶ sending ──▶ sent
  ▲                   │                                  │
  └──take back────────┘                                  └──▶ failed
                      └──(DM / no mailbox: "Mark as sent" by a person)──▶ sent
```

- **Nothing is sent without approval.** Admins approve by default. Settings can let the sales
  team approve.
- Approval is of the text the approver read. If anyone changed the draft after they opened it,
  the approval is refused and they read it again.
- Only a draft can be edited. Taking the approval back returns it to a draft.
- **Email** goes out from a mailbox used only for outreach. It never uses hr@, which sends every
  password reset on the platform. Without that mailbox nothing is emailed; an approved email can
  still be sent by hand and marked as sent.
- The sender works one email at a time: inside the hours and days in Settings (default Mon–Fri,
  10:00–18:00 India time), at most 30 a day (a server ceiling of 100 no setting can raise), at
  least two minutes apart.
- Just before sending, everything approval checked is checked again. A do-not-contact address, a
  closed lead, or a party un-verified since approval means the email is cancelled or returned to
  a draft with the reason.
- **An email is never sent twice by the system.** If the connection drops mid-send, or the server
  restarts mid-send, the email is marked failed with "may have gone out — check the Sent folder".
  A person decides. Until then it counts as sent: for the repeat warning, the daily number and
  the gap, and its lead can't be deleted (its row is the only record of the possible send).
- **One refused email never holds the others.** When the mail server refuses a message or a
  recipient (a reply at RCPT TO or DATA, including Gmail's content and policy refusals), that
  email fails with the server's reason and the next one goes. Only a refusal of the mailbox
  itself (the login, the sender, "try again later", the daily limit) pauses sending, and the email
  that met it waits behind the others. Three different emails refused for policy in a row mean the
  mailbox is blocked: sending pauses an hour at a time and approved emails wait until an email goes
  out again, for a day at most (after that they fail and show under Failed). The same email
  refused again with no other email tried or refused in between is that email's problem: it uses
  its tries and fails. The block is remembered across a restart (every deploy restarts the API).
  A database error while an email is re-checked puts it back to waiting, and if that write
  fails too it is made again a minute later: the running server never marks an email "may have
  gone out" when it knows the mail server was not asked, or said no (after a restart nobody
  knows, and the note is the honest answer; a write still failing after half an hour is given up,
  and the note goes on then too). An email that did go out is never put back to waiting, even if
  recording it fails, and while it (or any email still being sent) is not recorded yet no other
  email goes out: the gap and the daily number count from when it went out. The writes that
  record an email wait for a database connection as long as any other write does, so a busy
  database delays them instead of failing them. An email whose check
  keeps failing with a server error says so on its card after the third time and is tried again
  every hour; the note goes once the check passes, or when the approval is taken back or the
  email is cancelled.
- Every email ends with a line saying how to stop further messages and the company's postal
  address (both set in Settings), and carries a `List-Unsubscribe` header. The templates end
  with the sender's name and phone; a message without the sender's name is flagged.
- The same address is not written to twice within 30 days without a warning to the approver,
  and two emails to one address never both go out unseen: approving one while another to the
  same address is already queued is flagged, and the sender returns an email to a draft if
  another one reached that address that the approver was not shown. What was shown is judged by
  when the approval's checks read the queue, not by when the approval was saved.
- Removing a contact, or changing or clearing its email, takes back an approved email to it: it
  goes back to a draft to be read again. A party marked do-not-contact, or whose handle is on the
  do-not-contact list, can't be written to by email or DM; only an approver can lift it. If a
  party's Instagram handle changes, its DM drafts move to the new account and an approved DM goes
  back to a draft.
- An approved message that no longer passes its checks (its recipient went on the do-not-contact
  list, a link was un-verified) stops offering **Copy**, **Open Instagram chat** and the mail-app
  link. A DM has no sender to re-check it, so the screen does.

### Do not contact

A reply logged as "Do not contact" adds the address and the handle to the list, marks the party,
and cancels its pending messages. The list also takes whole domains. Listed addresses cannot be
approved or sent to. Only an admin can remove an entry.

### Instagram messages

A DM goes to the party's account, so it is greeted by the brand's name or handle, never by a
contact's name. Once approved it shows **Copy message**, **Open Instagram chat**
(`ig.me/m/<handle>`) and **Mark as sent**.

## 6. Finding contacts

The website scan reads only the party's own site: the home page and up to three pages whose
link looks like contact, about, team, press, media, partnerships or advertise. A redirect to
another site is not followed. A party whose website is a page on a link-in-bio service or a
marketplace (beacons.ai/name, a brand page on a marketplace) has only that page and the pages
under it read, and the host's own mailboxes are never credited to the party. A social profile is
never a website.

- It obeys robots.txt, including `*` and `$` in its rules, for every page and every redirect,
  matched against the path and the query. A redirect keeps its query, and a page it never read
  (a redirect loop) is not counted as read. If robots.txt cannot be read because the server
  errors, the site is skipped.
- It keeps the addresses published on those pages. It drops careers@, support@, privacy@,
  grievance@ and similar mailboxes that are not for business proposals.
- It does not undo an address the owner obscured ("name [at] brand"), does not guess addresses,
  and reads nothing behind a login.
- Everything found is a **candidate** showing the page it came from. A person marks it verified
  or wrong.

An email address in an Instagram bio is kept the same way.

## 7. AI variations

Optional (needs `ANTHROPIC_API_KEY`; off with `OUTREACH_AI_ENABLED=0`). "Add AI variations" asks
for three more wordings.

- The model is given **only the resolved, verified variables** — never the caption, the bio or
  anything unverified.
- Each variation it returns must pass every check with no error and no warning, and must add no
  handle, link or number that was not in the facts. Variations that fail are discarded.
- A made-up **name** cannot be caught mechanically. The instructions forbid it, and the
  approver reads every message.
- A variation is a draft like any other. It still needs approval.
- Asking again adds to the earlier variations, which keep their names and places (the one picked
  stays picked); the new ones are numbered on from them. A request that fails or
  returns nothing usable leaves the earlier ones in place and says so; when the new ones only
  repeat earlier ones, it says that instead.

## 8. Background work

Two workers start with the API.

**The reader** (profiles, posts, watchlist, website scans): one tick a minute, first tick six
minutes after boot. All queue state is in the database, so a restart loses nothing. It makes at
most 120 Meta calls an hour, pauses for at least 15 minutes when Meta reports 75 % usage or a
rate limit, and writes one `api_usage` row per tick. It is on by default; `OUTREACH_DISCOVERY_ENABLED=0`
stops it. No request from the portal ever waits on Meta.

**The email sender**: one tick a minute, at most one email per tick.

## 9. Data

Nine new tables, all prefixed `outreach_`, none with a foreign key into an existing table:

| Table | Holds |
|-------|-------|
| `outreach_parties` | A brand, creator, agency, production house, management or PR agency. One per Instagram handle |
| `outreach_contacts` | A person or mailbox at a party, with where it was found |
| `outreach_campaigns` | A lead: the campaign, its evidence and its status. One per post |
| `outreach_campaign_parties` | Who took part in a campaign, in what role, verified or not |
| `outreach_messages` | Drafts, approvals, sends and replies |
| `outreach_events` | The trail of every step |
| `outreach_suppressions` | The do-not-contact list |
| `outreach_watch_handles` | The watchlist |
| `outreach_jobs` | Queued background reads |

Settings and templates live in `system_settings` under `sales.outreach`.

## 10. Screens

| Page | For |
|------|-----|
| `/outreach` | The leads, and adding one (a link, or many links pasted at once) |
| `/outreach/view?id=` | One lead: the campaign, the evidence, who took part, contacts, messages, activity, the linked client |
| `/outreach/queue` | Messages waiting for approval or to be sent; approve several at once |
| `/outreach/parties`, `/outreach/parties/view?id=` | The directory, and one party with the campaigns it was in and who it works with |
| `/outreach/watch` | The watchlist |
| `/outreach/settings` | Sender, approved claims, tone, who approves, email limits, templates, do-not-contact |

The Dashboard shows a row of Outreach counts. Reading needs the Sales role; changing needs
`sales:manage`; approving and settings need an admin unless Settings says otherwise.

## 11. Decisions made without the owner, to confirm

1. The PRD stops mid-sentence at "Message tone: conversational, professional or". The third tone
   was taken to be **formal**. Anything after that in the settings list is not built.
2. Emails are **off until a dedicated mailbox exists**.
3. **Admins approve** unless Settings is changed.
4. Discovery uses **Meta's official API only**.
5. Branded content search is built and **off** until tried on production.

## 12. Not built

- Reading replies from the mailbox. Replies are logged by hand.
- Follow-up sequences. Each message is written and approved on its own.
- Creating a Pipeline project from a lead. A lead links to a sales client; quotes start there.
- LinkedIn or any people-search source for decision-makers.
- Campaigns on platforms other than Instagram are accepted as links, but nothing reads them.
