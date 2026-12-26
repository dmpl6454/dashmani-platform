import { describe, it, expect, beforeEach } from "vitest";
import request from "supertest";
import app from "../src/app";
import { prisma } from "@dashmani/db";
import { hash } from "bcrypt";
import { createTestUser, createTestRole, generateToken, generateClientToken } from "./helpers";
import "./setup";

describe("Content API", () => {
  let adminToken: string;
  let adminId: string;
  let clientId: string;
  let clientToken: string;
  let projectId: string;
  let platformId: string;
  let accountId: string;

  // accountId + scheduledAt became REQUIRED on content create (2026-05-22,
  // "task/content required fields on create" — Issue 8). Generic payloads use
  // SCHED (June — deliberately outside April so the calendar tests' April
  // day-bucket assertions are never polluted). These tests silently failed for
  // weeks because the fixtures predated that deliberate validation change.
  const SCHED = "2026-06-01T10:00:00.000Z";

  beforeEach(async () => {
    // Create admin role with content + client permissions
    await createTestRole("Admin", [
      { resource: "content", action: "view", scope: "global" },
      { resource: "content", action: "create", scope: "global" },
      { resource: "content", action: "edit", scope: "global" },
      { resource: "content", action: "delete", scope: "global" },
      { resource: "clients", action: "view", scope: "global" },
      { resource: "clients", action: "create", scope: "global" },
    ]);
    const admin = await createTestUser({ roleNames: ["Admin"] });
    adminId = admin.id;
    adminToken = generateToken(admin.id, admin.email, ["Admin"]);

    // Create client
    const passwordHash = await hash("Client@123", 12);
    const client = await prisma.client.create({
      data: {
        companyName: "Content Corp",
        contactName: "Content Client",
        email: "content-client@test.com",
        passwordHash,
        status: "ACTIVE",
      },
    });
    clientId = client.id;

    // Sign the client token directly — logging in here 23 times would trip the
    // per-account login limiter (20/15 min) and 429 from the 21st test on.
    clientToken = generateClientToken(client.id, client.email);

    // Create project
    const project = await prisma.project.create({
      data: { name: "Summer Campaign", clientId: client.id },
    });
    projectId = project.id;

    // Create platform + account
    const platform = await prisma.platform.create({
      data: { name: "Instagram", slug: "instagram" },
    });
    platformId = platform.id;
    const account = await prisma.socialAccount.create({
      data: { handle: "@testbrand", displayName: "Test Brand", platformId: platform.id },
    });
    accountId = account.id;
  });

  describe("POST /v1/content", () => {
    it("creates a content post", async () => {
      const res = await request(app)
        .post("/v1/content")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          title: "Summer Sale Post",
          caption: "Check out our summer deals!",
          projectId,
          accountId,
          scheduledAt: SCHED,
          mediaUrls: ["https://example.com/image1.jpg"],
        });

      expect(res.status).toBe(201);
      expect(res.body.data.title).toBe("Summer Sale Post");
      expect(res.body.data.status).toBe("DRAFT");
      expect(res.body.data.mediaUrls).toEqual(["https://example.com/image1.jpg"]);
      expect(res.body.data.project.id).toBe(projectId);
      expect(res.body.data.account.id).toBe(accountId);
      expect(res.body.data.createdBy.id).toBe(adminId);
    });

    it("creates a content post with scheduled date", async () => {
      const scheduledAt = "2026-04-15T10:00:00.000Z";
      const res = await request(app)
        .post("/v1/content")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          title: "Scheduled Post",
          projectId,
          accountId,
          scheduledAt,
        });

      expect(res.status).toBe(201);
      expect(res.body.data.scheduledAt).toBeDefined();
    });

    it("rejects invalid project ID", async () => {
      const res = await request(app)
        .post("/v1/content")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          title: "Bad Project",
          projectId: "00000000-0000-0000-0000-000000000000",
          accountId,
          scheduledAt: SCHED,
        });

      expect(res.status).toBe(404);
    });
  });

  describe("GET /v1/content", () => {
    it("lists content posts", async () => {
      await request(app)
        .post("/v1/content")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ title: "Post A", projectId, accountId, scheduledAt: SCHED });
      await request(app)
        .post("/v1/content")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ title: "Post B", projectId, accountId, scheduledAt: SCHED });

      const res = await request(app)
        .get("/v1/content")
        .set("Authorization", `Bearer ${adminToken}`);

      expect(res.status).toBe(200);
      expect(res.body.data.length).toBe(2);
    });

    it("filters by status", async () => {
      await request(app)
        .post("/v1/content")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ title: "Draft Post", projectId, accountId, scheduledAt: SCHED });

      const res = await request(app)
        .get("/v1/content?status=DRAFT")
        .set("Authorization", `Bearer ${adminToken}`);

      expect(res.status).toBe(200);
      expect(res.body.data.every((p: any) => p.status === "DRAFT")).toBe(true);
    });

    it("filters by projectId", async () => {
      await request(app)
        .post("/v1/content")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ title: "Project Post", projectId, accountId, scheduledAt: SCHED });

      const res = await request(app)
        .get(`/v1/content?projectId=${projectId}`)
        .set("Authorization", `Bearer ${adminToken}`);

      expect(res.status).toBe(200);
      expect(res.body.data.length).toBe(1);
    });

    it("searches by title", async () => {
      await request(app)
        .post("/v1/content")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ title: "Unique Findable Title", projectId, accountId, scheduledAt: SCHED });
      await request(app)
        .post("/v1/content")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ title: "Other Post", projectId, accountId, scheduledAt: SCHED });

      const res = await request(app)
        .get("/v1/content?search=Findable")
        .set("Authorization", `Bearer ${adminToken}`);

      expect(res.status).toBe(200);
      expect(res.body.data.length).toBe(1);
      expect(res.body.data[0].title).toBe("Unique Findable Title");
    });
  });

  describe("GET /v1/content/:id", () => {
    it("gets a content post by ID", async () => {
      const createRes = await request(app)
        .post("/v1/content")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ title: "Detail Post", projectId, accountId, scheduledAt: SCHED, caption: "Some caption" });

      const res = await request(app)
        .get(`/v1/content/${createRes.body.data.id}`)
        .set("Authorization", `Bearer ${adminToken}`);

      expect(res.status).toBe(200);
      expect(res.body.data.title).toBe("Detail Post");
      expect(res.body.data.caption).toBe("Some caption");
    });

    it("returns 404 for nonexistent ID", async () => {
      const res = await request(app)
        .get("/v1/content/00000000-0000-0000-0000-000000000000")
        .set("Authorization", `Bearer ${adminToken}`);

      expect(res.status).toBe(404);
    });
  });

  describe("PUT /v1/content/:id", () => {
    it("updates a content post", async () => {
      const createRes = await request(app)
        .post("/v1/content")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ title: "Original Title", projectId, accountId, scheduledAt: SCHED });

      const res = await request(app)
        .put(`/v1/content/${createRes.body.data.id}`)
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ title: "Updated Title", caption: "New caption" });

      expect(res.status).toBe(200);
      expect(res.body.data.title).toBe("Updated Title");
      expect(res.body.data.caption).toBe("New caption");
    });
  });

  describe("PUT /v1/content/:id/status", () => {
    it("transitions DRAFT to PENDING_APPROVAL", async () => {
      const createRes = await request(app)
        .post("/v1/content")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ title: "Approval Post", projectId, accountId, scheduledAt: SCHED });

      const res = await request(app)
        .put(`/v1/content/${createRes.body.data.id}/status`)
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ status: "PENDING_APPROVAL" });

      expect(res.status).toBe(200);
      expect(res.body.data.status).toBe("PENDING_APPROVAL");
    });

    it("transitions DRAFT to SCHEDULED (skip approval)", async () => {
      const createRes = await request(app)
        .post("/v1/content")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ title: "Direct Schedule", projectId, accountId, scheduledAt: SCHED });

      const res = await request(app)
        .put(`/v1/content/${createRes.body.data.id}/status`)
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ status: "SCHEDULED" });

      expect(res.status).toBe(200);
      expect(res.body.data.status).toBe("SCHEDULED");
    });

    it("sets publishedAt when transitioning to PUBLISHED", async () => {
      const createRes = await request(app)
        .post("/v1/content")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ title: "Publish Me", projectId, accountId, scheduledAt: SCHED });

      // DRAFT -> SCHEDULED
      await request(app)
        .put(`/v1/content/${createRes.body.data.id}/status`)
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ status: "SCHEDULED" });

      // SCHEDULED -> PUBLISHED
      const res = await request(app)
        .put(`/v1/content/${createRes.body.data.id}/status`)
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ status: "PUBLISHED" });

      expect(res.status).toBe(200);
      expect(res.body.data.status).toBe("PUBLISHED");
      expect(res.body.data.publishedAt).toBeDefined();
    });

    it("rejects invalid status transition", async () => {
      const createRes = await request(app)
        .post("/v1/content")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ title: "Invalid Transition", projectId, accountId, scheduledAt: SCHED });

      // DRAFT -> PUBLISHED is not valid (must go through SCHEDULED)
      const res = await request(app)
        .put(`/v1/content/${createRes.body.data.id}/status`)
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ status: "PUBLISHED" });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("INVALID_TRANSITION");
    });

    it("rejects transition from PUBLISHED", async () => {
      const createRes = await request(app)
        .post("/v1/content")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ title: "Already Published", projectId, accountId, scheduledAt: SCHED });

      // DRAFT -> SCHEDULED -> PUBLISHED
      await request(app)
        .put(`/v1/content/${createRes.body.data.id}/status`)
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ status: "SCHEDULED" });
      await request(app)
        .put(`/v1/content/${createRes.body.data.id}/status`)
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ status: "PUBLISHED" });

      // PUBLISHED -> DRAFT should fail
      const res = await request(app)
        .put(`/v1/content/${createRes.body.data.id}/status`)
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ status: "DRAFT" });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("INVALID_TRANSITION");
    });
  });

  describe("DELETE /v1/content/:id", () => {
    it("deletes a draft content post", async () => {
      const createRes = await request(app)
        .post("/v1/content")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ title: "Delete Me", projectId, accountId, scheduledAt: SCHED });

      const res = await request(app)
        .delete(`/v1/content/${createRes.body.data.id}`)
        .set("Authorization", `Bearer ${adminToken}`);

      expect(res.status).toBe(200);
    });

    it("prevents deleting a published post", async () => {
      const createRes = await request(app)
        .post("/v1/content")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ title: "Published Post", projectId, accountId, scheduledAt: SCHED });

      await request(app)
        .put(`/v1/content/${createRes.body.data.id}/status`)
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ status: "SCHEDULED" });
      await request(app)
        .put(`/v1/content/${createRes.body.data.id}/status`)
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ status: "PUBLISHED" });

      const res = await request(app)
        .delete(`/v1/content/${createRes.body.data.id}`)
        .set("Authorization", `Bearer ${adminToken}`);

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("ALREADY_PUBLISHED");
    });
  });

  describe("GET /v1/content/calendar", () => {
    it("returns content grouped by day for a month", async () => {
      await request(app)
        .post("/v1/content")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          title: "April 10 Post",
          projectId,
          accountId,
          scheduledAt: "2026-04-10T10:00:00.000Z",
        });
      await request(app)
        .post("/v1/content")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          title: "April 10 Post 2",
          projectId,
          accountId,
          scheduledAt: "2026-04-10T14:00:00.000Z",
        });
      await request(app)
        .post("/v1/content")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          title: "April 20 Post",
          projectId,
          accountId,
          scheduledAt: "2026-04-20T09:00:00.000Z",
        });

      const res = await request(app)
        .get("/v1/content/calendar?year=2026&month=4")
        .set("Authorization", `Bearer ${adminToken}`);

      expect(res.status).toBe(200);
      expect(res.body.data.year).toBe(2026);
      expect(res.body.data.month).toBe(4);
      expect(res.body.data.days["2026-04-10"].length).toBe(2);
      expect(res.body.data.days["2026-04-20"].length).toBe(1);
    });
  });

  describe("Client content endpoints", () => {
    it("client sees content for their projects", async () => {
      await request(app)
        .post("/v1/content")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ title: "Client Visible Post", projectId, accountId, scheduledAt: SCHED });

      const res = await request(app)
        .get("/v1/client/content")
        .set("Authorization", `Bearer ${clientToken}`);

      expect(res.status).toBe(200);
      expect(res.body.data.length).toBe(1);
      expect(res.body.data[0].title).toBe("Client Visible Post");
    });

    it("client can approve content in PENDING_APPROVAL status", async () => {
      const createRes = await request(app)
        .post("/v1/content")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ title: "Needs Approval", projectId, accountId, scheduledAt: SCHED });

      // Move to PENDING_APPROVAL
      await request(app)
        .put(`/v1/content/${createRes.body.data.id}/status`)
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ status: "PENDING_APPROVAL" });

      // Client approves
      const res = await request(app)
        .put(`/v1/client/content/${createRes.body.data.id}/respond`)
        .set("Authorization", `Bearer ${clientToken}`)
        .send({ status: "APPROVED" });

      expect(res.status).toBe(200);
      expect(res.body.data.status).toBe("APPROVED");
    });

    it("client can reject content in PENDING_APPROVAL status", async () => {
      const createRes = await request(app)
        .post("/v1/content")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ title: "Reject This", projectId, accountId, scheduledAt: SCHED });

      await request(app)
        .put(`/v1/content/${createRes.body.data.id}/status`)
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ status: "PENDING_APPROVAL" });

      const res = await request(app)
        .put(`/v1/client/content/${createRes.body.data.id}/respond`)
        .set("Authorization", `Bearer ${clientToken}`)
        .send({ status: "REJECTED" });

      expect(res.status).toBe(200);
      expect(res.body.data.status).toBe("REJECTED");
    });

    it("client Revise sends the post back to the team with the note", async () => {
      const createRes = await request(app)
        .post("/v1/content")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ title: "Revise This", projectId, accountId, scheduledAt: SCHED });
      await request(app)
        .put(`/v1/content/${createRes.body.data.id}/status`)
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ status: "PENDING_APPROVAL" });

      const res = await request(app)
        .put(`/v1/client/content/${createRes.body.data.id}/respond`)
        .set("Authorization", `Bearer ${clientToken}`)
        .send({ status: "REVISION_REQUESTED", clientNote: "Please change the opening line." });

      expect(res.status).toBe(200);
      // Not REJECTED: a request for changes goes back to the team as a draft.
      expect(res.body.data.status).toBe("DRAFT");
      const notice = await prisma.notification.findFirst({ where: { userId: createRes.body.data.createdBy.id, title: "Client asked for changes" } });
      expect(notice?.message).toContain("Revise This");
      expect(notice?.message).toContain("Please change the opening line.");
    });

    it("a client rejection carries its note to the author too", async () => {
      const createRes = await request(app)
        .post("/v1/content")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ title: "No Thanks", projectId, accountId, scheduledAt: SCHED });
      await request(app)
        .put(`/v1/content/${createRes.body.data.id}/status`)
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ status: "PENDING_APPROVAL" });
      const res = await request(app)
        .put(`/v1/client/content/${createRes.body.data.id}/respond`)
        .set("Authorization", `Bearer ${clientToken}`)
        .send({ status: "REJECTED", clientNote: "Off brand for us." });
      expect(res.body.data.status).toBe("REJECTED");
      const notice = await prisma.notification.findFirst({ where: { title: "Client rejected a post" } });
      expect(notice?.message).toContain("Off brand for us.");
    });

    it("the calendar files a post under its IST day, not the UTC one", async () => {
      // 30 April 20:00 UTC is 1 May 01:30 in India.
      await request(app)
        .post("/v1/content")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ title: "Late Night Post", projectId, accountId, scheduledAt: "2026-04-30T20:00:00.000Z" });

      const may = await request(app).get("/v1/client/content/calendar?year=2026&month=5").set("Authorization", `Bearer ${clientToken}`);
      expect(may.body.data.days["2026-05-01"]?.length).toBe(1);
      const april = await request(app).get("/v1/client/content/calendar?year=2026&month=4").set("Authorization", `Bearer ${clientToken}`);
      expect(april.body.data.days["2026-04-30"]).toBeUndefined();
    });

    it("client cannot approve content not in PENDING_APPROVAL", async () => {
      const createRes = await request(app)
        .post("/v1/content")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ title: "Still Draft", projectId, accountId, scheduledAt: SCHED });

      const res = await request(app)
        .put(`/v1/client/content/${createRes.body.data.id}/respond`)
        .set("Authorization", `Bearer ${clientToken}`)
        .send({ status: "APPROVED" });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("NOT_PENDING");
    });

    it("client can view content calendar for their projects", async () => {
      await request(app)
        .post("/v1/content")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          title: "Client Calendar Post",
          projectId,
          accountId,
          scheduledAt: "2026-04-15T10:00:00.000Z",
        });

      const res = await request(app)
        .get("/v1/client/content/calendar?year=2026&month=4")
        .set("Authorization", `Bearer ${clientToken}`);

      expect(res.status).toBe(200);
      expect(res.body.data.days["2026-04-15"].length).toBe(1);
    });
  });
});
