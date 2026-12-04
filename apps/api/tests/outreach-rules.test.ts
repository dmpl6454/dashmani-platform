/**
 * Outreach — the pure rules shared by the API and the sales portal: handles and links, the
 * campaign classifier, the message personalisation engine and its checks.
 * Spec: docs/superpowers/specs/2026-12-02-sales-outreach-design.md (the PRD's twelve rules).
 */
import { describe, it, expect } from "vitest";
import { outreach as O, outreachValidators as V } from "@dashmani/shared";

const SETTINGS = O.DEFAULT_OUTREACH_SETTINGS;
const TODAY = "2026-12-02";

const brand = (over: Partial<O.PartyFacts> = {}): O.PartyFacts => ({ kind: "brand", name: "Drools", nameVerified: true, handle: "droolsindia", linkVerified: true, ...over });
const facts = (over: Partial<O.OutreachFacts> = {}): O.OutreachFacts => ({
  recipient: { kind: "brand", name: "Drools", nameVerified: true, handle: "droolsindia", contactName: null },
  brand: brand(),
  celebrity: null,
  agency: null,
  production: null,
  campaign: { date: "2026-11-19", name: null, url: "https://www.instagram.com/reel/ABC123xyz/", product: null },
  sender: { name: SETTINGS.senderName, phone: SETTINGS.senderPhone },
  networkReach: SETTINGS.networkReach,
  today: TODAY,
  ...over,
});
const tpl = (key: string) => SETTINGS.templates.find((t) => t.key === key)!;
const ctx = (parties: O.LintParty[] = []): O.LintContext => ({ approvedClaims: SETTINGS.approvedClaims, senderName: SETTINGS.senderName, parties });

describe("outreach: handles and links", () => {
  it("reads a handle from @name, a bare name or a profile link, and refuses a post link", () => {
    expect(O.normalizeIgHandle("@DroolsIndia")).toBe("droolsindia");
    expect(O.normalizeIgHandle("droolsindia.")).toBe("droolsindia");
    expect(O.normalizeIgHandle("https://www.instagram.com/droolsindia/?igsh=abc")).toBe("droolsindia");
    expect(O.normalizeIgHandle("instagram.com/drools.india_")).toBe("drools.india_");
    expect(O.normalizeIgHandle("https://www.instagram.com/droolsindia/reel/ABC123xyz/")).toBeNull();
    expect(O.normalizeIgHandle("https://www.instagram.com/reel/ABC123xyz/")).toBeNull();
    expect(O.normalizeIgHandle("not a handle!")).toBeNull();
    expect(O.normalizeIgHandle("https://evil.example/droolsindia")).toBeNull();
    expect(O.normalizeIgHandle("explore")).toBeNull();
  });

  it("finds tagged accounts and never reads an email address as a tag", () => {
    const caption = "Loving my new bowl from @DroolsIndia! Shot by @the.studio. Write to hello@brand.com #ad @droolsindia";
    expect(O.extractMentions(caption)).toEqual(["droolsindia", "the.studio"]);
    expect(O.extractMentions(caption, ["the.studio"])).toEqual(["droolsindia"]);
    expect(O.extractHashtags("#Ad #PaidPartnership with x #ad")).toEqual(["ad", "paidpartnership"]);
  });

  it("parses campaign links and gives one key per post", () => {
    const a = O.parseCampaignUrl("https://www.instagram.com/someactor/reel/ABC123xyz/?igsh=tok");
    expect(a).toMatchObject({ ok: true, platform: "instagram", postKey: "ig:ABC123xyz", ownerHandle: "someactor" });
    const b = O.parseCampaignUrl("instagram.com/p/ABC123xyz");
    expect(b.postKey).toBe("ig:ABC123xyz");
    expect(b.ownerHandle).toBeNull();
    expect(O.parseCampaignUrl("https://www.instagram.com/droolsindia/").ok).toBe(false);
    expect(O.parseCampaignUrl("https://www.instagram.com/droolsindia/").reason).toMatch(/profile link/);
    expect(O.parseCampaignUrl("https://youtu.be/dQw4w9WgXcQ")).toMatchObject({ ok: true, platform: "youtube", postKey: "yt:dQw4w9WgXcQ" });
    const press = O.parseCampaignUrl("https://www.Example.com/press/drools-campaign/?utm_source=x");
    expect(press).toMatchObject({ ok: true, platform: "other", postKey: "web:example.com/press/drools-campaign" });
    expect(O.parseCampaignUrl("javascript:alert(1)").ok).toBe(false);
    expect(O.parseCampaignUrl("").ok).toBe(false);
  });

  it("accepts a website, and refuses a social profile or credentials in the address", () => {
    expect(O.normalizeWebsite("drools.com")).toBe("https://drools.com");
    expect(O.normalizeWebsite("https://www.drools.com/in/")).toBe("https://www.drools.com/in");
    expect(O.normalizeWebsite("https://instagram.com/droolsindia")).toBeNull();
    for (const social of ["https://www.linkedin.com/company/drools", "in.linkedin.com/company/drools", "https://m.facebook.com/drools", "tiktok.com/@drools", "https://youtu.be/abc", "https://in.pinterest.com/drools"]) {
      expect(O.normalizeWebsite(social), social).toBeNull();
    }
    expect(O.normalizeWebsite("https://user:pw@drools.com")).toBeNull();
    expect(O.normalizeWebsite("ftp://drools.com")).toBeNull();
    expect(O.isAdLibraryUrl("https://www.facebook.com/ads/library/?id=123")).toBe(true);
    expect(O.isAdLibraryUrl("https://www.facebook.com/droolsindia")).toBe(false);
  });
});

describe("outreach: campaign classifier", () => {
  it("a disclosure tag with a tagged brand is a likely paid campaign, with the evidence it used", () => {
    const r = O.classifyCampaign({ caption: "Treat time with @droolsindia 🐶 #ad #DogsOfInstagram", ownerHandle: "someactor" });
    expect(r.classification).toBe("likely_paid");
    expect(r.confidence).toBeGreaterThanOrEqual(70);
    expect(r.mentions).toEqual(["droolsindia"]);
    expect(r.evidence.map((e) => e.detail)).toEqual(expect.arrayContaining(["#ad", "@droolsindia"]));
  });

  it("a caption can never CONFIRM: only Meta's label, its branded content list or the Ad Library can", () => {
    const caption = "Paid partnership with @droolsindia #sponsored #ad";
    expect(O.classifyCampaign({ caption }).classification).toBe("likely_paid");
    expect(O.classifyCampaign({ caption, paidLabelSeen: true })).toMatchObject({ classification: "confirmed_partnership", confidence: 95 });
    expect(O.classifyCampaign({ caption: null, brandedContent: { partners: ["Drools"] } })).toMatchObject({ classification: "confirmed_partnership", confidence: 98 });
    const ad = O.classifyCampaign({ caption: null, adLibraryUrl: "https://www.facebook.com/ads/library/?id=1" });
    expect(ad.classification).toBe("confirmed_ad");
    expect(ad.evidence[0]).toMatchObject({ kind: "ad_library", url: "https://www.facebook.com/ads/library/?id=1" });
  });

  it("a tag without any disclosure is an organic mention; nothing to go on is insufficient", () => {
    expect(O.classifyCampaign({ caption: "Dinner at @thebombaycanteen was lovely" }).classification).toBe("organic");
    expect(O.classifyCampaign({ caption: "Sunday." }).classification).toBe("insufficient");
    expect(O.classifyCampaign({ caption: null }).classification).toBe("insufficient");
  });

  it("the post's own author is not a tagged brand, and words match whole", () => {
    expect(O.classifyCampaign({ caption: "New drop from @myownbrand", ownerHandle: "myownbrand" }).classification).toBe("insufficient");
    // "gifted" inside another word, "ad" inside "bad": no signal.
    expect(O.classifyCampaign({ caption: "So #bad at this" }).classification).toBe("insufficient");
    // "% off" still matches after a digit.
    const promo = O.classifyCampaign({ caption: "Get 20% off with @brand, use code ACT20, link in bio #collab" });
    expect(promo.classification).toBe("likely_paid");
    expect(promo.evidence.some((e) => e.detail === "% off")).toBe(true);
  });
});

describe("outreach: classifier wording", () => {
  it("a negation a few words back, or a contraction, still turns the phrase around", () => {
    for (const caption of ["Not a paid partnership! Just obsessed with @drools", "This is NOT a paid partnership, I just love @drools", "This wasn't sponsored by anyone, just love @drools", "Not at all sponsored by @drools, bought it myself"]) {
      expect(O.classifyCampaign({ caption }).classification).not.toBe("likely_paid");
    }
    expect(O.classifyCampaign({ caption: "A paid partnership with @drools" }).classification).toBe("likely_paid");
  });

  it("“not just” and “not only” confirm the partnership, they don't deny it", () => {
    for (const caption of [
      "Not just a collaboration with @droolsindia, it's family 💛",
      "This is not just a paid partnership with @droolsindia, it's a promise",
      "Not just sponsored by @droolsindia — we genuinely love them!",
      "This isn't just a collab with @droolsindia",
      "Not only a brand ambassador, part of the @droolsindia family now",
    ]) {
      expect(O.classifyCampaign({ caption }).classification).toBe("likely_paid");
    }
    expect(O.classifyCampaign({ caption: "Not even a paid partnership with @droolsindia, I just love them" }).classification).not.toBe("likely_paid");
  });

  it("a negated or casual phrase is not a paid signal", () => {
    expect(O.classifyCampaign({ caption: "Not sponsored by anyone, I just love this chai" }).classification).not.toBe("likely_paid");
    expect(O.classifyCampaign({ caption: "Non-sponsored by choice. Morning chai." }).classification).not.toBe("likely_paid");
    expect(O.classifyCampaign({ caption: "Morning run, powered by coffee" }).classification).not.toBe("likely_paid");
    expect(O.classifyCampaign({ caption: "Powered by @drools, our new range" }).classification).toBe("likely_paid");
    expect(O.classifyCampaign({ caption: "Sponsored by @drools" }).classification).toBe("likely_paid");
  });
});

