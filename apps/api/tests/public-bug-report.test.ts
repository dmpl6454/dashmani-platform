import { describe, it, expect, vi, beforeEach } from "vitest";
import request from "supertest";

const sendEmail = vi.fn();
vi.mock("../src/services/email.service", async (orig) => ({
  ...(await orig<typeof import("../src/services/email.service")>()),
  sendEmail: (...args: unknown[]) => sendEmail(...args),
}));

import app from "../src/app";
import { bugSiteForHost } from "@dashmani/shared/src/support/bug-report";

const valid = {
  site: "client.digitalsukoon.com (client portal)",
  pageUrl: "https://client.digitalsukoon.com/campaigns/abc",
  severity: "It blocks me",
  whatHappened: "The <b>Pay</b> button does nothing on my phone.",
  steps: "1. Open the campaign\n2. Tap Pay",
  email: "  Priya@Brand.com ",
  device: "Mozilla/5.0 · 390×844",
};

describe("POST /v1/public/bug-reports (2026-12-03)", () => {
  beforeEach(() => {
    sendEmail.mockReset();
    sendEmail.mockResolvedValue({ messageId: "x" });
  });

  it("emails the report to the team with Reply-To = the reporter, HTML stripped and escaped", async () => {
    const res = await request(app).post("/v1/public/bug-reports").send(valid);
    expect(res.status).toBe(201);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    const mail = sendEmail.mock.calls[0][0];
    expect(mail.to).toBe("hello@digitalsukoon.com");
    expect(mail.replyTo).toBe("priya@brand.com");
    expect(mail.subject).toMatch(/^\[Bug\] BLOCKING · client\.digitalsukoon\.com: The Pay button/);
    expect(mail.html).toContain("The Pay button does nothing");
    expect(mail.html).not.toContain("<b>Pay");
    expect(mail.html).toContain("390×844");
  });

  it("needs a known site and severity, a real description and an email", async () => {
    for (const bad of [{ site: "evil.com" }, { severity: "meh" }, { whatHappened: "broken" }, { email: "" }, { email: "nope" }]) {
      expect((await request(app).post("/v1/public/bug-reports").send({ ...valid, ...bad })).status).toBe(400);
    }
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("drops a honeypot submission without sending; 503 when the email can't go", async () => {
    expect((await request(app).post("/v1/public/bug-reports").send({ ...valid, website: "http://spam" })).status).toBe(201);
    expect(sendEmail).not.toHaveBeenCalled();
    sendEmail.mockResolvedValue(null);
    const res = await request(app).post("/v1/public/bug-reports").send({ ...valid, email: "other@brand.com" });
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe("REPORT_NOT_SENT");
  });

  it("maps a hostname to the site list (for the ?site= prefill)", () => {
    expect(bugSiteForHost("www.digitalsukoon.com")).toBe("digitalsukoon.com (website)");
    expect(bugSiteForHost("sales.digitalsukoon.com")).toBe("sales.digitalsukoon.com (sales portal)");
    expect(bugSiteForHost("evil.example")).toBeNull();
  });
});
