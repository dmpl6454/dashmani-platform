// Outreach journey (sales portal /outreach) in a real browser, against a LOCAL stack:
//   API  http://localhost:4000   (dev database, seeded: packages/db prisma/seed.ts + scripts/seed-sales-role.ts)
//   web  http://localhost:3006   (npm run dev -w @dashmani/sales)
//
//   node scripts/e2e/outreach-journey.mjs [--shots <dir>]
//
// It adds a lead by link, verifies it, adds a contact, writes the PRD's message from a template,
// approves it, sends it by hand, logs a reply, drafts an Instagram DM, then walks the queue, the
// directory, the watchlist, the settings and the dashboard — at 1280 px and again at 390 px,
// where every page is measured for content cut off at the right edge.
//
// ⚠️ Never against production: it writes leads, parties and messages. No email is sent (the
// outreach mailbox is not configured locally) and nothing calls Meta.
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");

const WEB = process.env.E2E_WEB || "http://localhost:3006";
const EMAIL = process.env.E2E_EMAIL || "admin@digitalsukoon.com";
const PASSWORD = process.env.E2E_PASSWORD || "Admin@123456";
const shotsAt = process.argv.indexOf("--shots");
const SHOTS = shotsAt > 0 ? process.argv[shotsAt + 1] : null;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
if (!/^https?:\/\/(localhost|127\.0\.0\.1)[:/]/.test(WEB)) throw new Error("This journey only runs against a local stack.");

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
const errors = [];
const stamp = Date.now().toString(36).slice(-5);
const CODE = `E2E${stamp}xyz`;
const REEL = `https://www.instagram.com/someactor/reel/${CODE}/`;
const ist = new Date(Date.now() + 330 * 60_000);
const DAY = `${ist.getUTCFullYear()}-${String(ist.getUTCMonth() + 1).padStart(2, "0")}-01`;
const DAY_LABEL = `1 ${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][ist.getUTCMonth()]}`;
const BRAND = `Drools ${stamp}`;
const HANDLE = `drools${stamp}`;

async function shot(page, name) {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
}

/** Elements cut off at the right edge (the page hides horizontal overflow, so scrollWidth can't tell). */
async function overflow(page) {
  return page.evaluate(() => {
    const out = [];
    const vw = document.documentElement.clientWidth;
    for (const el of document.querySelectorAll("main *")) {
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height || r.right <= vw + 1) continue;
      // Wide tables scroll inside their own container: that is by design.
      let p = el.parentElement;
      let scroller = false;
      while (p) {
        const o = getComputedStyle(p).overflowX;
        if (o === "auto" || o === "scroll") { scroller = true; break; }
        p = p.parentElement;
      }
      if (!scroller) out.push(`${el.tagName.toLowerCase()}.${String(el.className).slice(0, 40)} → ${Math.round(r.right)}px`);
      if (out.length >= 5) break;
    }
    return out;
  });
}