describe("outreach: personalisation", () => {
  it("renders the PRD's own example for Drools, word for word", () => {
    const vars = O.resolveVariables(facts({ recipient: { kind: "brand", name: null, nameVerified: false, handle: null, contactName: null } }));
    const r = O.renderTemplate(tpl("brand-placement"), vars);
    expect(r.missing).toEqual([]);
    expect(r.body).toBe("Hi,\n\nWe saw your Drools placement on 19 Nov. We can put that same campaign in front of 300M+ views a day across our network.\n\nHappy to talk tomorrow if useful.\n\n+91 60001 89766\nKapil");
    expect(r.subject).toBe("Your Drools placement on 19 Nov");
  });

  it("greets by contact, by verified name, by handle, or plainly — never with an unverified name", () => {
    const g = (r: Partial<O.OutreachFacts["recipient"]>) => O.greetingFor({ kind: "brand", name: "Drools", nameVerified: true, handle: "droolsindia", contactName: null, ...r });
    expect(g({ contactName: "Rahul Sharma" })).toBe("Hi Rahul,");
    expect(g({})).toBe("Hi Drools Team,");
    expect(g({ nameVerified: false })).toBe("Hi Team @droolsindia,");
    expect(g({ nameVerified: false, handle: null })).toBe("Hi,");
    expect(g({ kind: "agency", name: "Agency One", handle: "agencyhandle" })).toBe("Hi Agency One Team,");
    expect(g({ kind: "agency", nameVerified: false, handle: "agencyhandle" })).toBe("Hi @agencyhandle Team,");
    expect(g({ kind: "creator", name: "Asha Rao" })).toBe("Hi Asha,");
    expect(g({ kind: "creator", nameVerified: false })).toBe("Hi,");
    expect(g({ name: "Drools Team" })).toBe("Hi Drools Team,");
  });

  it("a name resolves only once verified; the handle stands in (rules 1 and 2)", () => {
    const v = O.resolveVariables(facts({ brand: brand({ nameVerified: false }) }));
    expect(v.brand_name.value).toBeNull();
    expect(v.brand_name.why).toMatch(/name isn't verified/);
    expect(v.brand_handle.value).toBe("@droolsindia");
    expect(v.brand_ref.value).toBe("@droolsindia");
    expect(O.resolveVariables(facts()).brand_ref.value).toBe("Drools");
  });

  it("nothing about a party resolves until its link to the campaign is verified (rules 4 and 8)", () => {
    const celebrity: O.PartyFacts = { kind: "creator", name: "Asha Rao", nameVerified: true, handle: "asharao", linkVerified: false };
    const v = O.resolveVariables(facts({ celebrity }));
    expect(v.celebrity_name.value).toBeNull();
    expect(v.celebrity_handle.value).toBeNull();
    expect(v.celebrity_ref.value).toBeNull();
    expect(v.celebrity_handle.why).toMatch(/link to this campaign isn't verified/);
    const ok = O.resolveVariables(facts({ celebrity: { ...celebrity, linkVerified: true } }));
    expect(ok.celebrity_handle.value).toBe("@asharao");
    expect(ok.celebrity_name.value).toBe("Asha Rao");
    expect(O.resolveVariables(facts()).celebrity_ref.why).toMatch(/No celebrity is linked/);
  });

  it("prints the year only for a campaign from another year", () => {
    expect(O.formatCampaignDate("2026-11-19", TODAY)).toBe("19 Nov");
    expect(O.formatCampaignDate("2025-11-19", TODAY)).toBe("19 Nov 2025");
    expect(O.formatCampaignDate("19 Nov", TODAY)).toBeNull();
    expect(O.resolveVariables(facts({ campaign: { date: null, name: null, url: null, product: null } })).campaign_date.why).toMatch(/date isn't known/);
  });

  it("offers only templates whose every variable resolves, most specific first, and says what the others need", () => {
    const full = O.chooseTemplates(SETTINGS.templates, "brand", "email", O.resolveVariables(facts()), "conversational");
    expect(full.usable[0].template.key).toBe("brand-placement");
    expect(full.usable.map((u) => u.template.key)).toContain("brand-campaign");
    // No verified celebrity → the "celebrity campaign" wording is not offered.
    expect(full.usable.map((u) => u.template.key)).not.toContain("brand-celebrity-campaign");
    expect(full.unusable.find((u) => u.template.key === "brand-celebrity-campaign")?.missing).toEqual(["celebrity_ref"]);

    const handleOnly = O.chooseTemplates(SETTINGS.templates, "brand", "instagram_dm", O.resolveVariables(facts({ brand: brand({ nameVerified: false }), recipient: { kind: "brand", name: null, nameVerified: false, handle: "droolsindia", contactName: null }, campaign: { date: null, name: null, url: null, product: null } })));
    expect(handleOnly.usable.map((u) => u.template.key)).toEqual(["brand-campaign"]);
    expect(handleOnly.usable[0].body.startsWith("Hi Team @droolsindia,")).toBe(true);
    expect(handleOnly.unusable.find((u) => u.template.key === "brand-placement")?.why.join(" ")).toMatch(/name isn't verified|date isn't known/);
    // A rendered template never carries a placeholder.
    for (const u of [...full.usable, ...handleOnly.usable]) expect(O.unresolvedPlaceholder(`${u.subject}\n${u.body}`)).toBeNull();
  });

  it("the celebrity and agency templates name the brand and celebrity only from verified links", () => {
    const celebrity: O.PartyFacts = { kind: "creator", name: null, nameVerified: false, handle: "celebrityhandle", linkVerified: true };
    const f = facts({ recipient: { kind: "management", name: null, nameVerified: false, handle: null, contactName: null }, celebrity });
    const c = O.chooseTemplates(SETTINGS.templates, "celebrity", "email", O.resolveVariables(f));
    expect(c.usable[0].template.key).toBe("celebrity-collab");
    expect(c.usable[0].body).toContain("We noticed the recent collaboration between @droolsindia and @celebrityhandle.");
    const unverified = O.chooseTemplates(SETTINGS.templates, "celebrity", "email", O.resolveVariables({ ...f, brand: brand({ linkVerified: false }) }));
    expect(unverified.usable.map((u) => u.template.key)).toEqual(["celebrity-brand-work"]);
    const agency = O.chooseTemplates(SETTINGS.templates, "agency", "email", O.resolveVariables(facts({ recipient: { kind: "agency", name: null, nameVerified: false, handle: "agencyhandle", contactName: null } })));
    expect(agency.usable[0].body).toBe("Hi @agencyhandle Team,\n\nWe came across the recent campaign you executed for Drools. We can extend the campaign's reach through our entertainment and celebrity-focused digital network.\n\nHappy to explore a collaboration.\n\nKapil\n+91 60001 89766");
  });

  it("turns an edited message back into a template (rule 12)", () => {
    const vars = O.resolveVariables(facts());
    const r = O.renderTemplate(tpl("brand-placement"), vars);
    expect(O.templatize(r.body, vars)).toBe(tpl("brand-placement").body.replace("{network_reach}", "{network_reach}"));
    expect(O.tokensIn(O.templatize("Hi Drools Team,\n\nLoved the Drools film with @droolsindia.\n\nKapil", vars))).toEqual(["greeting", "brand_name", "brand_handle", "sender_name"]);
  });
});

describe("outreach: message checks", () => {
  const good = { channel: "email" as const, subject: "Your Drools placement on 19 Nov", body: O.renderTemplate(tpl("brand-placement"), O.resolveVariables(facts())).body };
  const parties: O.LintParty[] = [{ name: "Drools", nameVerified: true, handle: "droolsindia", linkVerified: true, isRecipient: true }];

  it("a rendered default template passes clean", () => {
    expect(O.lintMessage(good, ctx(parties))).toEqual({ errors: [], warnings: [] });
  });

  it("an unresolved placeholder is an error, in any of its shapes (rule 9)", () => {
    for (const body of ["Hi {brand_name} Team,\n\nKapil", "Hi {{name}},\n\nKapil", "Hi [Brand Name],\n\nKapil", "Hi <brand name>,\n\nKapil"]) {
      expect(O.lintMessage({ ...good, body }, ctx(parties)).errors.map((e) => e.code)).toContain("UNRESOLVED");
    }
    expect(O.lintMessage({ ...good, subject: "About {campaign_name}" }, ctx(parties)).errors.map((e) => e.code)).toContain("UNRESOLVED");
  });

  it("an email needs a one-line subject, a DM fits Instagram's limit, and nothing is empty", () => {
    expect(O.lintMessage({ ...good, subject: "" }, ctx(parties)).errors.map((e) => e.code)).toEqual(["NO_SUBJECT"]);
    expect(O.lintMessage({ ...good, subject: "a\nb" }, ctx(parties)).errors.map((e) => e.code)).toContain("SUBJECT_MULTILINE");
    expect(O.lintMessage({ channel: "instagram_dm", body: "x".repeat(1001) }, ctx(parties)).errors.map((e) => e.code)).toContain("TOO_LONG");
    expect(O.lintMessage({ channel: "instagram_dm", body: "  " }, ctx(parties)).errors.map((e) => e.code)).toContain("EMPTY");
    expect(O.lintMessage({ channel: "instagram_dm", subject: null, body: good.body }, ctx(parties)).errors).toEqual([]);
  });

  it("a generic opener, an unapproved claim, a long message and a missing sign-off are warnings", () => {
    const opener = O.lintMessage({ ...good, body: `Hi,\n\nHope you are doing well. ${good.body}` }, ctx(parties));
    expect(opener.warnings.map((w) => w.code)).toContain("GENERIC_OPENER");
    const claim = O.lintMessage({ ...good, body: good.body.replace("300M+ views a day", "500M views a day") }, ctx(parties));
    expect(claim.warnings.map((w) => w.code)).toEqual(["UNAPPROVED_CLAIM"]);
    expect(claim.warnings[0].message).toContain("500M views");
    expect(O.lintMessage({ ...good, body: good.body.replace("300M+ views a day", "300M+ views") }, ctx(parties)).warnings).toEqual([]);
    expect(O.lintMessage({ ...good, body: `${"word ".repeat(140)}\n\nKapil` }, ctx(parties)).warnings.map((w) => w.code)).toContain("LONG");
    expect(O.lintMessage({ ...good, body: "Hi Drools Team,\n\nWe saw your placement." }, ctx(parties)).warnings.map((w) => w.code)).toContain("NO_SIGNATURE");
    expect(O.claimsIn("We reach 2 people and 25,000 followers, 1 million views, 3 crore users.")).toEqual(["25,000 followers", "1 million views", "3 crore users"]);
  });

  it("a claim counts as approved only when it is one, not when it hides inside a bigger number", () => {
    const approved = ["250 million followers", "210 million views a month", "2.5 million views", "300M+ views a day"];
    expect(O.unapprovedClaims("We delivered 50 million followers for a brand", approved)).toEqual(["50 million followers"]);
    expect(O.unapprovedClaims("We drove 10 million views", approved)).toEqual(["10 million views"]);
    expect(O.unapprovedClaims("Our pages get 5 million views", approved)).toEqual(["5 million views"]);
    expect(O.unapprovedClaims("Our pages get 0M+ views", approved)).toEqual(["0M+ views"]);
    expect(O.unapprovedClaims("Our network has 250 million followers and 300M+ views a day", approved)).toEqual([]);
    expect(O.unapprovedClaims("We get 210 million views a month", approved)).toEqual([]);
  });

  it("a link to another post is an error; the campaign's own post, in any form, is fine", () => {
    const withLink = (body: string) => O.lintMessage({ ...good, body }, { ...ctx(parties), campaignUrl: "https://www.instagram.com/reel/ABC123xyz/" });
    expect(withLink(`${good.body}\n\nhttps://www.instagram.com/p/OTHER00001/`).errors.map((e) => e.code)).toEqual(["OTHER_POST"]);
    expect(withLink(`${good.body}\n\nwww.instagram.com/someone/reel/OTHER00001`).errors.map((e) => e.code)).toEqual(["OTHER_POST"]);
    expect(withLink(`${good.body}\n\nhttps://www.instagram.com/reel/ABC123xyz/?igsh=abc`).errors).toEqual([]);
    // Our own website and a profile link are not posts.
    expect(withLink(`${good.body}\n\nhttps://digitalsukoon.com and https://www.instagram.com/droolsindia/`).errors).toEqual([]);
  });

  it("a DM greets the account, never one of the party's contacts by name", () => {
    const withContacts = { ...ctx(parties), contactNames: ["Rahul Sharma"] };
    const dm = (body: string) => O.lintMessage({ channel: "instagram_dm", body }, withContacts);
    expect(dm("Hi Rahul,\n\nWe saw your Drools placement.\n\nKapil").errors.map((e) => e.code)).toEqual(["DM_GREETS_CONTACT"]);
    expect(dm("Hi Drools Team,\n\nWe saw your Drools placement.\n\nKapil").errors).toEqual([]);
    // Named later in the text is not a greeting.
    expect(dm("Hi Drools Team,\n\nRahul from your team asked us to write.\n\nKapil").errors).toEqual([]);
    // The same opening in an email to Rahul is right.
    expect(O.lintMessage({ ...good, body: "Hi Rahul,\n\nWe saw your Drools placement.\n\nKapil" }, withContacts).errors).toEqual([]);
  });

  it("any unfilled {…} and a bracketed placeholder with punctuation is caught (rule 9)", () => {
    for (const body of ["We saw your {brand-name} placement.\n\nKapil", "Hi {{brand.name}},\n\nKapil", "Hi [Recipient's Name],\n\nKapil", "About [brand name/handle]\n\nKapil", "Hi <first-name>,\n\nKapil"]) {
      expect(O.lintMessage({ ...good, body }, ctx(parties)).errors.map((e) => e.code)).toContain("UNRESOLVED");
    }
    const typo = { ...tpl("brand-placement"), subject: "Your {brand-name} placement", body: "We saw your {brand-name} placement on {campaign_date}." };
    expect(O.templateProblems(typo)).toContain("{brand-name} is not a variable.");
  });

  it("claims with a word in between, a different time frame, two-letter names and bare post links are caught", () => {
    expect(O.claimsIn("We reach 10M monthly views and 50 crore+ monthly viewers")).toEqual(["10M monthly views", "50 crore+ monthly viewers"]);
    expect(O.unapprovedClaims("Our pages get 300M+ views an hour", ["300M+ views a day"])).toEqual(["300M+ views an hour"]);
    expect(O.unapprovedClaims("Our pages get 300M+ views every day", ["300M+ views a day"])).toEqual([]);
    // A year is not a claim.
    expect(O.claimsIn("In 2026 our followers grew")).toEqual([]);
    const short: O.LintParty[] = [...parties, { name: "LG", nameVerified: false, handle: "lgindia", linkVerified: true }];
    expect(O.lintMessage({ ...good, body: `${good.body}\n\nP.S. LG loved it.` }, ctx(short)).errors.map((e) => e.code)).toEqual(["UNVERIFIED_NAME"]);
    expect(O.lintMessage({ ...good, body: `${good.body}\n\nP.S. We are LGBT-friendly.` }, ctx(short)).errors).toEqual([]);
    const withLink = (body: string) => O.lintMessage({ ...good, body }, { ...ctx(parties), campaignUrl: "https://www.instagram.com/reel/ABC123xyz/" });
    expect(withLink(`${good.body}\n\nsee instagram.com/reel/ZZZ999ZZZ`).errors.map((e) => e.code)).toEqual(["OTHER_POST"]);
  });

  it("the greeting skips honorifics, and never greets an initial", () => {
    const g = (contactName: string) => O.greetingFor({ ...facts().recipient, contactName });
    expect(g("Mr. Rahul Sharma")).toBe("Hi Rahul,");
    expect(g("Dr Priya")).toBe("Hi Priya,");
    expect(g("Shri Amit Kumar")).toBe("Hi Amit,");
    expect(g("R. K. Singh")).toBe("Hi R. K. Singh,");
    expect(g("Mr.")).not.toBe("Hi ,");
  });

  it("a DM's greeting is what is checked: not the rest of a one-line DM, and never the sender's own name", () => {
    const dm = (body: string, contactNames: string[]) => O.lintMessage({ channel: "instagram_dm", body }, { ...ctx(parties), contactNames }).errors.map((e) => e.code);
    expect(dm(`Hi Drools Team, happy to help amplify your 19 Nov placement across our network. ${SETTINGS.senderName}`, ["Happy Singh"])).toEqual([]);
    expect(dm(`Hi Drools Team! Rahul from your team asked us to write. ${SETTINGS.senderName}`, ["Rahul Sharma"])).toEqual([]);
    expect(dm(`Hi ${SETTINGS.senderName.split(" ")[0]} here from Digital Sukoon, loved your Drools placement.`, [`${SETTINGS.senderName.split(" ")[0]} Arora`])).toEqual([]);
    expect(dm(`Hey Rahul! Loved the Drools placement. ${SETTINGS.senderName}`, ["Rahul Sharma"])).toEqual(["DM_GREETS_CONTACT"]);
    expect(dm(`Rahul, loved the Drools placement. ${SETTINGS.senderName}`, ["Rahul Sharma"])).toEqual(["DM_GREETS_CONTACT"]);
  });

  it("claims: plurals, every way of writing a time frame, a frame written before the audience, and years", () => {
    const approved = ["300M+ views a day"];
    for (const t of ["We reach 50M+ audiences", "Our pages have 2 crore+ audiences", "We have 300M+ viewership"]) expect(O.unapprovedClaims(t, approved)).toHaveLength(1);
    for (const t of ["We get 300M+ views in an hour", "300M+ views every second", "300M+ views per hr", "300M+ views/hour", "300M+ views in 24 hours", "300M+ views within an hour"]) {
      expect(O.unapprovedClaims(t, approved)).toHaveLength(1);
    }
    for (const t of ["We can amplify it to 300M+ daily views across our network.", "300M+ views per day", "300M+ views each day", "300M+ views in a day", "300M+ views a day"]) {
      expect(O.unapprovedClaims(t, approved)).toEqual([]);
    }
    for (const t of ["Your 2026 Instagram audience loved it.", "Your 2026 reel views were great."]) expect(O.claimsIn(t)).toEqual([]);
  });

  it("a DM that greets a contact is caught however the greeting is written", () => {
    const dm = (body: string, contactNames = ["Rahul Sharma"]) => O.lintMessage({ channel: "instagram_dm", body }, { ...ctx(parties), contactNames }).errors.map((e) => e.code);
    for (const opening of [
      "Dear Mr. Rahul,", "Hi Dr. Rahul,", "Hello Mr. Rahul Sharma,", "Dear Mr. Sharma,", "Hi, Rahul!", "Hello, Rahul,", "Hey, Rahul!", "Good morning, Rahul!",
      "Hi! Rahul,", "Hey there, Rahul!", "Hi — Rahul,", "Hi… Rahul,", "Hiii Rahul!", "Helloo Rahul!", "Hlo Rahul ji!", "Hi,Rahul", "Namaste Rahul ji 🙏", "Rahul! Loved the Drools placement.",
    ]) {
      expect(dm(`${opening}\n\nWe saw your Drools placement.\n\nKapil`), opening).toEqual(["DM_GREETS_CONTACT"]);
    }
    // The product's own greeting, for a contact whose name starts with initials.
    for (const contact of ["R. K. Singh", "A. Rahman", "J.P. Dutta"]) {
      const body = O.renderTemplate(tpl("brand-placement"), O.resolveVariables(facts({ recipient: { ...facts().recipient, contactName: contact } }))).body;
      expect(dm(body, [contact]), contact).toEqual(["DM_GREETS_CONTACT"]);
    }
    // A contact who shares the sender's first name is still a contact.
    const sender = SETTINGS.senderName.split(" ")[0];
    expect(dm(`Hi ${sender},\n\nWe saw your Drools placement.\n\n${sender}`, [`${sender} Khanna`])).toEqual(["DM_GREETS_CONTACT"]);
    expect(dm(`Hey ${sender}! Loved the Drools placement. ${sender}`, [`${sender} Khanna`])).toEqual(["DM_GREETS_CONTACT"]);
    // What is not a greeting to a contact: the team, a name later in the line, the sender introducing themself.
    for (const opening of [
      "Hi Drools Team, Rahul from your team asked us to write.", "Hi team! Rahul suggested we write to you.", `Hi, this is ${sender} from Digital Sukoon.`,
      `Hi! I'm ${sender} from Digital Sukoon.`, `${sender} here from Digital Sukoon.`, `Hi, ${sender} here — loved the Drools placement.`, `${sender} this side, from Digital Sukoon.`,
      "Hello from Digital Sukoon! Rahul's reel was great.", "Hi Drools Team 👋",
    ]) {
      expect(dm(`${opening}\n\nWe saw your Drools placement.\n\n${sender}`, ["Rahul Sharma", `${sender} Khanna`]), opening).toEqual([]);
    }
  });

  it("a DM's first line is a greeting only up to its first mark: the next sentence is never read as one", () => {
    const sender = SETTINGS.senderName.split(" ")[0];
    const dm = (opening: string, contactNames = ["Rahul Sharma"]) =>
      O.lintMessage({ channel: "instagram_dm", body: `${opening}\n\nWe saw your Drools placement on 19 Nov.\n\n${sender}` }, { ...ctx(parties), contactNames }).errors.map((e) => e.code);
    for (const opening of [
      "Rahul from your team asked us to write to this account.", "Rahul suggested we DM you here about the Drools placement.", "Rahul ne bola tha aapko DM karne ko.",
      "Hi there! Rahul suggested we write to you.", "Hi! Rahul from your marketing team asked us to reach out here.", "Hi, Rahul from your marketing team asked us to reach out here.",
      "Dear Sir, Rahul from your team asked us to write.", "Hey there, Rahul from the Drools team suggested we write.", "Hi — Rahul from your team asked us to write.",
      "Good morning! Rahul asked us to write.", "Hello! Rahul at Drools suggested we get in touch.",
    ]) {
      expect(dm(opening), opening).toEqual([]);
    }
    expect(dm("Happy Diwali from all of us at Digital Sukoon!", ["Happy Singh"])).toEqual([]);
    expect(dm("Will you be running more campaigns like this one?", ["Will Smith"])).toEqual([]);
    // A self-introduction, however it is typed (a phone's curly apostrophe too).
    for (const opening of [`Hi! I’m ${sender} from Digital Sukoon.`, `Hi I’m ${sender} from Digital Sukoon.`, `Hi, it’s ${sender} from Digital Sukoon.`, `Hi my name is ${sender}.`, `Hi, ${sender} from Digital Sukoon here.`, `Namaste! ${sender} from Digital Sukoon.`]) {
      expect(dm(opening, [`${sender} Khanna`]), opening).toEqual([]);
    }
    // Still caught: a name set off right after the greeting, or a first line that is only a name.
    for (const opening of ["Hi, Rahul!", "Hey there, Rahul!", "Hi! Rahul,", "Hi, Rahul from Drools!", "Rahul", "Rahul ji"]) expect(dm(opening), opening).toEqual(["DM_GREETS_CONTACT"]);
  });

  it("an email greets the contact it goes to, not another of the party's contacts", () => {
    const email = (body: string, recipientContactName: string | null) =>
      O.lintMessage({ channel: "email", subject: "Your Drools placement", body: `${body}\n\nWe saw your Drools placement on 19 Nov.\n\nKapil` }, { ...ctx(parties), contactNames: ["Rahul Mehta", "Priya Shah"], recipientContactName }).errors.map((e) => e.code);
    expect(email("Hi Rahul,", "Priya Shah")).toEqual(["GREETS_OTHER_CONTACT"]);
    expect(email("Dear Mr. Mehta,", "Priya Shah")).toEqual(["GREETS_OTHER_CONTACT"]);
    expect(email("Hi Priya,", "Priya Shah")).toEqual([]);
    expect(email("Hi Rahul and Priya,", "Priya Shah")).toEqual([]);
    expect(email("Hi Drools Team,", "Priya Shah")).toEqual([]);
    expect(email("Hi Rahul,", null)).toEqual([]);
  });

  it("a name after “Hi,” is a greeting when the greeting carries on after it; a phrase that only mentions it is not", () => {
    const dm = (opening: string, contactNames = ["Rahul Sharma"]) =>
      O.lintMessage({ channel: "instagram_dm", body: `${opening}\n\nWe saw your Drools placement on 19 Nov.\n\nKapil` }, { ...ctx(parties), contactNames }).errors.map((e) => e.code);
    for (const opening of [
      "Hi, Rahul hope you're doing well.", "Hey, Rahul congrats on the launch!", "Hello, Rahul sir how are you?", "Good morning, Rahul ji how are you?", "Hello, Rahul ji kaise hain?",
      "Rahul ji kaise hain aap?", "Rahul sir good morning", "Ram Ram Rahul ji,", "Radhe Radhe Rahul ji 🙏", "Jai Hind Rahul ji,",
    ]) {
      expect(dm(opening), opening).toEqual(["DM_GREETS_CONTACT"]);
    }
    for (const opening of [
      "Hi! Rahul loved your reel with Drools.", "Hi, Rahul mentioned you're the right person.", "Hi, Rahul said we should DM this account.", "Hi, Rahul and Priya from your team asked us to write.",
      "Rahul ji ne bola tha aapko DM karne ko.", "Hi! As Rahul mentioned, we'd love to amplify it.", "As Rahul mentioned, we'd love to amplify your Drools placement.", "Thanks to Rahul, we got your contact.",
    ]) {
      expect(dm(opening), opening).toEqual([]);
    }
    expect(dm("Happy Diwali!", ["Happy Singh"])).toEqual([]);
    expect(dm("Ram Ram!", ["Ram Kumar"])).toEqual([]);
  });

  it("an email's greeting check knows the recipient's own names, and that greeting both is fine", () => {
    const email = (opening: string, to: string, contactNames: string[]) =>
      O.lintMessage({ channel: "email", subject: "Your Drools placement", body: `${opening}\n\nWe saw your Drools placement on 19 Nov.\n\nKapil` }, { ...ctx(parties), contactNames, recipientContactName: to }).errors.map((e) => e.code);
    expect(email("Hi, Rahul hope you're doing well.", "Priya Shah", ["Rahul Mehta", "Priya Shah"])).toEqual(["GREETS_OTHER_CONTACT"]);
    expect(email("Hi Rahul Shah,", "Priya Shah", ["Rahul Shah", "Priya Shah"])).toEqual(["GREETS_OTHER_CONTACT"]);
    for (const [opening, to, others] of [
      ["Hi Ramesh,", "S. Ramesh", ["Ramesh Kumar"]],
      ["Dear Srinivasan,", "K. Srinivasan", ["Srinivasan Iyer"]],
      ["Hi Om Prakash,", "Om Prakash", ["Prakash Mehta"]],
      ["Hi Rafiq,", "Mohammed Rafiq Khan", ["Rafiq Ahmed"]],
      ["Hi Rahul & Priya,", "Priya Shah", ["Rahul Mehta"]],
      ["Hi Rahul, Priya,", "Priya Shah", ["Rahul Mehta"]],
      ["Dear Mr. Mehta and Ms. Shah,", "Priya Shah", ["Rahul Mehta"]],
      ["As Rahul mentioned, we'd love to amplify your Drools placement.", "Priya Shah", ["Rahul Mehta"]],
    ] as Array<[string, string, string[]]>) {
      expect(email(opening, to, [to, ...others]), opening).toEqual([]);
    }
  });

  it("a greeting after an emoji, “Oh” or “Thanks” is still read; “Happy” greets only an occasion", () => {
    const dm = (opening: string, contactNames = ["Rahul Sharma"]) =>
      O.lintMessage({ channel: "instagram_dm", body: `${opening}\n\nWe saw your Drools placement on 19 Nov.\n\nKapil` }, { ...ctx(parties), contactNames }).errors.map((e) => e.code);
    for (const opening of ["👋 Hi Rahul!", "🙏 Namaste Rahul ji", "Oh hi Rahul!", "Congrats Rahul!", "Thanks Rahul!", "Thank you, Rahul!", "Shree Rahul ji,", "Hi, Rahul-ji!", "Hi Drools team & Rahul,"]) {
      expect(dm(opening), opening).toEqual(["DM_GREETS_CONTACT"]);
    }
    for (const opening of ["Happy ji, loved your reel with Drools!", "Happy bhai, kaise ho?", "Happy Singh, loved your reel with Drools!"]) {
      expect(dm(opening, ["Happy Singh"]), opening).toEqual(["DM_GREETS_CONTACT"]);
    }
    for (const opening of ["Happy to work with Rahul's team on this.", "Happy to help Rahul and the team amplify it.", "Thanks to Rahul's team for the collab!", "Happy New Year from Digital Sukoon!"]) {
      expect(dm(opening), opening).toEqual([]);
    }
  });

  it("an email is judged by the names in its greeting, and a namesake's full name is theirs", () => {
    const email = (opening: string, to: string, contactNames: string[]) =>
      O.lintMessage({ channel: "email", subject: "Your Drools placement", body: `${opening}\n\nWe saw your Drools placement.\n\nKapil` }, { ...ctx(parties), contactNames, recipientContactName: to }).errors.map((e) => e.code);
    // A name later in the line is not a greeting to them.
    expect(email("Hi Rahul, Priya from your team suggested we write to you.", "Priya Shah", ["Rahul Mehta", "Priya Shah"])).toEqual(["GREETS_OTHER_CONTACT"]);
    expect(email("Hi Rahul, hope you're well.", "Hope Davis", ["Rahul Mehta", "Hope Davis"])).toEqual(["GREETS_OTHER_CONTACT"]);
    expect(email("Hi Rahul, Priya,", "Priya Shah", ["Rahul Mehta", "Priya Shah"])).toEqual([]);
    // The other namesake's whole name.
    expect(email("Dear Prakash Mehta,", "Om Prakash", ["Om Prakash", "Prakash Mehta"])).toEqual(["GREETS_OTHER_CONTACT"]);
    expect(email("Dear Ramesh Kumar,", "S. Ramesh", ["S. Ramesh", "Ramesh Kumar"])).toEqual(["GREETS_OTHER_CONTACT"]);
    expect(email("Hi Prakash,", "Om Prakash", ["Om Prakash", "Prakash Mehta"])).toEqual([]);
    expect(email("Hi Priya Singh,", "Priya Shah", ["Priya Shah", "Rahul Singh"])).toEqual([]);
  });

  it("a name after a comma joins the greeting only when it is set off; a second greeting is not a name", () => {
    const dm = (opening: string, contactNames = ["Rahul Sharma", "Priya Shah"]) =>
      O.lintMessage({ channel: "instagram_dm", body: `${opening}\n\nWe saw your Drools placement on 19 Nov.\n\nKapil` }, { ...ctx(parties), contactNames }).errors.map((e) => e.code);
    const email = (opening: string, to: string, contactNames: string[]) =>
      O.lintMessage({ channel: "email", subject: "Your Drools placement", body: `${opening}\n\nWe saw your Drools placement.\n\nKapil` }, { ...ctx(parties), contactNames, recipientContactName: to }).errors.map((e) => e.code);
    const three = ["Rahul Mehta", "Priya Shah", "Neha Rao"];
    // A sentence about a contact after the greeting greets nobody by name.
    for (const opening of [
      "Hi Drools Team, Rahul and team asked us to DM you here.", "Hi Drools Team, Rahul & team suggested we reach out here.",
      "Hi Drools Team, Rahul and Priya from your team asked us to write.", "Hi Drools Team, Rahul — your brand manager — asked us to DM here.",
    ]) {
      expect(dm(opening), opening).toEqual([]);
    }
    expect(email("Hi team, Rahul and I spoke yesterday about the campaign.", "Neha Rao", three)).toEqual([]);
    expect(email("Hi all, Rahul & team suggested we write to you.", "Neha Rao", three)).toEqual([]);
    // It greets Rahul; Priya and Neha are only mentioned.
    expect(email("Hi Rahul, Priya and Neha from your team suggested we write.", "Neha Rao", three)).toEqual(["GREETS_OTHER_CONTACT"]);
    // Names that are set off are greeted.
    for (const opening of ["Hi Drools Team, Rahul,", "Hi Drools Team, Rahul and Priya,", "Hi Drools Team, Rahul 🙌", "Hi Drools Team, Priya ji and Rahul ji,", "Hi Drools Team, Hi Rahul!", "Hi Drools Team, Happy Diwali Rahul!", "Hi Drools team & Rahul and the whole team who made it!"]) {
      expect(dm(opening), opening).toEqual(["DM_GREETS_CONTACT"]);
    }
    expect(email("Hi Rahul, Priya and Neha,", "Neha Rao", three)).toEqual([]);
    expect(email("Hi Rahul ji, Priya ji,", "Priya Shah", three)).toEqual([]);
    // A greeting word again, and a second greeting after the comma.
    expect(email("Hi Rahul, Hi Priya,", "Priya Shah", ["Rahul Mehta", "Priya Shah"])).toEqual([]);
    expect(email("Dear Rahul, Dear Priya,", "Priya Shah", ["Rahul Mehta", "Priya Shah"])).toEqual([]);
    expect(email("Hello Rahul, Happy Diwali!", "Happy Singh", ["Rahul Mehta", "Happy Singh"])).toEqual(["GREETS_OTHER_CONTACT"]);
    expect(email("Dear Team, Happy Diwali!", "Priya Shah", ["Priya Shah", "Happy Singh"])).toEqual([]);
    expect(dm("Hi Drools Team, Happy Diwali!", ["Happy Singh"])).toEqual([]);
    expect(dm("Hi Drools Team, Jai Hind!", ["Jai Mehta"])).toEqual([]);
  });

  it("“Happy <occasion>” is read whatever the occasion; a possessive is a mention; Shree can be a given name", () => {
    const dm = (opening: string, contactNames = ["Rahul Sharma"]) =>
      O.lintMessage({ channel: "instagram_dm", body: `${opening}\n\nWe saw your Drools placement on 19 Nov.\n\nKapil` }, { ...ctx(parties), contactNames }).errors.map((e) => e.code);
    const email = (opening: string, to: string, contactNames: string[]) =>
      O.lintMessage({ channel: "email", subject: "Your Drools placement", body: `${opening}\n\nWe saw your Drools placement.\n\nKapil` }, { ...ctx(parties), contactNames, recipientContactName: to }).errors.map((e) => e.code);
    // Occasions no list has to hold.
    for (const opening of [
      "Happy Deepawali Rahul ji!", "Happy Navaratri Rahul ji!", "Happy Eid-ul-Fitr Rahul bhai!", "Happy Bakrid Rahul bhai!", "Happy Gudi Padwa Rahul ji!", "Happy Bhai Dooj Rahul ji!",
      "Happy Guru Nanak Jayanti Rahul ji!", "Happy Children's Day Rahul!", "Happy Halloween Rahul!", "Happy Onbashira Rahul!", "Happy Rahul!",
    ]) {
      expect(dm(opening), opening).toEqual(["DM_GREETS_CONTACT"]);
    }
    expect(email("Happy Deepawali Rahul ji!", "Priya Shah", ["Rahul Mehta", "Priya Shah"])).toEqual(["GREETS_OTHER_CONTACT"]);
    // An occasion named after a person is not that person, and a contact called Happy is not an occasion.
    expect(dm("Happy Ram Navami!", ["Ram Kapoor"])).toEqual([]);
    expect(dm("Happy Krishna Janmashtami!", ["Krishna Rao"])).toEqual([]);
    expect(dm("Happy Gandhi Jayanti!", ["Rahul Gandhi"])).toEqual([]);
    expect(dm("Happy Deepawali!", ["Happy Singh"])).toEqual([]);
    expect(dm("Happy Singh ji, namaste!", ["Happy Singh"])).toEqual(["DM_GREETS_CONTACT"]);
    expect(email("Happy Deepawali Rahul,", "Rahul Sharma", ["Happy Singh", "Rahul Sharma"])).toEqual([]);
    for (const opening of ["Happy To Help Rahul's Team", "Happy with how Rahul's reel did?", "Happy that Rahul liked the reel!"]) expect(dm(opening), opening).toEqual([]);
    // "Rahul's team" mentions Rahul; it doesn't greet him.
    for (const opening of ["Thanks Rahul's team for the collab!", "Congrats Rahul’s team on the launch!", "Rahul's suggestion: we DM you here."]) expect(dm(opening), opening).toEqual([]);
    expect(dm("Thanks Rahul-ji!")).toEqual(["DM_GREETS_CONTACT"]);
    // Shree and Sushri are given names too: a title only when a fuller name follows.
    const greet = (contactName: string) => O.greetingFor({ kind: "brand", name: "Drools", nameVerified: true, handle: "droolsindia", contactName });
    expect(greet("Shree Saini")).toBe("Hi Shree,");
    expect(greet("Sushri Das")).toBe("Hi Sushri,");
    expect(greet("Shree Rahul Sharma")).toBe("Hi Rahul,");
    expect(greet("Shri Rahul Sharma")).toBe("Hi Rahul,");
    for (const opening of ["Hi Shree,", "Dear Shree Saini,", "Shree ji, loved your reel"]) expect(dm(opening, ["Shree Saini"]), opening).toEqual(["DM_GREETS_CONTACT"]);
    expect(dm("Shree Rahul ji,")).toEqual(["DM_GREETS_CONTACT"]);
    expect(email("Hi Shree,", "Priya Shah", ["Shree Saini", "Priya Shah"])).toEqual(["GREETS_OTHER_CONTACT"]);
    expect(email("Hi Shree,", "Shree Saini", ["Shree Saini", "Priya Shah"])).toEqual([]);
  });

  it("a festival whose name holds a contact's name greets nobody; a full stop after Shree is a title's", () => {
    const dm = (opening: string, contactNames: string[]) =>
      O.lintMessage({ channel: "instagram_dm", body: `${opening}\n\nWe saw your Drools placement on 19 Nov.\n\nKapil` }, { ...ctx(parties), contactNames }).errors.map((e) => e.code);
    const email = (opening: string, to: string, contactNames: string[]) =>
      O.lintMessage({ channel: "email", subject: "Your Drools placement", body: `${opening}\n\nWe saw your Drools placement.\n\nKapil` }, { ...ctx(parties), contactNames, recipientContactName: to }).errors.map((e) => e.code);
    // A spelling no list has, and a festival whose second word is someone's name too.
    for (const [opening, contact] of [
      ["Happy Ram Navmi!", "Ram Kapoor"], ["Happy Laxmi Pujan!", "Laxmi Agarwal"], ["Happy Krishna Jayanthi!", "Krishna Rao"], ["Happy Guru Purab!", "Guru Dutt"],
      ["Happy Durga Puja!", "Puja Roy"], ["Happy Christmas Eve!", "Eve D'Souza"], ["Happy Eid Mubarak!", "Mubarak Ali"],
      ["Hi Drools Team, Happy Durga Puja!", "Puja Roy"], ["Dear Team, Happy Christmas Eve!", "Eve D'Souza"],
      ["happy ram navmi!", "Ram Kapoor"], ["Happy Vinayaka Chavithi!", "Vinayaka Rao"], ["Happy Krishna Jayanthi!", "Jayanthi Rao"], ["Happy Guru Gobind Singh Jayanti!", "Gobind Singh"],
    ] as Array<[string, string]>) {
      expect(dm(opening, [contact]), opening).toEqual([]);
    }
    expect(email("Dear Team, Happy Durga Puja!", "Rahul Sharma", ["Rahul Sharma", "Puja Roy"])).toEqual([]);
    // Not a fixed phrase: "Navratri Utsav", "Ganesh Utsav" and "Rakhi Purnima" may greet a contact called Utsav or Purnima.
    expect(email("Hi Drools Team, Happy Navratri Utsav!", "Rahul Sharma", ["Rahul Sharma", "Utsav Shah"])).toEqual(["GREETS_OTHER_CONTACT"]);
    for (const [opening, contact] of [["Happy Navratri Utsav!", "Utsav Shah"], ["Happy Ganesh Utsav!", "Utsav Shah"], ["Happy Rakhi Purnima!", "Purnima Das"]] as Array<[string, string]>) {
      expect(dm(opening, [contact]), opening).toEqual(["DM_GREETS_CONTACT"]);
    }
    // The contact is greeted when it is their name — whatever word with a capital follows it.
    for (const opening of [
      "Happy Rahul!", "Happy Rahul Sharma!", "Happy Rahul ji!", "Happy Ram Navmi Rahul ji!", "Happy Durga Puja Rahul ji!", "Happy Rahul Hope you're well", "Happy Diwali Puja!", "Happy Durga Puja, Puja!",
      "Happy Rahul Garu!", "Happy Puja Mam!", "Happy Rahul Bhaiji!",
    ]) {
      expect(dm(opening, ["Rahul Sharma", "Ram Kapoor", "Puja Roy"]), opening).toEqual(["DM_GREETS_CONTACT"]);
    }
    // "Shree." before a name is a title, like "Mr.": the name after it is the one greeted.
    for (const opening of ["Dear Shree. Rahul Sharma,", "Respected Shree. Rahul Sharma ji,", "Hi Shree. Rahul,", "Dear Sushri. Priya Shah,"]) {
      expect(dm(opening, ["Rahul Sharma", "Priya Shah"]), opening).toEqual(["DM_GREETS_CONTACT"]);
    }
    expect(email("Dear Shree. Rahul Sharma,", "Priya Shah", ["Rahul Sharma", "Priya Shah"])).toEqual(["GREETS_OTHER_CONTACT"]);
    expect(email("Dear Shree. Rahul Sharma,", "Rahul Sharma", ["Shree Saini", "Rahul Sharma"])).toEqual([]);
    expect(dm("Hi Shree. Loved your reel!", ["Shree Saini"])).toEqual(["DM_GREETS_CONTACT"]);
    expect(email("Hi Shree. Hope you're well.", "Shree Saini", ["Shree Saini", "Rahul Sharma"])).toEqual([]);
    // A sentence after "Shree." is not a name: Shree is the one greeted.
    const shree = ["Shree Saini", "Rahul Sharma", "Priya Shah"];
    expect(email("Hi Shree. Rahul suggested I reach out about your reel.", "Shree Saini", shree)).toEqual([]);
    expect(email("Hi Shree. Rahul and I loved your reel.", "Rahul Sharma", shree)).toEqual(["GREETS_OTHER_CONTACT"]);
    expect(dm("Hi Shree. Rahul asked us to write to you.", ["Rahul Sharma", "Priya Shah"])).toEqual([]);
  });

  it("a second greeting is read; a creator's own name with initials is the account; a sentence after “and Priya” greets nobody", () => {
    const dm = (opening: string, contactNames: string[], recipient: O.LintParty[] = parties) =>
      O.lintMessage({ channel: "instagram_dm", body: `${opening}\n\nWe saw your Drools placement on 19 Nov.\n\nKapil` }, { ...ctx(recipient), contactNames }).errors.map((e) => e.code);
    const email = (opening: string, to: string, contactNames: string[]) =>
      O.lintMessage({ channel: "email", subject: "Your Drools placement", body: `${opening}\n\nWe saw your Drools placement.\n\nKapil` }, { ...ctx(parties), contactNames, recipientContactName: to }).errors.map((e) => e.code);
    const two = ["Rahul Sharma", "Priya Shah"];
    for (const opening of [
      "Hi, good morning Rahul!", "Hi, Good Morning Rahul ji,", "Hi! Happy Diwali Rahul ji!", "Hello! Happy New Year Rahul!", "Namaste, good evening Rahul ji,", "Hi, thanks Rahul!",
      "Hi! Congrats Rahul!", "Merry Christmas Rahul!", "Pranam Rahul ji,", "Hi! Congrats on the launch, Rahul!", "Very good morning Rahul ji,", "Hi, very good morning Rahul ji,",
    ]) {
      expect(dm(opening, two), opening).toEqual(["DM_GREETS_CONTACT"]);
    }
    // A second greeting that ends the line greets nobody, whoever shares its words.
    expect(dm("Hi, Happy Diwali!", ["Happy Singh"])).toEqual([]);
    expect(email("Hi, Happy Diwali!", "Priya Shah", ["Happy Singh", "Priya Shah"])).toEqual([]);
    expect(dm("Hello, Ram Ram!", ["Ram Kumar"])).toEqual([]);
    expect(dm("Hi, Jai Hind!", ["Jai Mehta"])).toEqual([]);
    expect(dm("Hi, Happy Singh!", ["Happy Singh"])).toEqual(["DM_GREETS_CONTACT"]);
    expect(email("Hi, good morning Priya and Rahul!", "Priya Shah", two)).toEqual([]);
    expect(email("Hi, good morning Rahul!", "Priya Shah", two)).toEqual(["GREETS_OTHER_CONTACT"]);
    // …and a third: the name after it is the one greeted.
    for (const opening of ["Hi, Happy Diwali, Hi Priya,", "Hi, Happy Diwali, thanks Priya!", "Hi, good morning, Hi Priya,"]) {
      expect(email(opening, "Rahul Sharma", two), opening).toEqual(["GREETS_OTHER_CONTACT"]);
      expect(dm(opening, two), opening).toEqual(["DM_GREETS_CONTACT"]);
    }
    expect(email("Hi, Rahul Sharma hope you're well", "Priya Shah", two)).toEqual(["GREETS_OTHER_CONTACT"]);
    expect(email("Hi, good morning Priya!", "Priya Shah", two)).toEqual([]);
    for (const opening of ["Hi! Happy to help Rahul's team amplify this.", "Hi, thanks for your time Rahul and team.", "Hi! Good morning from Digital Sukoon.", "Hello! Happy Friday from Kapil."]) {
      expect(dm(opening, two), opening).toEqual([]);
    }
    // A creator greeted by their own name, written with initials, in a DM to their own account (as our templates do).
    const creator = (name: string): O.LintParty[] => [{ name, nameVerified: true, handle: "creator", linkVerified: true, isRecipient: true }];
    expect(dm("Hi A. R. Rahman,", ["A. R. Rahman"], creator("A. R. Rahman"))).toEqual([]);
    expect(dm("Hi R. K. Singh Team,", ["R. K. Singh"], creator("R. K. Singh"))).toEqual([]);
    expect(dm("Hi A. R. Rahman,", ["A. R. Rahman"])).toEqual(["DM_GREETS_CONTACT"]);
    const films: O.LintParty[] = [{ name: "R. K. Films", nameVerified: true, handle: "rkfilms", linkVerified: true, isRecipient: true }];
    expect(dm("Hi R. K. Singh,", ["R. K. Singh"], films)).toEqual(["DM_GREETS_CONTACT"]);
    // Our own celebrity DMs to a creator written with initials, whose own name is a contact.
    const rahman: O.PartyFacts = { kind: "creator", name: "A. R. Rahman", nameVerified: true, handle: "arrahman", linkVerified: true };
    const f = facts({ recipient: { kind: "creator", name: "A. R. Rahman", nameVerified: true, handle: "arrahman", contactName: null }, celebrity: rahman });
    const rendered = O.chooseTemplates(SETTINGS.templates, "celebrity", "instagram_dm", O.resolveVariables(f));
    expect(rendered.usable.length).toBeGreaterThan(0);
    for (const u of rendered.usable) {
      const codes = O.lintMessage({ channel: "instagram_dm", body: u.body }, { ...ctx(creator("A. R. Rahman")), contactNames: ["A. R. Rahman"] }).errors.map((e) => e.code);
      expect(codes, `${u.template.key}: ${u.body.split("\n")[0]}`).not.toContain("DM_GREETS_CONTACT");
    }
    // A short sentence after "and Priya" is not a name.
    const three = ["Rahul Mehta", "Priya Shah", "Neha Rao"];
    for (const opening of ["Hi Drools Team, Rahul and Priya referred us.", "Hi team, Rahul and Priya recommended you.", "Hi Drools Team, Rahul & Priya sent us.", "Rahul and Priya referred us."]) {
      expect(dm(opening, three), opening).toEqual([]);
    }
    expect(email("Hi Drools Team, Rahul and Priya referred us.", "Neha Rao", three)).toEqual([]);
    for (const opening of ["Hi Drools Team, Rahul and Priya,", "hi rahul and priya,", "Rahul & Priya!", "Hi Drools Team, Rahul and the whole team!"]) {
      expect(dm(opening, three), opening).toEqual(["DM_GREETS_CONTACT"]);
    }
  });

  it("a name joined by “and” or “&” straight after the greeted one is greeted up to the sentence, however long the first is", () => {
    const dm = (opening: string, contactNames: string[]) =>
      O.lintMessage({ channel: "instagram_dm", body: `${opening}\n\nWe saw your Drools placement on 19 Nov.\n\nKapil` }, { ...ctx(parties), contactNames }).errors.map((e) => e.code);
    const email = (opening: string, to: string, contactNames: string[]) =>
      O.lintMessage({ channel: "email", subject: "Your Drools placement", body: `${opening}\n\nWe saw your Drools placement.\n\nKapil` }, { ...ctx(parties), contactNames, recipientContactName: to }).errors.map((e) => e.code);
    // Read like "Hi Rahul and Priya referred us." always was, whatever the first name's length and whether "and" or "&" joins them.
    for (const opening of [
      "Hi Rahul and Priya referred us.", "Hi R. K. Singh and Priya referred us.", "Hi Rahul Kumar Sharma and Priya referred us.", "Hi Rahul & Priya referred us.",
      "Hi R. K. Singh and Priya hope you're well", "Hi Rahul & Priya hope you're well", "Thanks Rahul & Priya for the collab!", "Thanks Rahul and Priya for the collab!",
    ]) {
      expect(dm(opening, ["Priya Shah"]), opening).toEqual(["DM_GREETS_CONTACT"]);
    }
    expect(email("Hi Rahul & Priya hope you're well", "Priya Shah", ["Rahul Mehta", "Priya Shah"])).toEqual([]);
    expect(email("Hi R. K. Singh and Priya hope you're well", "Dr. Priya", ["R. K. Singh", "Dr. Priya"])).toEqual([]);
    expect(email("Thanks Rahul & Priya for the collab!", "Priya Shah", ["Rahul Mehta", "Priya Shah"])).toEqual([]);
    // A possessive is still a mention, and a word that isn't a name is not read as one.
    expect(dm("Hi Rahul and Priya's team asked us to write", ["Priya Shah"])).toEqual([]);
    expect(email("Hi Drools Team and Rahul's suggestion: we DM you here.", "Priya Shah", ["Rahul Sharma", "Priya Shah", "Neha Rao"])).toEqual([]);
    expect(dm("Hi Drools Team and Rahul's team here", ["Rahul Sharma"])).toEqual([]);
    expect(dm("Hi Rahul & we loved your reel", ["Priya Shah"])).toEqual([]);
    expect(dm("Hi Rahul and Happy Diwali!", ["Happy Singh"])).toEqual([]);
    // Only straight after the greeting word: after a mark or a comma, the sentence rules stand.
    const three = ["Rahul Mehta", "Priya Shah", "Neha Rao"];
    for (const opening of ["Hi, Rahul and Priya referred us.", "Hi Drools Team, Rahul & Priya sent us.", "Hi Drools Team, R. K. Singh and Priya referred us."]) {
      expect(dm(opening, three), opening).toEqual([]);
      expect(email(opening, "Neha Rao", three), opening).toEqual([]);
    }
    expect(dm("Hi, R. K. Singh and Priya!", ["Priya Shah"])).toEqual(["DM_GREETS_CONTACT"]);
  });

  it("a name joined by “and” or “&” is read straight on only after a name, and never across a mark", () => {
    const dm = (opening: string, contactNames: string[]) =>
      O.lintMessage({ channel: "instagram_dm", body: `${opening}\n\nWe saw your Drools placement on 19 Nov.\n\nKapil` }, { ...ctx(parties), contactNames }).errors.map((e) => e.code);
    const email = (opening: string, to: string, contactNames: string[]) =>
      O.lintMessage({ channel: "email", subject: "Your Drools placement", body: `${opening}\n\nWe saw your Drools placement.\n\nKapil` }, { ...ctx(parties), contactNames, recipientContactName: to }).errors.map((e) => e.code);
    const three = ["Rahul Mehta", "Priya Shah", "Neha Rao"];
    // The words before "and" / "&" must be a name: here the sentence has started ("hope you"), or an
    // opener is followed by its object ("to you", "for having me", "from Kapil"), so Priya is only mentioned.
    expect(email("Hi Rahul hope you and Priya are doing well!", "Priya Shah", three)).toEqual(["GREETS_OTHER_CONTACT"]);
    expect(email("Hey Rahul hope you & Priya had a great Diwali.", "Priya Shah", three)).toEqual(["GREETS_OTHER_CONTACT"]);
    for (const opening of [
      "Thanks to you and Priya for the quick turnaround!", "Congrats to you and Priya on the launch!", "Cheers to you & Priya for the collab", "Hi team hope you and Priya are doing well!",
      "Hi! Happy Diwali to you & Priya from all of us at Digital Sukoon", "Hello from Kapil & Priya at Digital Sukoon!", "Thanks for having me and Priya on the call yesterday.",
    ]) {
      expect(dm(opening, three), opening).toEqual([]);
      expect(email(opening, "Rahul Mehta", three), opening).toEqual([]);
    }
    expect(email("Thanks again Rahul and Priya for your time yesterday.", "Rahul Mehta", three)).toEqual([]);
    // A mark between the join and the name ends the straight reading: after "& Happy Singh," the
    // sentence rules stand, and "Rahul sir," ends Rahul's name so the greeting after it is read.
    for (const opening of ["Hi Drools team & Happy Singh, Priya from your team suggested we write.", "Hi Drools team &, Priya from your team suggested we write.", "Hi Drools Team and, Priya from your team suggested we write."]) {
      expect(dm(opening, three), opening).toEqual([]);
      expect(email(opening, "Rahul Mehta", three), opening).toEqual([]);
    }
    expect(email("Hi Drools team & Rahul sir, thanks Priya!", "Priya Shah", three)).toEqual([]);
    expect(email("Hi Drools team & Rahul sir, thanks Priya!", "Neha Rao", three)).toEqual(["GREETS_OTHER_CONTACT"]);
    expect(email("Hi Drools Team, Rahul sir, Priya,", "Priya Shah", three)).toEqual([]);
    // After a name, still read straight on.
    for (const opening of ["Hi Drools team & Priya loved your reel", "Hi Rahul ji and Priya referred us.", "Dear Mr. Sharma and Priya referred us.", "Hi, good morning Rahul and Priya referred us."]) {
      expect(dm(opening, ["Priya Shah"]), opening).toEqual(["DM_GREETS_CONTACT"]);
    }
  });

  it("glued titles, initials with a surname, possessives, long names, thanks and sentence openers are read as written", () => {
    const dm = (opening: string, contactNames: string[]) =>
      O.lintMessage({ channel: "instagram_dm", body: `${opening}\n\nWe saw your Drools placement on 19 Nov.\n\nKapil` }, { ...ctx(parties), contactNames }).errors.map((e) => e.code);
    const email = (opening: string, to: string, contactNames: string[]) =>
      O.lintMessage({ channel: "email", subject: "Your Drools placement", body: `${opening}\n\nWe saw your Drools placement.\n\nKapil` }, { ...ctx(parties), contactNames, recipientContactName: to }).errors.map((e) => e.code);
    const three = ["Rahul Mehta", "Priya Shah", "Neha Rao"];
    // A title or an initial written onto the name ("Dr.Priya", "R.K.Singh") is read as if spaced;
    // initials and a surname are the contact's name ("Mr. A. Sharma" is Amit Sharma).
    expect(dm("Hi Rahul and Dr.Priya hope you're well", ["Priya Shah"])).toEqual(["DM_GREETS_CONTACT"]);
    expect(email("Hi Rahul and Dr.Priya hope you're well", "Priya Shah", three)).toEqual([]);
    expect(email("Good morning all and Ms.Priya for the collab!", "Kavya Iyer", ["Priya Shah", "Kavya Iyer"])).toEqual(["GREETS_OTHER_CONTACT"]);
    for (const [opening, contact] of [["Hi Ms.Shah,", "Priya Shah"], ["Hi R.K.Singh,", "R. K. Singh"], ["Dear Mr.A.Sharma,", "Amit Sharma"], ["Hi A. Sharma,", "Amit Sharma"], ["Dear R.K.Sharma ji,", "Rahul Kumar Sharma"]]) {
      expect(dm(opening, [contact]), opening).toEqual(["DM_GREETS_CONTACT"]);
    }
    expect(email("Thanks Mr. A. Sharma and Ms. Priya Shah for your time.", "Amit Sharma", ["Amit Sharma", "Priya Shah"])).toEqual([]);
    expect(email("Dear Mr. A. Sharma,", "Amit Sharma", ["Amit Sharma", "Anil Sharma"])).toEqual([]);
    // A possessive anywhere in a name is a mention, however many words the name has.
    expect(dm("Thanks Drools Team and Priya Shah's team for the amazing collab!", three)).toEqual([]);
    expect(email("Hi Drools Team & Priya Shah's team suggested we write to you.", "Neha Rao", ["Priya Shah", "Neha Rao"])).toEqual([]);
    expect(email("Hi Drools Team and Rahul Sharma's suggestion: we DM you here.", "Priya Shah", ["Rahul Sharma", "Priya Shah", "Neha Rao"])).toEqual([]);
    expect(dm("Hi, Rahul Sharma's team!", ["Rahul Sharma"])).toEqual([]);
    // "Happy to help…", "Hope you're well…" start the sentence: a name it mentions is not greeted, a
    // name that ends it is ("…well Priya!"), and after "Happy to help" only one set off by a comma.
    expect(dm("Hi Drools Team & Happy to help with your next launch.", ["Happy Singh"])).toEqual([]);
    expect(dm("Hi Drools Team & Hope you're well", ["Hope Dsouza"])).toEqual([]);
    expect(dm("Happy to help, Rahul!", ["Happy Singh"])).toEqual([]);
    for (const opening of ["Hi hope you and Priya are doing well!", "Hi hope Priya is well", "Hi wishing you and Priya a very happy Diwali", "Happy to help Priya!", "Hello from Kapil and Priya at Digital Sukoon!"]) {
      expect(dm(opening, three), opening).toEqual([]);
    }
    for (const opening of ["Hi hope you're well Priya!", "Hope you're well, Priya", "Hope you're well Priya and Neha!", "Hi Rahul hope you're well Priya!", "Happy to help, Priya!"]) {
      expect(dm(opening, ["Priya Shah"]), opening).toEqual(["DM_GREETS_CONTACT"]);
    }
    expect(dm("Hi Hope, loved your reel", ["Hope Dsouza"])).toEqual(["DM_GREETS_CONTACT"]);
    expect(dm("Hi Hope and Priya referred us.", ["Hope Dsouza"])).toEqual(["DM_GREETS_CONTACT"]);
    expect(email("Hi Priya hope you're well", "Hope Dsouza", ["Hope Dsouza", "Priya Shah"])).toEqual(["GREETS_OTHER_CONTACT"]);
    expect(email("Hi Rahul hope you're well Priya!", "Rahul Mehta", ["Rahul Mehta", "Priya Shah"])).toEqual([]);
    // A long first name is read whole, so a name joined to it is read too.
    expect(email("Dear R. K. Singh ji and Priya ji,", "Priya Shah", ["R. K. Singh", "Priya Shah"])).toEqual([]);
    for (const opening of ["Dear R. K. Singh ji and Priya ji,", "Hi Rahul Kumar Sharma ji & Priya, loved your reel", "Hi Rahul and R. K. Singh ji, loved your reel"]) {
      expect(dm(opening, ["Priya Shah", "R. K. Singh"]), opening).toEqual(["DM_GREETS_CONTACT"]);
    }
    expect(dm("Hi, R. K. Singh ji,", ["R. K. Singh"])).toEqual(["DM_GREETS_CONTACT"]);
    // "Thanks so much", "Thanks again", "Welcome back" come before the name.
    for (const opening of ["Thanks so much Rahul!", "Thanks again Rahul", "Welcome back Rahul!", "Hi, thanks so much Rahul!"]) {
      expect(dm(opening, three), opening).toEqual(["DM_GREETS_CONTACT"]);
    }
    expect(dm("Thanks! Again Rahul", three)).toEqual([]);
    expect(email("Thanks so much Rahul & Priya for the collab!", "Rahul Mehta", three)).toEqual([]);
    // Without a greeting word, "Rahul & Priya …" is a sentence unless a mark sets the names off.
    expect(dm("Rahul & Priya referred us to you.", three)).toEqual([]);
    expect(dm("Rahul & Priya, loved your reel", three)).toEqual(["DM_GREETS_CONTACT"]);
  });

  it("possessive names and a sender's “from …” are no greeting; festivals and objects are no names; names the greeting carries on after are", () => {
    const dm = (opening: string, contactNames: string[], partyName = "Drools") =>
      O.lintMessage({ channel: "instagram_dm", body: `${opening}\n\nWe saw your Drools placement on 19 Nov.\n\nKapil` }, { ...ctx([{ ...parties[0], name: partyName }]), contactNames }).errors.map((e) => e.code);
    const email = (opening: string, to: string, contactNames: string[]) =>
      O.lintMessage({ channel: "email", subject: "Your Drools placement", body: `${opening}\n\nWe saw your Drools placement.\n\nKapil` }, { ...ctx(parties), contactNames, recipientContactName: to }).errors.map((e) => e.code);
    const three = ["Rahul Mehta", "Priya Shah", "Neha Rao"];
    const D = ["DM_GREETS_CONTACT"];
    const G = ["GREETS_OTHER_CONTACT"];
    // A possessive takes its own name out of the greeting, with or without a mark after "Hi", and
    // nothing else: "today's" or "it's" is no name.
    for (const opening of ["Hi Rahul's team, loved your reel", "Hi Rahul Sharma's team!", "Hello to Rahul's team and everyone at Drools!", "Dear Mr. Sharma's team,", "Happy Diwali Rahul's team!", "Hi guys and Rahul's team referred us to you."]) {
      expect(dm(opening, ["Rahul Sharma"]), opening).toEqual([]);
    }
    for (const opening of ["Thanks Rahul for today's call!", "Thanks Rahul it's been great working with you", "Congrats Rahul on this year's Diwali campaign", "Hi Rahul from Priya's team", "Hi Rahul what's up"]) {
      expect(dm(opening, ["Rahul Sharma", "Priya Shah"]), opening).toEqual(D);
    }
    expect(email("Thanks Rahul for today's call!", "Priya Shah", three)).toEqual(G);
    expect(email("Hi Rahul from Priya's team", "Priya Shah", ["Rahul Sharma", "Priya Shah"])).toEqual(G);
    expect(email("Hi Rahul's team, loved your reel", "Priya Shah", ["Rahul Sharma", "Priya Shah"])).toEqual([]);
    // "from …" introduces the sender; a name set off after its comma is greeted.
    for (const opening of ["Greetings from Digital Sukoon, Rahul!", "Hi from Mumbai, Rahul!", "Hello from Kapil, Rahul!", "Thanks from all of us, Priya!", "Greetings from the Digital Sukoon team, Rahul!"]) {
      expect(dm(opening, three), opening).toEqual(D);
    }
    expect(email("Greetings from Digital Sukoon, Rahul!", "Neha Rao", three)).toEqual(G);
    for (const opening of ["Hello from Kapil and Priya at Digital Sukoon", "Hello from Kapil & Priya at Digital Sukoon!", "Greetings from Digital Sukoon, hope you're well!", "Hello from Kapil! Rahul suggested we write."]) {
      expect(dm(opening, three), opening).toEqual([]);
    }
    // A wish or a festival is no name, beside a contact called Happy, Ganesh or Durga; the name after it is read.
    for (const [opening, contact] of [["Wishing you a Happy Diwali!", "Happy Singh"], ["Wishing you a happy Ganesh Chaturthi!", "Ganesh Iyer"], ["Hope you enjoyed Durga Puja!", "Durga Prasad"], ["Hope you had a Happy Holi!", "Happy Singh"], ["Wishing you a happy Ram Navami!", "Ram Kumar"]]) {
      expect(dm(opening, [contact, "Priya Shah"]), opening).toEqual([]);
    }
    expect(email("Hope you had a Happy Diwali, Priya!", "Priya Shah", ["Happy Singh", "Priya Shah"])).toEqual([]);
    expect(email("Wishing you a happy Ganesh Chaturthi, Priya!", "Priya Shah", ["Priya Shah", "Ganesh Iyer"])).toEqual([]);
    expect(email("Hope you had a Happy Diwali, Priya!", "Rahul Mehta", ["Happy Singh", "Priya Shah", "Rahul Mehta"])).toEqual(G);
    expect(dm("Wishing you a happy Diwali Priya!", ["Priya Shah"])).toEqual(D);
    expect(dm("Hope you're well Happy!", ["Happy Singh"])).toEqual(D);
    // A contact called Happy or Hope: only a sentence that can't be a name starts it.
    for (const opening of ["Hi Happy how are you?", "Thanks Happy for the collab!", "Dear Happy we loved your reel", "Hi Drools Team and Happy how are you?"]) {
      expect(dm(opening, ["Happy Singh"]), opening).toEqual(D);
    }
    expect(dm("Hi Drools Team & Happy to help with your launch", ["Happy Singh"])).toEqual([]);
    expect(email("Thanks Rahul and Happy for the collab!", "Happy Singh", ["Rahul Sharma", "Happy Singh"])).toEqual([]);
    expect(email("Hi Priya and Hope how are you both?", "Hope Dsouza", ["Priya Shah", "Hope Dsouza"])).toEqual([]);
    expect(dm("Hope to see you soon!", ["Hope Dsouza"])).toEqual([]);
    // A name a word before it acts on is a mention; one set off after a comma, at any distance, is greeted.
    for (const opening of ["Hoping to work with Priya!", "Hope you met Priya!", "Hope to connect with Priya!", "Hope you had a great time with Priya", "Wishing a very happy birthday to Priya!"]) {
      expect(dm(opening, ["Priya Shah"]), opening).toEqual([]);
    }
    for (const opening of ["Hope you are doing well, Priya!", "Trust you are doing well, Priya", "I hope you're well, Priya!", "Hi, I hope you're well, Priya!", "We hope you're well, Priya!", "Hi hope you're well Priya sir", "Hope you're well Priya mam", "Hi hope you're well Priya we loved your reel", "Hi hope you're well Priya and hope to connect soon"]) {
      expect(dm(opening, ["Priya Shah"]), opening).toEqual(D);
    }
    expect(dm("Hope Priya and her team are well", ["Priya Shah"])).toEqual([]);
    expect(dm("Hope you're doing well Mr. Sharma", ["Rahul Sharma"])).toEqual(D);
    expect(email("Hope you're well Priya, Neha!", "Neha Rao", three)).toEqual([]);
    expect(email("Hi hope you're well Priya, Neha and Rahul!", "Rahul Mehta", three)).toEqual([]);
    // A lowercase everyday word is not a contact called Joy or Sunny.
    expect(dm("Wishing you joy and prosperity this Diwali!", ["Joy Mehta"])).toEqual([]);
    expect(dm("Hope it's sunny!", ["Sunny Deol"])).toEqual([]);
    expect(dm("Hope you're well Joy!", ["Joy Mehta"])).toEqual(D);
    // Names joined straight after the greeting word: "mam", "garu", "dada", "guys", a particle or an
    // @handle can be part of the words before the join, and "again" after "Hi" is skipped.
    for (const [opening, to] of [["Hi Priya mam & Rahul sir loved your reel", "Rahul Mehta"], ["Congrats Rahul dada and Priya on the launch!", "Priya Shah"], ["Hi again Rahul & Priya hope you're well", "Priya Shah"], ["Hey again Rahul & Priya how are you?", "Priya Shah"]]) {
      expect(email(opening, to, three), opening).toEqual([]);
    }
    expect(email("Hi Zia ul Haq and Priya referred us.", "Priya Shah", ["Zia ul Haq", "Priya Shah"])).toEqual([]);
    expect(email("Thanks Rahul de Souza and Priya for the collab!", "Priya Shah", ["Rahul de Souza", "Priya Shah"])).toEqual([]);
    expect(email("Hey guys & Priya loved your reel", "Rahul Mehta", three)).toEqual(G);
    expect(dm("Hi Team @droolsindia & Priya hope you're well", ["Priya Shah"])).toEqual(D);
    expect(dm("Thanks! Again Rahul", three)).toEqual([]);
    // After "Thanks", a name joined after other words is not greeted: "Thanks to you and Priya!".
    for (const opening of ["Thanks to you and Priya!", "Thanks so much to you and Priya!", "Congrats to you and Priya!", "Thanks to Rahul and Priya!"]) {
      expect(email(opening, "Rahul Mehta", three), opening).toEqual([]);
      expect(email(opening, "Priya Shah", three), opening).toEqual([]);
    }
    // Without a greeting word, or after "Hi,", the names are greeted when the greeting carries on
    // after them; a sentence after them, or a chain that ends in one, is not a greeting.
    for (const opening of ["Rahul & Priya hope you are doing well!", "Rahul and Priya hope you are doing well!", "Rahul ji & Priya ji kaise hain?", "Hi, Rahul & Priya hope you're well"]) {
      expect(email(opening, "Neha Rao", three), opening).toEqual(G);
      expect(email(opening, "Priya Shah", three), opening).toEqual([]);
    }
    for (const opening of ["Rahul & Priya referred us to you.", "Rahul and Priya hope to see you at the launch.", "Hi, Rahul & Priya referred us.", "Hi, Rahul and Priya and Neha referred us."]) {
      expect(dm(opening, three), opening).toEqual([]);
    }
    // The recipient's own initials are the account, not a contact who shares them.
    expect(dm("Dear Mr. A. Sharma,", ["Anil Sharma"], "Amit Sharma")).toEqual([]);
    expect(dm("Hi P. Shah,", ["Pooja Shah"], "Priya Shah")).toEqual([]);
    expect(dm("Hi A. Sharma,", ["Anil Sharma"])).toEqual(D);
  });

  it("titles and “&” typed without spaces read as spaced; a possessive ji / sir is a mention; a long name before “hope you're well” is read whole", () => {
    const dm = (opening: string, contactNames: string[]) =>
      O.lintMessage({ channel: "instagram_dm", body: `${opening}\n\nWe saw your Drools placement on 19 Nov.\n\nKapil` }, { ...ctx(parties), contactNames }).errors.map((e) => e.code);
    const email = (opening: string, to: string, contactNames: string[]) =>
      O.lintMessage({ channel: "email", subject: "Your Drools placement", body: `${opening}\n\nWe saw your Drools placement.\n\nKapil` }, { ...ctx(parties), contactNames, recipientContactName: to }).errors.map((e) => e.code);
    const D = ["DM_GREETS_CONTACT"];
    const G = ["GREETS_OTHER_CONTACT"];
    // Titles in a row, "&" written onto the names, and initials glued to a surname in capitals.
    for (const opening of ["Dr.Mrs.Priya,", "Prof.Dr.Sharma, loved the reel", "Hi Mr.&Mrs. Sharma,", "Dear Mr&Mrs Sharma,", "Dear R.K.SINGH,"]) {
      expect(dm(opening, ["Priya Shah", "Anil Sharma", "R. K. Singh"]), opening).toEqual(D);
    }
    for (const opening of ["Rahul&Priya, loved your reel", "Thanks Rahul&Priya!", "Rahul+Priya, loved your reel"]) {
      expect(dm(opening, ["Priya Shah"]), opening).toEqual(D);
    }
    expect(email("Hi Mr.&Mrs. Sharma,", "Priya Shah", ["Priya Shah", "Anil Sharma"])).toEqual(G);
    expect(email("Thanks Rahul&Priya!", "Neha Rao", ["Rahul Sharma", "Priya Shah", "Neha Rao"])).toEqual(G);
    expect(email("Thanks Rahul&Priya!", "Priya Shah", ["Rahul Sharma", "Priya Shah"])).toEqual([]);
    for (const opening of ["Hi AT&T team!", "Hi Drools R&D team,", "Hi! Call us on +91 99999 99999"]) expect(dm(opening, ["Priya Shah"]), opening).toEqual([]);
    // "Warm greetings" is a greeting.
    expect(dm("Warm greetings from Digital Sukoon, Priya!", ["Priya Shah"])).toEqual(D);
    expect(dm("Warm greetings Priya!", ["Priya Shah"])).toEqual(D);
    expect(dm("Warm greetings from Digital Sukoon!", ["Priya Shah"])).toEqual([]);
    // A possessive on the ji / sir after a name makes it a mention.
    for (const opening of ["Hi Priya ji's team!", "Hi, Priya ji's team!", "Thanks Priya ji's team!", "Thanks Drools Team and Priya ji's team for the collab!", "Thanks Rahul sir's team for the collab!", "Hi Drools Team & Rahul sir's team suggested we write to you."]) {
      expect(dm(opening, ["Priya Shah", "Rahul Sharma"]), opening).toEqual([]);
    }
    expect(email("Thanks Drools Team and Priya ji's team for the collab!", "Rahul Sharma", ["Rahul Sharma", "Priya Shah"])).toEqual([]);
    expect(dm("Hi Priya ji, thanks for the collab!", ["Priya Shah"])).toEqual(D);
    // After "Hi," a name of any length, as nameLength counts it, before the words the greeting carries on with.
    for (const [opening, contact] of [["Hi, R. K. Singh hope you're well", "R. K. Singh"], ["Hi, Rahul Kumar Sharma hope you're well", "Rahul Kumar Sharma"], ["Hi, Zia ul Haq hope you're well", "Zia ul Haq"], ["Hi, Rahul Kumar Sharma ji hope you're well", "Rahul Kumar Sharma"]]) {
      expect(dm(opening, [contact]), opening).toEqual(D);
    }
    // A title after a name a word acts on ends it, and the name after its comma is greeted.
    expect(dm("Hope you met Rahul sir, Priya!", ["Priya Shah"])).toEqual(D);
    expect(dm("Happy with Rahul sir, Priya", ["Priya Shah"])).toEqual(D);
    expect(email("Hi hope you're well Priya sir, Neha!", "Neha Rao", ["Priya Shah", "Neha Rao"])).toEqual([]);
    // A name after a festival is read, with or without a comma; the festival alone greets nobody.
    for (const opening of ["Hope you enjoyed Durga Puja Rahul!", "Hope you enjoyed Ram Navami Rahul ji!", "Hope you enjoyed Children's Day Rahul!", "Hope you enjoyed Diwali Rahul!"]) {
      expect(dm(opening, ["Rahul Sharma"]), opening).toEqual(D);
    }
    expect(dm("Hope you enjoyed Durga Puja Durga ji!", ["Durga Prasad"])).toEqual(D);
    expect(dm("Hope you enjoyed Durga Puja!", ["Durga Prasad"])).toEqual([]);
    expect(dm("Hope you enjoyed Ram Navami!", ["Ram Kapoor"])).toEqual([]);
    // Names are read once and remembered: the answer follows the contacts of each call.
    expect(dm("Hi Rahul,", ["Rahul Sharma"])).toEqual(D);
    expect(dm("Hi Rahul,", ["Priya Shah"])).toEqual([]);
    expect(dm("Hi Rahul,", ["Rahul Sharma"])).toEqual(D);
  });

  it("claims: a preposition or a month before a year makes it a date, even with a rate after it", () => {
    for (const t of ["In March 2025 followers grew 2x.", "Loved your IPL 2026 reel views.", "In 2025 views per day doubled across our pages.", "During FY 2025 users grew.", "Since 2024 followers per post have tripled."]) {
      expect(O.claimsIn(t), t).toEqual([]);
    }
    for (const t of ["Our 2025 views per day.", "Reach Over 2025 Followers With Us"]) expect(O.claimsIn(t), t).toHaveLength(1);
  });

  // ⚠️ These use a number INSIDE the year window (2001 to 2039). With 2000 the year rules are never
  // asked, so the sentences were claims whatever the rules said (review, 2026-12-03).
  it("claims: a year-shaped count stays a claim unless it is clearly a year", () => {
    for (const t of [
      "Our network grows by 2025 followers a day.", "We took a pet brand from 2025 views a day to new heights.", "Up By 2025 Views Per Post",
      "We bring in 2025 users a day.", "In India 2025 followers joined our pages.", "Each of our pages has OVER 2025 active followers.",
      "GET 2025 REAL FOLLOWERS FOR DROOLS", "Seen By Over 2025 Viewers A Day", "Loved By Over 2025 Fans", "2025 view daily", "Our 2025 active followers",
      "Your TOP 2025 active fans", "From 2025 views a day to the top",
    ]) {
      expect(O.claimsIn(t), t).toHaveLength(1);
    }
    for (const t of ["It was slow, but in 2025 views a day doubled.", "- In 2025 views per day doubled", "LOVED YOUR IPL 2026 REEL VIEWS", "March 2025 views a day", "FY 2025 users grew"]) {
      expect(O.claimsIn(t), t).toEqual([]);
    }
    // As the composer, approval and the sender see it: the approver has to tick it.
    const body = `${good.body}\n\nP.S. Our network grows by 2025 followers a day.`;
    expect(O.lintMessage({ ...good, body }, ctx(parties)).warnings.map((w) => w.message)).toContain("“2025 followers a day” is not one of the approved claims.");
  });

  it("claims: spelled-out, vague and glued time frames are part of the claim too", () => {
    const day = ["300M+ views a day"];
    for (const t of [
      "We can get your reel 300M+ views in two hours.", "300M+ views every two hours", "300M+ views in 2hrs", "300M+ views in 24hrs", "300M+ views in 30min",
      "300M+ views within hours", "300M+ views in minutes", "300M+ views in a few hours", "300M+ views every few hours", "300M+ views in half an hour",
      "300M+ views in a couple of hours", "300M+ views overnight",
    ]) {
      expect(O.unapprovedClaims(t, day), t).toHaveLength(1);
    }
    for (const t of ["300M+ views in one day", "300M+ views every single day", "300M+ views a day"]) expect(O.unapprovedClaims(t, day), t).toEqual([]);
    expect(O.unapprovedClaims("1M views in a few hours", ["1M views in a couple of hours"])).toEqual([]);
  });

  it("claims: a year-shaped count after “our” or in a title is still a claim", () => {
    for (const t of ["Our 2025 followers loved your Drools reel.", "Our 2025 views per day.", "Reach Over 2025 Followers With Us", "The 2025 users who joined"]) expect(O.claimsIn(t), t).toHaveLength(1);
    for (const t of ["Your 2026 reel views were great.", "Your Holi 2026 reel views were great.", "Since 2019 users have loved us."]) expect(O.claimsIn(t), t).toEqual([]);
  });

  it("claims: a time frame written any way is part of the claim; a number of days that isn't a rate is not", () => {
    const day = ["300M+ views a day"];
    for (const t of [
      "We get 300M+ views every 2 hours.", "300M+ views every 6 hrs", "300M+ views per 60 minutes", "We get 300M+ hourly views.", "300M+ views per post", "300M+ views/campaign",
      "300M+ views every Sunday", "300M+ views in just 2 hours", "300M+ views in the last 30 days", "300M+ views this month", "300M+ views in the past week",
    ]) {
      expect(O.unapprovedClaims(t, day), t).toHaveLength(1);
    }
    const month = ["210 million views a month"];
    for (const t of ["210 million views/wk", "210 million views a wk", "210 million views per wk", "210 million views/d", "210 million views p.d.", "210 million views/h"]) {
      expect(O.unapprovedClaims(t, month), t).toHaveLength(1);
    }
    for (const t of ["210 million views/mo", "210 million views per mth", "210 million views monthly", "210 million views p.m.", "210 million views every month"]) {
      expect(O.unapprovedClaims(t, month), t).toEqual([]);
    }
    // "365 days a year", "24 hours a day", "3 years running" say how steady it is, not a different rate.
    expect(O.unapprovedClaims("We serve 300M+ views 365 days a year.", day)).toEqual([]);
    expect(O.unapprovedClaims("Our pages deliver 300M+ views 24 hours a day.", day)).toEqual([]);
    expect(O.unapprovedClaims("Our pages have had 2 crore+ followers 3 years running.", ["2 crore+ followers"])).toEqual([]);
  });

  it("claims: a year is not a count, a count that looks like a year still is", () => {
    for (const t of ["Loved your Diwali 2026 fan fest with @droolsindia.", "Congrats on the 2026 user meet!", "Your 2025 play-offs campaign was great.", "Saw your 2026 reader survey.", "In 2025 users grew 3x.", "Your Holi 2026 reel views were great."]) {
      expect(O.claimsIn(t), t).toEqual([]);
    }
    expect(O.claimsIn("We reached 2025 active users in a week.")).toEqual(["2025 active users in a week"]);
    expect(O.claimsIn("Our app crossed 1999 daily users.")).toEqual(["1999 daily users"]);
    expect(O.claimsIn("Reached 2025 unique visitors last month.")).toEqual(["2025 unique visitors last month"]);
  });

  it("claims: only 2001 to 2039 can be a year, and a round count after a month or “In” / “Since” is a claim", () => {
    for (const t of [
      "In March 2000 followers joined our pages after your reel.", "Last May 2000 people watched your reel on our pages.",
      "Since 2000 people a day see our pages, your launch will be noticed.", "In March 2050 followers joined our pages.", "In March 1950 followers joined our pages.",
      "Since 2099 people a day see our pages, your launch will be noticed.", "FY 2000 users grew.", "Your 2000 loyal fans will love it.",
    ]) {
      expect(O.claimsIn(t), t).toHaveLength(1);
    }
    for (const t of ["In March 2025 followers grew 2x.", "Since 2019 users have loved us.", "In 2039 views per day doubled.", "In 2001 views per day doubled.", "By mid-2025 users will double.", "By late 2025 viewers a day had doubled."]) {
      expect(O.claimsIn(t), t).toEqual([]);
    }
    const body = `${good.body}\n\nP.S. In March 2000 followers joined our pages after your reel.`;
    expect(O.lintMessage({ ...good, body }, ctx(parties)).warnings.map((w) => w.message)).toContain("“2000 followers” is not one of the approved claims.");
  });

  it("claims: “her”, “its”, “their” and “his” right before a year-shaped count don't make it a year", () => {
    for (const t of [
      "Last month our pages got her 2025 real followers.", "We got her 2025 organic followers.", "Our Bollywood page and its 2025 loyal fans will see your reel.",
      "Our pages and their 2025 loyal fans will see your reel.", "Our creator Rahul and his 2030 loyal fans will see it.", "We got him 2025 organic followers.",
    ]) {
      expect(O.claimsIn(t), t).toHaveLength(1);
    }
    for (const t of ["Your 2026 reel views were great.", "Loved their IPL 2026 reel views.", "Loved her Holi 2026 reel views.", "Loved his Diwali 2025 reel views."]) expect(O.claimsIn(t), t).toEqual([]);
  });

  it("claims: the mark after a year is not part of it, and “In” / “Since” open a clause after an emoji, a quote or a list number", () => {
    for (const t of [
      "We saw your Drools placement on 19 Nov 2025. People loved it.", "Since 2019, people have trusted our pages.", "In 2025, users on our pages doubled their watch time.",
      "We worked with Drools in 2025. People loved it.", "Hi again 👋 Since 2019 users have loved our pages.", "✅ In 2025 views per day doubled across our pages.",
      "1) In 2025 views per day doubled across our pages.", "“In 2025 views per day doubled,” they said.", "(Since 2019 users have loved us.)", "-In 2025 views per day doubled",
    ]) {
      expect(O.claimsIn(t), t).toEqual([]);
    }
    // A hyphen inside a word is part of it, and a count after "by" stays one across the full stop.
    for (const t of ["Check-in 2025 users a day", "Our opt-in 2025 users a day keep growing.", "Our network grew by 2025. Followers love us."]) {
      expect(O.claimsIn(t), t).toHaveLength(1);
    }
  });

  it("claims: any describing word is read after a number that cannot be a year, unless the number counts something else", () => {
    const found: Array<[string, string]> = [
      ["We got another pet brand 50,000 new followers in a week.", "50,000 new followers in a week"],
      ["Our pages have 5M+ happy users.", "5M+ happy users"],
      ["We reach 3 crore Indian viewers every month.", "3 crore Indian viewers every month"],
      ["Our pages have 10 lakh+ Gen Z viewers.", "10 lakh+ Gen Z viewers"],
      ["We have 2M+ IG followers.", "2M+ IG followers"],
      ["That is 500M+ short video views a day.", "500M+ short video views a day"],
      ["Our pages have 100M+ monthly organic video views.", "100M+ monthly organic video views"],
      ["With 3M+ Instagram and Facebook followers, we can help.", "3M+ Instagram and Facebook followers"],
      ["We have 2M+ women's fashion followers and 8M+ sports fans.", "2M+ women's fashion followers"],
      ["We got them 5000 big fans.", "5000 big fans"],
      // A growth word is read after any number, also one that could be a year.
      ["We got them 2000 new followers in a week.", "2000 new followers in a week"],
      ["That reel brought 2025 more followers.", "2025 more followers"],
    ];
    for (const [t, claim] of found) expect(O.claimsIn(t), t).toContain(claim);
    // The nearest audience word ends the claim.
    expect(O.claimsIn("Our 5M+ followers love our reach.")).toEqual(["5M+ followers"]);
    for (const t of [
      // A plural in between is what the number counts; "for", "who", "that" … start another phrase.
      "We have worked with 200+ brands and reach people across India.", "We work with 50+ creators who reach every corner of India.",
      "With your 1,200 stores and people who love pets, this fits.", "Our 15,000 employees and people who follow us.", "We charge 50,000 for story views on this page.",
      // A number that can be a year reads only the listed words, and a full stop ends the number's phrase.
      "In 1999 our viewers were on TV.", "Diwali 2025 was huge and viewers loved it.", "Loved the Holi 2025 campaign views.", "We paid 50,000. Happy users love it.",
      // A growth word after a year and a comma starts the next clause; "18+" is an age.
      "By 2026, more people will watch reels than TV.", "After Diwali 2025, new followers poured in.", "Our 18+ male audience loves pets.",
    ]) {
      expect(O.claimsIn(t), t).toEqual([]);
    }
    // As the approver sees it, and an approved claim is still only the one that was approved.
    const body = `${good.body}\n\nP.S. Our pages have 5M+ happy users.`;
    expect(O.lintMessage({ ...good, body }, ctx(parties)).warnings.map((w) => w.message)).toEqual(["“5M+ happy users” is not one of the approved claims."]);
    expect(O.unapprovedClaims("We get 300M+ happy views a day.", ["300M+ views a day"])).toEqual(["300M+ happy views a day"]);
    expect(O.unapprovedClaims("We have 5M+ happy users.", ["5M+ happy users"])).toEqual([]);
  });

  it("claims: a figure written after what it counts is a claim too, and an approved claim counts either way round", () => {
    const found: Array<[string, string[]]> = [
      ["Our reach is 500M+ a day.", ["reach is 500M+ a day"]],
      ["We have a reach of 500M+ every day and an audience of 2 crore.", ["reach of 500M+ every day", "audience of 2 crore"]],
      ["Quick numbers:\n• Followers: 25M+\n• Monthly views: 1.2B\n• Reach: 500M+ a day", ["Followers: 25M+", "Monthly views: 1.2B", "Reach: 500M+ a day"]],
      ["Views 1.2B | Followers 25M+ | Reach 500M+ a day", ["Views 1.2B", "Followers 25M+", "Reach 500M+ a day"]],
      ["Our followers (25M+) and views (1.2B) speak for themselves.", ["followers (25M+)", "views (1.2B)"]],
      ["Our pages reach 500M+ a day.", ["reach 500M+ a day"]],
      ["Our pages reach 2 crore Indians every month.", ["reach 2 crore"]],
      ["We speak to an audience of 2 crore Indians.", ["audience of 2 crore"]],
      ["We have a follower base of 25M+.", ["follower base of 25M+"]],
      ["Our views crossed 1B last month.", ["views crossed 1B last month"]],
      // A single figure, and a next label that is not an audience word.
      ["Followers: 2025.", ["Followers: 2025"]],
      ["Followers: 2025. Likes: 5000.", ["Followers: 2025"]],
      ["Followers: 2025. View count: 5000.", ["Followers: 2025", "View count: 5000"]],
      ["Reach: 5,000,000. Views: 2,000,000.", ["Reach: 5,000,000", "Views: 2,000,000"]],
      ["Followers 2000, views 5000 a day", ["2000, views", "views 5000 a day"]],
    ];
    for (const [t, claims] of found) expect(O.claimsIn(t), t).toEqual(claims);
    // The number's own words win: this is the claim "5M+ followers", once.
    expect(O.claimsIn("We reach over 5M+ followers.")).toEqual(["5M+ followers"]);
    for (const t of [
      "Reach us at 98200 12345.", "You can reach me on 98200 12345.", "We reach 100+ brands every month.", "We have a reach of 500+ cities.", "Our viewers are 18+.",
      "Compare the views of 2025 with last year.", "Our reach in 2025 doubled.", "Watch our plays at 1080p.", "Our reach is 5 minutes away.", "Our reach is 10,000% up on last year.",
    ]) {
      expect(O.claimsIn(t), t).toEqual([]);
    }
    // The next number has its own word: this is one claim, not "views 1.2M".
    expect(O.claimsIn("That reel got 5M views 1.2M likes and 30k comments.")).toEqual(["5M views"]);
    const day = ["300M+ views a day"];
    for (const t of ["Daily views: 300M+", "Our pages get views of 300M+ a day.", "We reach over 300M+ views a day.", "Views: 300M+"]) expect(O.unapprovedClaims(t, day), t).toEqual([]);
    expect(O.unapprovedClaims("Hourly views: 300M+", day)).toEqual(["Hourly views: 300M+"]);
    expect(O.unapprovedClaims("Our daily reach is 300M+.", day)).toEqual(["daily reach is 300M+"]);
    expect(O.unapprovedClaims("Views: 500M+ a day", day)).toEqual(["Views: 500M+ a day"]);
    // An admin may write the approved claim label first.
    expect(O.unapprovedClaims("We have 25M+ followers. Followers: 25M+", ["Followers: 25M+"])).toEqual([]);
    // Before a verb the listed word is the subject.
    expect(O.unapprovedClaims("Our network reaches 5M+ a month and our reels reach 5M+ a month.", ["5M+ reach a month"])).toEqual([]);
    const body = `${good.body}\n\nQuick numbers:\n• Followers: 25M+`;
    expect(O.lintMessage({ ...good, body }, ctx(parties)).warnings.map((w) => w.message)).toEqual(["“Followers: 25M+” is not one of the approved claims."]);
  });

  it("claims: a handle, an aside in brackets or a typed dash before “in” / “since”; a platform is not an event", () => {
    for (const [t, claim] of [
      // "_in" and ".in" end a handle or a site: no clause starts there.
      ["Our last reel got @netflix_in 2025 followers in a day.", "2025 followers in a day"],
      ["Our last reel got @mamaearth.in 2025 followers in a day.", "2025 followers in a day"],
      ["We sent amazon.in 2030 visitors last month.", "2030 visitors last month"],
      // An aside closed inside a sentence opens nothing.
      ["Our last reel resulted (so far!) in 2025 followers.", "2025 followers"],
      ["Your launch brought (we counted.) in 2025 users.", "2025 users"],
      // A platform or a page between her / its / their / his and the number is not an event's name.
      ["Last month our pages got her Instagram 2025 real followers.", "2025 real followers"],
      ["We got his YouTube 2030 organic subscribers.", "2030 organic subscribers"],
      ["Our Bollywood page and its Instagram 2025 loyal fans will see your reel.", "2025 loyal fans"],
    ] as Array<[string, string]>) {
      expect(O.claimsIn(t), t).toEqual([claim]);
    }
    for (const t of [
      "Our network grew fast--in 2025 views doubled.", "We have come a long way--since 2019 followers have trusted our pages.", "Our network grew fast -- in 2025 views doubled.",
      "“Great reel!” In 2025 views per day doubled.", "“It was slow,” in 2025 views a day doubled.", "_In 2025 views per day doubled_", "Loved her Holi 2026 reel views.",
    ]) {
      expect(O.claimsIn(t), t).toEqual([]);
    }
  });

  it("claims: every figure in a line of stats is read; a price joined by “and” is not a claim", () => {
    // The figure after a full stop, a comma or a line break is read, so approving the first one never hides it.
    expect(O.unapprovedClaims("Quick numbers: Followers: 1,20,000. Views per reel: 2,00,000.", ["1,20,000 followers"])).toEqual(["Views per reel: 2,00,000"]);
    expect(O.unapprovedClaims("Followers: 25,000, Avg views per reel: 5,00,000.", ["25,000 followers"])).toEqual(["Avg views per reel: 5,00,000"]);
    expect(O.unapprovedClaims("Followers: 1,20,000\nViews per post: 300M+", ["1,20,000 followers", "300M+ views a day"])).toEqual(["Views per post: 300M+"]);
    // A figure nothing can read keeps the warning on its line; a year, a multiple or no figure at all does not.
    expect(O.unapprovedClaims("Followers: 1,20,000. Views per reel this week 2,00,000.", ["1,20,000 followers"])).toHaveLength(1);
    for (const t of ["Followers: 1,20,000. Views doubled in 2025.", "Followers: 1,20,000. Views grew 3x this year.", "Followers: 1,20,000. Views keep growing every month."]) {
      expect(O.unapprovedClaims(t, ["1,20,000 followers"]), t).toEqual([]);
    }
    // A time frame after a full stop glued to the figure is the next figure's.
    expect(O.unapprovedClaims("Followers: 1,20,000. Monthly reach: 2,00,000.", ["1,20,000 followers", "2,00,000 monthly reach"])).toEqual([]);
    expect(O.unapprovedClaims("Followers: 1,20,000. Monthly reach: 2,00,000.", ["1,20,000 followers"])).toEqual(["Monthly reach: 2,00,000"]);
    expect(O.claimsIn("Reach: 19,000. Cities love our content.")).toEqual(["Reach: 19,000"]);
    // A price joined by "and" to what follows.
    for (const t of [
      "Invest ₹50,000 and reach 500M+ a day.", "Spend ₹1.5 lakh and reach 500M+ a day.", "For ₹1,50,000 and a reach of 500M+ a day, your reel goes on 40 pages.",
      "The package is ₹2,00,000 and the reach is 500M+ a day.", "The Diwali package costs ₹75,000 and our reach does the rest.", "Our price is ₹1,20,000 + GST and the views speak for themselves.",
      "Pay just ₹50,000 and real people see your reel.", "Spend ₹50,000 and more people will see your brand.", "Rs. 50,000 and reach 500M+ a day.",
    ]) {
      expect(O.unapprovedClaims(t, ["500M+ reach a day"]), t).toEqual([]);
    }
    // "and" / "or" between describing words is one of them.
    for (const [t, claim] of [
      ["We have a 10M+ and growing audience.", "10M+ and growing audience"], ["We only use pages with 1 lakh or more followers.", "1 lakh or more followers"],
      ["Our 12 crore and counting monthly viewers", "12 crore and counting monthly viewers"], ["Our pages have 50,000 and more followers each.", "50,000 and more followers"],
      ["24 hrs 5000 views", "5000 views"], ["Mrs 5000 followers", "5000 followers"],
    ] as Array<[string, string]>) {
      expect(O.claimsIn(t), t).toEqual([claim]);
    }
  });

  it("claims: a figure after what it counts is read however it is joined, and compared with all its words", () => {
    const found: Array<[string, string]> = [
      ["Our followers have crossed 25M+.", "followers have crossed 25M+"], ["Our reach has crossed 500M+ a day.", "reach has crossed 500M+ a day"],
      ["Our followers stand at 25M+.", "followers stand at 25M+"], ["Our followers grew to 25M+ this year.", "followers grew to 25M+ this year"],
      ["Views per day: 300M+", "Views per day: 300M+"], ["Impressions/month: 1B+", "Impressions/month: 1B+"], ["Followers on Instagram: 25M+", "Followers on Instagram: 25M+"],
      ["Followers: ~25M", "Followers: ~25M"], ["Followers: approx. 25M", "Followers: approx. 25M"], ["Followers: close to 25M", "Followers: close to 25M"],
      ["Reach—500M+ a day", "Reach—500M+ a day"], ["Reach: 2-3 crore a day", "Reach: 2-3 crore a day"], ["Indian viewers: 50M+", "Indian viewers: 50M+"],
      ["Our reach is now at 500M+ a day.", "reach is now at 500M+ a day"], ["Our subscribers have hit 10M.", "subscribers have hit 10M"],
      ["Our followers went past 25M+.", "followers went past 25M+"], ["Our followers have recently crossed 25M+.", "followers have recently crossed 25M+"],
      ["Followers: upwards of 25M", "Followers: upwards of 25M"], ["Views average 2,00,000 per reel.", "Views average 2,00,000 per reel"],
      ["Views on reels: 2,00,000", "Views on reels: 2,00,000"], ["Reach: 2-3 crore views a day", "3 crore views a day"],
    ];
    for (const [t, claim] of found) expect(O.claimsIn(t), t).toEqual([claim]);
    const day = ["300M+ views a day"];
    // Its time frame and describing words are part of it, as in the number-first twin.
    for (const t of ["Views per day: 300M+", "Views a day: 300M+", "Views (per day): 300M+", "Views (a day): 300M+", "Our pages get views of 300M+ a day."]) {
      expect(O.unapprovedClaims(t, day), t).toEqual([]);
    }
    for (const t of ["Views per hour: 300M+", "Views per post: 300M+"]) expect(O.unapprovedClaims(t, day), t).toEqual([t]);
    // Not figures of an audience: a slug, a compound, a range of days or of ages, a phone number.
    for (const t of ["See digitalsukoon.com/case-study/reach-500m-views for more.", "Our follower-1000 club", "Reach: 2-3 days", "Our viewers are 25-34.", "Reach on WhatsApp: 98200 12345"]) {
      expect(O.claimsIn(t), t).toEqual([]);
    }
    expect(O.unapprovedClaims("Paid views: 300M+ a day", day)).toEqual(["Paid views: 300M+ a day"]);
    expect(O.unapprovedClaims("Daily reach 500M+ across 120 pages.", ["500M+ reach a month"])).toEqual(["Daily reach 500M+"]);
    expect(O.unapprovedClaims("Indian viewers: 50M+", ["50M+ viewers"])).toEqual(["Indian viewers: 50M+"]);
    expect(O.unapprovedClaims("Mumbai viewers - 5M+", ["5M+ viewers"])).toEqual(["Mumbai viewers - 5M+"]);
    // In a sentence the word before is often a verb, never a description.
    for (const t of ["Imagine views of 300M+ a day.", "Expect views of 300M+ a day.", "Drive views of 300M+ a day with us.", "Our reels drive views of 300M+ a day."]) {
      expect(O.unapprovedClaims(t, day), t).toEqual([]);
    }
    expect(O.unapprovedClaims("Organic reach 500M+", ["500M+ organic reach"])).toEqual([]);
    expect(O.unapprovedClaims("Monthly reach 1B+ and daily views 300M+.", ["1B+ reach a day", "300M+ views a day"])).toEqual(["Monthly reach 1B+"]);
    expect(O.unapprovedClaims("Instantly reach 500M+ a day.", ["500M+ reach a day"])).toEqual([]);
  });

  it("claims: describing words joined by “&”, “/” or a comma are read; places reached and an age are not audiences", () => {
    for (const [t, claim] of [
      ["We have 3M+ Instagram & Facebook followers.", "3M+ Instagram & Facebook followers"], ["We have 10M+ Instagram, Facebook and YouTube followers.", "10M+ Instagram, Facebook and YouTube followers"],
      ["We have 2M+ IG/FB followers.", "2M+ IG/FB followers"], ["We have 1M+ highly engaged Gen Z viewers.", "1M+ highly engaged Gen Z viewers"],
    ] as Array<[string, string]>) {
      expect(O.claimsIn(t), t).toEqual([claim]);
    }
    // Joined either way, it is the same claim.
    expect(O.unapprovedClaims("We have 3M+ Instagram & Facebook followers.", ["3M+ Instagram and Facebook followers"])).toEqual([]);
    expect(O.unapprovedClaims("We have 3M+ Instagram/Facebook followers.", ["3M+ Instagram and Facebook followers"])).toEqual([]);
    for (const t of [
      "Our network reaches 700+ Indian cities and towns.", "We reach 19,000 pin codes across India.", "We reach 1,500 Indian cities.", "Reach: 700+ cities",
      "Our 18+ audience loves your brand.", "Great work last year.In 2025 views per day doubled.", "Price: ₹50,000 + GST + reel views extra.",
    ]) {
      expect(O.claimsIn(t), t).toEqual([]);
    }
  });

  it("a stray brace is caught in a template and in a message", () => {
    const dbl = { ...tpl("brand-placement"), subject: "Your {{brand_name}} placement", body: "Hi {{brand_name}} Team,\n\nKapil" };
    expect(O.templateProblems(dbl).some((p) => /stray/i.test(p))).toBe(true);
    expect(O.templateProblems({ ...tpl("brand-placement"), body: "Hi {brand_name}} Team,\n\nKapil" }).some((p) => /stray/i.test(p))).toBe(true);
    expect(O.templateProblems(tpl("brand-placement"))).toEqual([]);
    expect(O.lintMessage({ ...good, body: "Hi Drools} Team,\n\nKapil" }, ctx(parties)).errors.map((e) => e.code)).toContain("UNRESOLVED");
  });

  it("naming a party whose link is not verified, or using a name nobody verified, is an error; an unknown handle is a warning", () => {
    const withCeleb: O.LintParty[] = [...parties, { name: "Asha Rao", nameVerified: true, handle: "asharao", linkVerified: false }];
    const r = O.lintMessage({ ...good, body: `Hi Drools Team,\n\nLoved the film with @asharao and Asha Rao.\n\nKapil` }, ctx(withCeleb));
    expect(r.errors.map((e) => e.code).sort()).toEqual(["UNVERIFIED_HANDLE", "UNVERIFIED_LINK"]);
    const unknown = O.lintMessage({ ...good, body: `Hi Drools Team,\n\nLoved the film with @someoneelse.\n\nKapil` }, ctx(parties));
    expect(unknown.warnings.map((w) => w.code)).toEqual(["UNKNOWN_HANDLE"]);
    // The recipient's own name, typed by hand while it is unverified (the templates greet the handle instead).
    const unverifiedName = O.lintMessage(good, ctx([{ ...parties[0], nameVerified: false }]));
    expect(unverifiedName.errors.map((e) => e.code)).toEqual(["UNVERIFIED_NAME"]);
    // Another party's unverified name, too.
    const other = O.lintMessage({ ...good, body: `Hi Drools Team,\n\nLoved the film with Asha Rao.\n\nKapil` }, ctx([...parties, { name: "Asha Rao", nameVerified: false, handle: "asharao", linkVerified: true }]));
    expect(other.errors.map((e) => e.code)).toEqual(["UNVERIFIED_NAME"]);
    const recipientUnverified = O.lintMessage(good, ctx([{ ...parties[0], linkVerified: false }]));
    expect(recipientUnverified.errors.map((e) => e.code)).toEqual(["RECIPIENT_UNVERIFIED"]);
  });

  it("machine-written text may not add a handle, a link or a number that is not in the facts (rule 8)", () => {
    const allowed = { handles: ["droolsindia"], urls: ["https://www.instagram.com/reel/ABC123xyz/"], texts: ["19 Nov", "+91 60001 89766", "300M+ views a day", "Kapil", "Drools"] };
    expect(O.unsupportedFacts(good.body, allowed)).toEqual([]);
    expect(O.unsupportedFacts("See https://www.instagram.com/reel/ABC123xyz", allowed)).toEqual([]);
    expect(O.unsupportedFacts("Hi @droolsindia and @someoneelse", allowed)).toEqual(["mentions @someoneelse"]);
    expect(O.unsupportedFacts("We work with 500 brands", allowed)).toEqual(["uses the number 500"]);
    expect(O.unsupportedFacts("Deck: https://evil.example/deck", allowed)).toEqual(["links to https://evil.example/deck"]);
  });

  it("stays fast on hostile input (every scan is linear)", () => {
    const started = Date.now();
    const hostile = `${"@".repeat(20_000)}${"{".repeat(20_000)}${"9".repeat(20_000)} views ${"a@".repeat(10_000)}${"hope ".repeat(5_000)}`;
    O.extractMentions(hostile);
    O.extractHashtags("#".repeat(50_000));
    O.classifyCampaign({ caption: hostile });
    O.lintMessage({ channel: "email", subject: "s", body: hostile.slice(0, 60_000) }, ctx([{ name: "aaa", nameVerified: false, handle: "aaa", linkVerified: false }]));
    O.unsupportedFacts(hostile, { handles: [], urls: [], texts: [] });
    O.templatize(hostile.slice(0, 20_000), O.resolveVariables(facts()));
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

describe("outreach: do-not-contact entries", () => {
  it("a domain is stored as the part after the @, whatever was pasted", () => {
    const dom = (value: string) => V.outreachSuppressionCreateSchema.safeParse({ kind: "domain", value });
    for (const v of ["drools.com", "www.Drools.com", "https://www.drools.com/in/", "@drools.com", "drools.com."]) {
      const r = dom(v);
      expect(r.success ? r.data.value : r.error.issues[0].message).toBe("drools.com");
    }
    const email = dom("rahul@drools.com");
    expect(email.success).toBe(false);
    expect(email.success ? "" : email.error.issues[0].message).toMatch(/part after the @/);
  });
});

describe("outreach: settings and templates", () => {
  it("the default settings are valid, and every default template passes its own checks", () => {
    const parsed = V.outreachSettingsSchema.safeParse(SETTINGS);
    expect(parsed.success).toBe(true);
    for (const t of SETTINGS.templates) expect(O.templateProblems(t)).toEqual([]);
    // Every recipient type has a template that needs nothing but a greeting and the sender.
    for (const type of O.RECIPIENT_TYPES) {
      const bare = O.resolveVariables(facts({ recipient: { kind: type === "brand" ? "brand" : type === "celebrity" ? "creator" : type === "agency" ? "agency" : "production_house", name: null, nameVerified: false, handle: null, contactName: null }, brand: null, campaign: { date: null, name: null, url: null, product: null } }));
      const c = O.chooseTemplates(SETTINGS.templates, type, "email", bare);
      if (type !== "celebrity") expect(c.usable.length).toBeGreaterThan(0);
    }
  });

  it("refuses a template with an unknown variable, a generic opener or no subject", () => {
    const bad = (over: Partial<O.OutreachTemplate>) => V.outreachSettingsSchema.safeParse({ ...SETTINGS, templates: [{ ...tpl("brand-campaign"), ...over }] });
    expect(bad({ body: "{greeting}\n\nAbout {brand_nam}.\n\n{sender_name}" }).success).toBe(false);
    expect(bad({ body: "{greeting}\n\nHope you are doing well.\n\n{sender_name}" }).success).toBe(false);
    expect(bad({ subject: "" }).success).toBe(false);
    expect(bad({ subject: "", channel: "instagram_dm" }).success).toBe(true);
    expect(bad({ requires: ["not_a_variable"] }).success).toBe(false);
  });

  it("the reach claim must be an approved claim, the window must make sense, keys are unique", () => {
    expect(V.outreachSettingsSchema.safeParse({ ...SETTINGS, networkReach: "1B views a day" }).success).toBe(false);
    expect(V.outreachSettingsSchema.safeParse({ ...SETTINGS, email: { ...SETTINGS.email, windowStart: "18:00", windowEnd: "10:00" } }).success).toBe(false);
    expect(V.outreachSettingsSchema.safeParse({ ...SETTINGS, templates: [tpl("brand-campaign"), tpl("brand-campaign")] }).success).toBe(false);
    expect(V.outreachSettingsSchema.safeParse({ ...SETTINGS, email: { ...SETTINGS.email, dailyCap: 5000 } }).success).toBe(false);
  });

  it("validators normalise what people type", () => {
    const lead = V.outreachLeadCreateSchema.parse({ url: " https://www.instagram.com/reel/ABC123xyz/ ", brandHandle: "@DroolsIndia", brandName: "<b>Drools</b>", creatorHandle: "https://instagram.com/SomeActor/" });
    expect(lead).toMatchObject({ url: "https://www.instagram.com/reel/ABC123xyz/", brandHandle: "droolsindia", brandName: "Drools", creatorHandle: "someactor" });
    expect(V.outreachLeadCreateSchema.safeParse({ notes: "nothing" }).success).toBe(false);
    expect(V.outreachLeadCreateSchema.safeParse({ brandHandle: "not a handle!" }).success).toBe(false);
    expect(V.outreachLeadCreateSchema.safeParse({ brandName: "Drools", adLibraryUrl: "https://example.com/ads" }).success).toBe(false);
    expect(V.outreachSuppressionCreateSchema.parse({ kind: "handle", value: "@DroolsIndia" }).value).toBe("droolsindia");
    expect(V.outreachSuppressionCreateSchema.safeParse({ kind: "domain", value: "not a domain" }).success).toBe(false);
    // A message body is kept as typed: an unfilled "<brand name>" must reach the check, not be stripped.
    expect(V.outreachMessageCreateSchema.parse({ partyId: "00000000-0000-4000-8000-000000000000", channel: "email", body: "Hi <brand name>" }).body).toBe("Hi <brand name>");
  });
});