const browser = await chromium.launch();
try {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  page.on("console", (m) => { if (m.type() === "error" && !/favicon|Failed to load resource/.test(m.text())) errors.push(`console: ${m.text().slice(0, 200)}`); });

  // ── Sign in ──
  // networkidle: the form must be hydrated, or the click lands before React's submit handler exists.
  await page.goto(`${WEB}/login?next=/outreach`, { waitUntil: "networkidle" });
  await page.getByLabel("Work email").fill(EMAIL);
  await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.waitForURL((u) => u.pathname.startsWith("/outreach"), { timeout: 30_000 });
  await page.getByRole("heading", { name: "Outreach", level: 1 }).waitFor({ timeout: 30_000 });
  check("signs in and lands on Outreach", true);
  check("the nav has an Outreach entry", await page.getByRole("link", { name: "Outreach", exact: true }).first().isVisible());
  await page.getByText(/No Meta account with an Instagram business account is connected|Automatic lookups are switched off/).first().waitFor({ timeout: 15_000 }).then(() => check("says honestly that Meta isn't connected here", true)).catch(() => check("says honestly that Meta isn't connected here", false));

  // ── Add a lead ──
  await page.getByRole("button", { name: "Add a lead" }).first().click();
  await page.getByLabel("Campaign link").fill("https://www.instagram.com/someactor/");
  await page.getByText(/That is a profile link/).waitFor({ timeout: 5_000 }).then(() => check("refuses a profile link while typing", true)).catch(() => check("refuses a profile link while typing", false));
  await page.getByLabel("Campaign link").fill(REEL);
  await page.getByText("From the link: @someactor").waitFor({ timeout: 5_000 }).then(() => check("reads who posted it from the link", true)).catch(() => check("reads who posted it from the link", false));
  await page.getByLabel("Brand's name").fill(BRAND);
  await page.getByLabel("Brand's Instagram handle").fill(`@${HANDLE}`);
  await page.getByLabel("Campaign date").fill(DAY);
  await page.getByLabel(/Caption/).fill(`Treat time with @${HANDLE} and @the.agency${stamp} #ad`);
  await page.getByText(/I've checked/).click();
  check("classifies while typing", await page.getByText("Likely paid campaign").first().isVisible());
  await shot(page, "01-add-lead");
  await page.getByRole("button", { name: "Add lead", exact: true }).click();
  await page.waitForURL(/\/outreach\/view\?id=/, { timeout: 20_000 });
  await page.getByRole("heading", { name: BRAND, level: 1 }).waitFor({ timeout: 20_000 });
  const leadUrl = page.url();
  check("opens the new lead", true);
  check("lists the brand, the creator and the tagged account", (await page.getByText(`@${HANDLE}`).count()) > 0 && (await page.getByText("@someactor").count()) > 0 && (await page.getByText(`@the.agency${stamp}`).count()) > 0);
  check("the tagged account is unclassified, not a fact", await page.getByText("Tagged in the caption — say what it is to use it").first().isVisible());
  check("shows the evidence", await page.getByText("Disclosure hashtag in the caption").first().isVisible());

  // The same link again is the same lead.
  await page.goto(`${WEB}/outreach`, { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "Add a lead" }).first().click();
  await page.getByLabel("Campaign link").fill(`https://instagram.com/reel/${CODE}/?igsh=zz`);
  await page.getByLabel("Brand's name").fill(BRAND);
  await page.getByRole("button", { name: "Add lead", exact: true }).click();
  await page.waitForURL(/existing=1/, { timeout: 20_000 });
  await page.getByText(/This campaign was already a lead/).waitFor({ timeout: 15_000 }).then(() => check("the same post is never a second lead", true)).catch(() => check("the same post is never a second lead", false, page.url()));
  await page.goto(leadUrl, { waitUntil: "domcontentloaded" });
  await page.getByRole("heading", { name: BRAND, level: 1 }).waitFor();

  // ── A contact ──
  const parties = page.getByRole("region", { name: "Who took part" });
  const brandRow = parties.locator("li", { hasText: `@${HANDLE}` }).first();
  await brandRow.getByRole("button", { name: "Add contact" }).click();
  await brandRow.getByLabel("Name", { exact: true }).fill("Rahul Sharma");
  await brandRow.getByLabel("Role", { exact: true }).fill("Marketing head");
  await brandRow.getByLabel("Email", { exact: true }).fill(`rahul.${stamp}@drools-e2e.test`);
  await brandRow.locator("form").getByRole("button", { name: "Add contact" }).click();
  await page.getByText(`rahul.${stamp}@drools-e2e.test`).first().waitFor({ timeout: 15_000 });
  check("adds a contact to the brand", true);

  // ── Write, approve, send by hand, log a reply ──
  await brandRow.getByRole("button", { name: "Write a message" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByText("Brand — their placement, by name and date").waitFor({ timeout: 20_000 });
  const expected = `Hi Rahul,\n\nWe saw your ${BRAND} placement on ${DAY_LABEL}. We can put that same campaign in front of 300M+ views a day across our network.\n\nHappy to talk tomorrow if useful.\n\n+91 60001 89766\nKapil`;
  const body = await dialog.getByRole("textbox", { name: "Message", exact: true }).inputValue();
  check("fills the PRD's message for this brand, date and contact", body === expected, body === expected ? "" : JSON.stringify(body).slice(0, 160));
  check("the message passes every check", await dialog.getByText("Passes every check.").isVisible());
  // A placeholder typed by hand is caught at once.
  await dialog.getByRole("textbox", { name: "Message", exact: true }).fill("Hi {contact_name},\n\nHope you are doing well.\n\nKapil");
  check("catches an unfilled placeholder and a generic opener while typing", (await dialog.getByText(/was never filled in/).isVisible()) && (await dialog.getByText(/It opens with/).isVisible()));
  await dialog.getByRole("button", { name: /Brand — their placement, by name and date/ }).click();
  await shot(page, "02-composer");
  await dialog.getByRole("button", { name: "Save draft" }).click();
  await dialog.waitFor({ state: "hidden", timeout: 20_000 });
  const card = page.getByRole("article").first();
  await card.getByText("Draft").waitFor({ timeout: 15_000 });
  check("saves a draft — nothing is sent", true);
  await card.getByRole("button", { name: "Approve" }).click();
  await card.getByText("Approved", { exact: true }).waitFor({ timeout: 15_000 });
  check("an admin approves it", true);
  check("without the outreach mailbox it is sent by hand", await card.getByText(/Email sending isn't set up here/).isVisible());
  await card.getByRole("button", { name: "Mark as sent" }).click();
  await card.getByText(/Sent .* by .* \(by hand\)/).waitFor({ timeout: 15_000 });
  const statusIs = (v) => page.waitForFunction((want) => document.querySelector('select[aria-label="Lead status"]')?.value === want, v, { timeout: 10_000 }).then(() => true).catch(() => false);
  check("marking it sent moves the lead to Contacted", await statusIs("contacted"));
  await card.getByRole("button", { name: "Log a reply" }).click();
  await card.getByLabel("What they said").fill("Sounds interesting, send a deck.");
  await card.getByRole("button", { name: "Log reply" }).click();
  await card.getByText(/Reply logged/).first().waitFor({ timeout: 15_000 });
  check("a logged reply moves the lead to Replied", await statusIs("replied"));

  // ── An Instagram DM is a draft a person sends ──
  await brandRow.getByRole("button", { name: "Write a message" }).click();
  await dialog.getByLabel("Channel").selectOption("instagram_dm");
  await dialog.getByText("Brand — their placement, by name and date").waitFor({ timeout: 20_000 });
  // The email wording stays on screen until the DM variations arrive: wait for the DM's own text.
  await page.waitForFunction((want) => document.querySelector('[role="dialog"] textarea')?.value.startsWith(want), `Hi ${BRAND} Team,`, { timeout: 15_000 }).catch(() => {});
  const dm = await dialog.getByRole("textbox", { name: "Message", exact: true }).inputValue();
  check("the DM greets the brand by its verified name", dm.startsWith(`Hi ${BRAND} Team,`), dm.slice(0, 60));
  await dialog.getByRole("button", { name: "Save draft" }).click();
  await dialog.waitFor({ state: "hidden", timeout: 20_000 });
  const dmCard = page.getByRole("article", { name: /Instagram DM/ }).first();
  await dmCard.getByRole("button", { name: "Approve" }).click();
  await dmCard.getByRole("link", { name: /Open Instagram chat/ }).waitFor({ timeout: 15_000 });
  check("an approved DM offers Copy and Instagram's own chat link", (await dmCard.getByRole("link", { name: /Open Instagram chat/ }).getAttribute("href")) === `https://ig.me/m/${HANDLE}`);
  await shot(page, "03-lead");

  // ── Verifying a tagged account ──
  const tagged = parties.locator("li", { hasText: `@the.agency${stamp}` }).first();
  check("a tagged account reads 'Not classified', never a guessed kind", (await tagged.getByText("Not classified", { exact: true }).count()) === 1 && (await tagged.getByText("Brand ·").count()) === 0);
  await tagged.getByRole("combobox").first().selectOption("agency");
  await tagged.getByText(/Verified part of this campaign|Not verified yet/).first().waitFor({ timeout: 15_000 }).catch(() => {});
  await tagged.getByText("Agency", { exact: true }).first().waitFor({ timeout: 10_000 }).catch(() => {});
  check("a person says what a tagged account is, and it becomes usable", (await tagged.getByText(/Verified part of this campaign|Not verified yet/).count()) > 0 && (await tagged.getByText("Not classified", { exact: true }).count()) === 0);

  // ── Queue, parties, watchlist, settings, dashboard ──
  await page.goto(`${WEB}/outreach/queue`, { waitUntil: "domcontentloaded" });
  await page.getByRole("heading", { name: "Outreach queue" }).waitFor();
  await page.getByRole("tab", { name: /Approved/ }).click();
  await page.getByRole("article").first().waitFor({ timeout: 15_000 });
  check("the queue lists the approved DM waiting to be sent", (await page.getByRole("article").count()) >= 1);
  await shot(page, "04-queue");

  await page.goto(`${WEB}/outreach/parties`, { waitUntil: "domcontentloaded" });
  await page.getByRole("link", { name: BRAND }).first().waitFor({ timeout: 15_000 });
  await page.getByRole("tab", { name: "Agency", exact: true }).click();
  await page.getByRole("link", { name: `@the.agency${stamp}` }).first().waitFor({ timeout: 15_000 }).then(() => check("the directory lists it under what it was classified as", true)).catch(() => check("the directory lists it under what it was classified as", false));
  await page.getByRole("tab", { name: "All", exact: true }).click();
  await page.getByRole("link", { name: BRAND }).first().click();
  await page.waitForURL(/parties\/view\?id=/);
  await page.getByRole("heading", { name: "Works with" }).waitFor({ timeout: 15_000 });
  check("a party's page shows who it works with", (await page.getByText(/campaign together|campaigns together/).count()) >= 1);
  await shot(page, "05-party");

  await page.goto(`${WEB}/outreach/watch`, { waitUntil: "domcontentloaded" });
  await page.getByLabel("Instagram handle or profile link").fill(`https://www.instagram.com/Watch${stamp}/`);
  await page.getByRole("button", { name: "Watch", exact: true }).click();
  await page.getByText(`@watch${stamp}`).first().waitFor({ timeout: 15_000 });
  check("adds an account to the watchlist from its profile link", true);
  await shot(page, "06-watch");

  await page.goto(`${WEB}/outreach/settings`, { waitUntil: "domcontentloaded" });
  await page.getByRole("heading", { name: "Outreach settings" }).waitFor();
  await page.getByRole("button", { name: /Brand — their placement, by name and date/ }).click();
  await page.getByText("Preview — the Drools example").first().waitFor({ timeout: 10_000 });
  check("a template previews on the Drools example", await page.getByText(/We saw your Drools placement on 19 Nov\./).first().isVisible());
  const bodyBox = page.locator("textarea").first();
  const original = await bodyBox.inputValue();
  await bodyBox.fill(`${original}\n{not_a_variable}`);
  check("an unknown variable blocks saving", (await page.getByText("{not_a_variable} is not a variable.").first().isVisible()) && (await page.getByRole("button", { name: "Save changes" }).isDisabled()));
  await bodyBox.fill(original);
  await page.getByLabel("Per day").fill("25");
  await page.getByRole("button", { name: "Save changes" }).click();
  await page.getByText("Saved.", { exact: true }).waitFor({ timeout: 15_000 });
  check("an admin saves the settings", true);
  await page.getByLabel("Per day").fill("30");
  await page.getByRole("button", { name: "Save changes" }).click();
  await page.getByText("Saved.", { exact: true }).waitFor({ timeout: 15_000 });
  await shot(page, "07-settings");

  await page.goto(`${WEB}/dashboard`, { waitUntil: "domcontentloaded" });
  await page.getByRole("heading", { name: "Outreach", exact: true }).waitFor({ timeout: 20_000 }).then(() => check("the Dashboard shows the Outreach row", true)).catch(() => check("the Dashboard shows the Outreach row", false));

  await page.goto(`${WEB}/outreach`, { waitUntil: "domcontentloaded" });
  await page.getByRole("link", { name: BRAND }).first().waitFor({ timeout: 15_000 });
  check("the lead is on the list with its evidence and status", (await page.getByText("Likely paid campaign").count()) >= 1 && (await page.getByText("Replied").count()) >= 1);
  await shot(page, "08-leads");

  // ── The brand goes on the do-not-contact list after its DM was approved ──
  // A DM has no sender to re-check it: the card itself must stop offering to send it.
  await page.goto(`${WEB}/outreach/settings`, { waitUntil: "domcontentloaded" });
  await page.getByRole("heading", { name: "Do-not-contact list" }).waitFor({ timeout: 15_000 });
  // (A label wrapping a <select> is named with the chosen option too — "What Email address" — so look inside the section.)
  const dnc = page.locator('section[aria-labelledby="set-dnc"]');
  await dnc.locator("select").first().selectOption("handle");
  await dnc.getByPlaceholder("@handle").fill(`@${HANDLE}`);
  await dnc.getByLabel("Why (optional)").fill("E2E: asked by email");
  await dnc.getByRole("button", { name: "Add", exact: true }).click();
  await dnc.getByText(`@${HANDLE}`, { exact: true }).first().waitFor({ timeout: 15_000 });
  await page.goto(leadUrl, { waitUntil: "domcontentloaded" });
  const stopped = page.getByRole("article", { name: /Instagram DM/ }).first();
  await stopped.getByText(/This can't go out any more/).waitFor({ timeout: 15_000 }).catch(() => {});
  check(
    "an approved DM to someone now on the do-not-contact list can't be copied or opened, only taken back",
    (await stopped.getByText(/This can't go out any more/).count()) === 1 &&
      (await stopped.getByRole("button", { name: "Copy message" }).count()) === 0 &&
      (await stopped.getByRole("link", { name: /Open Instagram chat/ }).count()) === 0 &&
      (await stopped.getByRole("button", { name: "Take back approval" }).count()) === 1,
  );

  // ── A phone ──
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, storageState: await ctx.storageState() });
  const p = await phone.newPage();
  p.on("pageerror", (e) => errors.push(`pageerror(390): ${e.message}`));
  const pages = [["/outreach", "Outreach"], [leadUrl.replace(WEB, ""), BRAND], ["/outreach/queue", "Outreach queue"], ["/outreach/parties", "Parties"], ["/outreach/watch", "Watchlist"], ["/outreach/settings", "Outreach settings"]];
  for (const [path, heading] of pages) {
    await p.goto(`${WEB}${path}`, { waitUntil: "domcontentloaded" });
    await p.getByRole("heading", { name: heading, level: 1 }).waitFor({ timeout: 20_000 });
    await p.waitForTimeout(800);
    const cut = await overflow(p);
    check(`390 px: nothing is cut off on ${path.split("?")[0]}`, cut.length === 0, cut.join("; "));
    if (SHOTS) await p.screenshot({ path: `${SHOTS}/390-${path.split("?")[0].replace(/\W+/g, "-")}.png`, fullPage: true });
  }
  await p.goto(leadUrl, { waitUntil: "domcontentloaded" });
  await p.getByRole("button", { name: "Write a message" }).first().click();
  await p.getByRole("dialog").getByRole("heading", { name: "Variations" }).waitFor({ timeout: 20_000 });
  await p.waitForTimeout(800);
  const dialogCut = await p.evaluate(() => {
    const d = document.querySelector('[role="dialog"]');
    const vw = document.documentElement.clientWidth;
    return d ? [...d.querySelectorAll("*")].filter((el) => { const r = el.getBoundingClientRect(); return r.width && r.right > vw + 1; }).length : -1;
  });
  check("390 px: the message editor fits the screen", dialogCut === 0, `${dialogCut} element(s) past the edge`);
  if (SHOTS) await p.screenshot({ path: `${SHOTS}/390-composer.png` });
  await phone.close();

  check("no page error and no console error", errors.length === 0, errors.slice(0, 3).join(" | "));
} finally {
  await browser.close();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length} of ${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
