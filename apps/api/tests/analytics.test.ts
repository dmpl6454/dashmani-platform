import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import request from "supertest";
import app from "../src/app";
import { createTestUser, createTestRole, generateToken } from "./helpers";
import { prisma } from "@dashmani/db";
import { todayIST, istMidnight, istDayStart } from "@dashmani/shared";
import jwt from "jsonwebtoken";
import "./setup";

// Fake ONLY Date (timers, Prisma and supertest keep real time). setSystemTime is
// explicit so it also wins when Date is already faked. Tokens minted in
// beforeEach at real "now" stay valid: every pinned instant here is in the past.
function pinClock(at: string) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(at));
}

describe("Analytics API", () => {
  let adminToken: string;
  let adminId: string;

  afterEach(() => {
    vi.useRealTimers();
  });

  beforeEach(async () => {
    await createTestRole("Admin", [
      { resource: "analytics", action: "view", scope: "global" },
      { resource: "tasks", action: "create", scope: "global" },
      { resource: "tasks", action: "view", scope: "global" },
    ]);
    const admin = await createTestUser({ roleNames: ["Admin"] });
    adminId = admin.id;
    adminToken = generateToken(admin.id, admin.email, ["Admin"]);
  });

  describe("GET /v1/analytics/overview", () => {
    it("returns overview stats with all zeros for empty database", async () => {
      const res = await request(app)
        .get("/v1/analytics/overview")
        .set("Authorization", `Bearer ${adminToken}`);

      expect(res.status).toBe(200);
      expect(res.body.data).toHaveProperty("totalEmployees");
      expect(res.body.data).toHaveProperty("activeTeams");
      expect(res.body.data).toHaveProperty("presentToday");
      expect(res.body.data).toHaveProperty("tasksCompletedThisMonth");
      expect(res.body.data).toHaveProperty("activeProjects");
      expect(res.body.data).toHaveProperty("pendingApprovals");
      expect(res.body.data).toHaveProperty("contentPublishedThisMonth");
      expect(res.body.data).toHaveProperty("contentScheduledUpcoming");
    });

    it("counts active employees correctly (employeeWhere: non-admin role required)", async () => {
      // The employeeWhere convention (2026-05-22): an "employee" is an ACTIVE,
      // non-deleted user with AT LEAST ONE role that is not Super Admin/Admin.
      // The pure-Admin beforeEach user and role-less users are deliberately
      // excluded. This test asserted 3 (any users) for weeks after that
      // deliberate change and silently failed.
      await createTestRole("Employee", []);
      await createTestUser({ name: "Employee A", email: "a@test.com", roleNames: ["Employee"] });
      await createTestUser({ name: "Employee B", email: "b@test.com", roleNames: ["Employee"] });
      await createTestUser({ name: "No Role User", email: "norole@test.com" }); // excluded — no role

      const res = await request(app)
        .get("/v1/analytics/overview")
        .set("Authorization", `Bearer ${adminToken}`);

      expect(res.status).toBe(200);
      expect(res.body.data.totalEmployees).toBe(2);
    });

    it("counts TOP-LEVEL org units as active teams (countTeams — matches the /teams page)", async () => {
      // countTeams() (2026-05-22, Issue 5) counts top-level org units
      // (parentId null) regardless of type — that is exactly what the /teams
      // page lists. Child units are not counted. The old assertion (TEAM-type
      // only) predated that deliberate change and silently failed.
      const design = await prisma.orgUnit.create({
        data: { name: "Design Team", type: "TEAM" },
      });
      await prisma.orgUnit.create({
        data: { name: "Content Team", type: "TEAM" },
      });
      await prisma.orgUnit.create({
        data: { name: "Marketing Dept", type: "DEPARTMENT" },
      });
      await prisma.orgUnit.create({
        data: { name: "Design Subteam", type: "TEAM", parentId: design.id }, // child — not counted
      });

      const res = await request(app)
        .get("/v1/analytics/overview")
        .set("Authorization", `Bearer ${adminToken}`);

      expect(res.status).toBe(200);
      expect(res.body.data.activeTeams).toBe(3);
    });

    it("counts tasks completed this month", async () => {
      await prisma.task.create({
        data: {
          title: "Done task",
          status: "DONE",
          completedAt: new Date(),
          createdById: adminId,
        },
      });
      await prisma.task.create({
        data: {
          title: "WIP task",
          status: "IN_PROGRESS",
          createdById: adminId,
        },
      });

      const res = await request(app)
        .get("/v1/analytics/overview")
        .set("Authorization", `Bearer ${adminToken}`);

      expect(res.status).toBe(200);
      expect(res.body.data.tasksCompletedThisMonth).toBe(1);
    });

    it("counts a task completed between 00:00 and 05:30 IST on the 1st as this month", async () => {
      // 1 Dec 01:30 IST = 30 Nov 20:00 UTC: the IST month has started, the UTC one has not.
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-11-30T20:00:00Z"));
      try {
        await prisma.task.create({ data: { title: "Night task", status: "DONE", completedAt: new Date(), createdById: adminId } });
        // Completed on 30 Nov IST: last month.
        await prisma.task.create({ data: { title: "Last month", status: "DONE", completedAt: new Date("2026-11-30T18:00:00Z"), createdById: adminId } });
        const res = await request(app).get("/v1/analytics/overview").set("Authorization", `Bearer ${adminToken}`);
        expect(res.status).toBe(200);
        expect(res.body.data.tasksCompletedThisMonth).toBe(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("requires authentication", async () => {
      const res = await request(app).get("/v1/analytics/overview");
      expect(res.status).toBe(401);
    });
  });

  describe("GET /v1/analytics/tasks", () => {
    it("returns task analytics breakdown", async () => {
      await prisma.task.create({
        data: { title: "Task 1", status: "TODO", priority: "HIGH", createdById: adminId },
      });
      await prisma.task.create({
        data: { title: "Task 2", status: "DONE", priority: "MEDIUM", completedAt: new Date(), createdById: adminId },
      });
      await prisma.task.create({
        data: { title: "Task 3", status: "IN_PROGRESS", priority: "HIGH", createdById: adminId },
      });

      const res = await request(app)
        .get("/v1/analytics/tasks")
        .set("Authorization", `Bearer ${adminToken}`);

      expect(res.status).toBe(200);
      expect(res.body.data.totalTasks).toBe(3);
      expect(res.body.data.byStatus).toBeInstanceOf(Array);
      expect(res.body.data.byPriority).toBeInstanceOf(Array);
      expect(res.body.data.completionRate).toBe(33);
    });

    it("calculates overdue tasks", async () => {
      const pastDate = new Date();
      pastDate.setDate(pastDate.getDate() - 5);

      await prisma.task.create({
        data: {
          title: "Overdue task",
          status: "TODO",
          dueDate: pastDate,
          createdById: adminId,
        },
      });

      const res = await request(app)
        .get("/v1/analytics/tasks")
        .set("Authorization", `Bearer ${adminToken}`);

      expect(res.status).toBe(200);
      expect(res.body.data.overdueCount).toBe(1);
    });

    it("returns top assignees", async () => {
      const assignee = await createTestUser({ name: "Designer", email: "designer@test.com" });

      await prisma.task.create({
        data: { title: "Task A", assigneeId: assignee.id, createdById: adminId },
      });
      await prisma.task.create({
        data: { title: "Task B", assigneeId: assignee.id, status: "DONE", completedAt: new Date(), createdById: adminId },
      });

      const res = await request(app)
        .get("/v1/analytics/tasks")
        .set("Authorization", `Bearer ${adminToken}`);

      expect(res.status).toBe(200);
      expect(res.body.data.topAssignees.length).toBeGreaterThan(0);
      expect(res.body.data.topAssignees[0].assigneeName).toBe("Designer");
      expect(res.body.data.topAssignees[0].total).toBe(2);
      expect(res.body.data.topAssignees[0].done).toBe(1);
    });
  });

  describe("GET /v1/analytics/content", () => {
    it("returns content analytics (empty when ContentPost model missing)", async () => {
      const res = await request(app)
        .get("/v1/analytics/content")
        .set("Authorization", `Bearer ${adminToken}`);

      expect(res.status).toBe(200);
      expect(res.body.data.totalPosts).toBe(0);
      expect(res.body.data.byStatus).toBeInstanceOf(Array);
      expect(res.body.data.byPlatform).toBeInstanceOf(Array);
    });
  });

  describe("GET /v1/analytics/projects", () => {
    it("returns project analytics", async () => {
      const { hash } = await import("bcrypt");
      const client = await prisma.client.create({
        data: {
          companyName: "Test Corp",
          contactName: "John",
          email: "john@testcorp.com",
          passwordHash: await hash("Pass123!", 12),
        },
      });

      const project = await prisma.project.create({
        data: { name: "Website Redesign", clientId: client.id, status: "ACTIVE" },
      });

      const task = await prisma.task.create({
        data: { title: "Wireframes", status: "DONE", completedAt: new Date(), createdById: adminId },
      });

      await prisma.projectTask.create({
        data: { projectId: project.id, taskId: task.id },
      });

      const res = await request(app)
        .get("/v1/analytics/projects")
        .set("Authorization", `Bearer ${adminToken}`);

      expect(res.status).toBe(200);
      expect(res.body.data.totalProjects).toBe(1);
      expect(res.body.data.activeProjects).toBe(1);
      expect(res.body.data.projects[0].totalTasks).toBe(1);
      expect(res.body.data.projects[0].completedTasks).toBe(1);
      expect(res.body.data.projects[0].taskCompletionPercent).toBe(100);
    });
  });

  describe("GET /v1/analytics/attendance", () => {
    it("returns attendance analytics", async () => {
      // totalEmployees uses employeeWhere (needs a non-admin role), and the
      // service's "today" is the IST date-key (istMidnight(todayIST())) — a
      // local-midnight Date would land on the wrong DATE row between 12:00 AM
      // and 5:30 AM IST. Mirror both conventions exactly. The clock is pinned
      // so seeding and the request can't straddle IST midnight.
      pinClock("2026-11-15T06:30:00.000Z"); // 15 Nov, 12:00 IST
      await createTestRole("Employee", []);
      const emp = await createTestUser({ name: "Attending Emp", email: "attend@test.com", roleNames: ["Employee"] });

      await prisma.attendance.create({
        data: {
          employeeId: emp.id,
          date: istMidnight(todayIST()),
          status: "PRESENT",
          checkIn: new Date(),
        },
      });

      const res = await request(app)
        .get("/v1/analytics/attendance")
        .set("Authorization", `Bearer ${adminToken}`);

      expect(res.status).toBe(200);
      expect(res.body.data.totalEmployees).toBe(1);
      expect(res.body.data.presentToday).toBe(1);
      expect(res.body.data).toHaveProperty("attendanceRate");
      expect(res.body.data).toHaveProperty("dailyBreakdown");
    });
  });

  describe("GET /v1/client/analytics", () => {
    it("returns analytics scoped to the client", async () => {
      const { hash } = await import("bcrypt");
      const client = await prisma.client.create({
        data: {
          companyName: "Acme Inc",
          contactName: "Jane",
          email: "jane@acme.com",
          passwordHash: await hash("Pass123!", 12),
        },
      });

      const project = await prisma.project.create({
        data: { name: "Social Campaign", clientId: client.id, status: "ACTIVE" },
      });

      // GET /v1/client/analytics deliberately serves getClientContentAnalytics
      // (the client portal /analytics page is CONTENT analytics — totalPosts,
      // postsByStatus, projectSummaries…), NOT the old project/task shape
      // (totalProjects/totalTasks). This test asserted the old shape for weeks
      // after that deliberate switch and silently failed.
      await prisma.contentPost.create({
        data: { title: "Post One", projectId: project.id, createdById: adminId, status: "DRAFT" },
      });
      await prisma.contentPost.create({
        data: { title: "Post Two", projectId: project.id, createdById: adminId, status: "PENDING_APPROVAL" },
      });

      const clientToken = jwt.sign(
        { userId: client.id, email: client.email, type: "client" },
        process.env.JWT_SECRET || "dev-secret",
        { expiresIn: "15m" }
      );

      const res = await request(app)
        .get("/v1/client/analytics")
        .set("Authorization", `Bearer ${clientToken}`);

      expect(res.status).toBe(200);
      expect(res.body.data.totalPosts).toBe(2);
      expect(res.body.data.postsByStatus.DRAFT).toBe(1);
      expect(res.body.data.postsByStatus.PENDING_APPROVAL).toBe(1);
      expect(res.body.data.projectSummaries).toHaveLength(1);
      expect(res.body.data.projectSummaries[0].name).toBe("Social Campaign");
      expect(res.body.data.projectSummaries[0].postCount).toBe(2);
      expect(res.body.data.projectSummaries[0].pendingCount).toBe(1);
    });

    it("does not return other clients data", async () => {
      const { hash } = await import("bcrypt");
      const clientA = await prisma.client.create({
        data: {
          companyName: "Client A",
          contactName: "A",
          email: "a@clients.com",
          passwordHash: await hash("Pass123!", 12),
        },
      });
      const clientB = await prisma.client.create({
        data: {
          companyName: "Client B",
          contactName: "B",
          email: "b@clients.com",
          passwordHash: await hash("Pass123!", 12),
        },
      });

      const projectA = await prisma.project.create({
        data: { name: "Project A", clientId: clientA.id, status: "ACTIVE" },
      });
      const projectB = await prisma.project.create({
        data: { name: "Project B", clientId: clientB.id, status: "ACTIVE" },
      });
      // One post per client — client A must see ONLY their own in every field.
      await prisma.contentPost.create({
        data: { title: "A's Post", projectId: projectA.id, createdById: adminId },
      });
      await prisma.contentPost.create({
        data: { title: "B's Post", projectId: projectB.id, createdById: adminId },
      });

      const tokenA = jwt.sign(
        { userId: clientA.id, email: clientA.email, type: "client" },
        process.env.JWT_SECRET || "dev-secret",
        { expiresIn: "15m" }
      );

      const res = await request(app)
        .get("/v1/client/analytics")
        .set("Authorization", `Bearer ${tokenA}`);

      expect(res.status).toBe(200);
      // Content-analytics shape (see previous test) — the SECURITY intent is
      // unchanged: nothing of client B may leak into client A's payload.
      expect(res.body.data.totalPosts).toBe(1);
      expect(res.body.data.projectSummaries).toHaveLength(1);
      expect(res.body.data.projectSummaries[0].name).toBe("Project A");
    });

    it("requires client authentication", async () => {
      const res = await request(app).get("/v1/client/analytics");
      expect(res.status).toBe(401);
    });
  });

  // ── IST boundaries on TIMESTAMP columns (beyond the overview test above) ──
  // 2026-11-30T19:30Z = 01:00 IST on 1 Dec; the IST month began 2026-11-30T18:30Z.
  // The old comparisons used the DATE key 2026-12-01T00:00Z (05:30 IST).
  describe("IST month/week boundaries on timestamp columns", () => {
    const FIRST_OF_MONTH_0100_IST = "2026-11-30T19:30:00.000Z";
    const JUST_AFTER_MONTH_START = new Date("2026-11-30T18:31:00.000Z"); // 00:01 IST, 1 Dec
    const JUST_BEFORE_MONTH_START = new Date("2026-11-30T18:29:00.000Z"); // 23:59 IST, 30 Nov

    async function seedProject(name: string) {
      const { hash } = await import("bcrypt");
      const client = await prisma.client.create({
        data: { companyName: `${name} Co`, contactName: name, email: `${name.toLowerCase()}@co.com`, passwordHash: await hash("Pass123!", 4) },
      });
      const project = await prisma.project.create({ data: { name, clientId: client.id, status: "ACTIVE" } });
      return { client, project };
    }

    it("istDayStart is the 00:00 IST instant", () => {
      expect(istDayStart("2026-12-01").toISOString()).toBe("2026-11-30T18:30:00.000Z");
    });

    it("task analytics completedThisMonth uses the 00:00 IST month start", async () => {
      pinClock(FIRST_OF_MONTH_0100_IST);
      await prisma.task.create({
        data: { title: "Just after", status: "DONE", completedAt: JUST_AFTER_MONTH_START, createdById: adminId },
      });
      await prisma.task.create({
        data: { title: "Last month", status: "DONE", completedAt: JUST_BEFORE_MONTH_START, createdById: adminId },
      });

      const res = await request(app).get("/v1/analytics/tasks").set("Authorization", `Bearer ${adminToken}`);
      expect(res.status).toBe(200);
      expect(res.body.data.completedThisMonth).toBe(1);
    });

    it("content analytics publishedThisMonth uses the 00:00 IST month start", async () => {
      pinClock(FIRST_OF_MONTH_0100_IST);
      const { project } = await seedProject("Edge");
      await prisma.contentPost.create({
        data: { title: "After", projectId: project.id, createdById: adminId, status: "PUBLISHED", publishedAt: JUST_AFTER_MONTH_START },
      });
      await prisma.contentPost.create({
        data: { title: "Before", projectId: project.id, createdById: adminId, status: "PUBLISHED", publishedAt: JUST_BEFORE_MONTH_START },
      });

      const res = await request(app).get("/v1/analytics/content").set("Authorization", `Bearer ${adminToken}`);
      expect(res.status).toBe(200);
      expect(res.body.data.publishedThisMonth).toBe(1);
    });

    it("client analytics liveThisWeek uses the 00:00 IST week start", async () => {
      // 2026-11-29T20:00Z = 01:30 IST Mon 30 Nov; the IST week (Sun-start) began
      // 00:00 IST Sun 29 Nov = 2026-11-28T18:30Z.
      pinClock("2026-11-29T20:00:00.000Z");
      const { client, project } = await seedProject("Week");
      await prisma.contentPost.create({
        data: { title: "Sun 00:30 IST", projectId: project.id, createdById: adminId, status: "PUBLISHED", publishedAt: new Date("2026-11-28T19:00:00.000Z") },
      });
      await prisma.contentPost.create({
        data: { title: "Sat 23:30 IST", projectId: project.id, createdById: adminId, status: "PUBLISHED", publishedAt: new Date("2026-11-28T18:00:00.000Z") },
      });
      const clientToken = jwt.sign(
        { userId: client.id, email: client.email, type: "client" },
        process.env.JWT_SECRET || "dev-secret",
        { expiresIn: "15m" },
      );

      const res = await request(app).get("/v1/client/analytics").set("Authorization", `Bearer ${clientToken}`);
      expect(res.status).toBe(200);
      expect(res.body.data.liveThisWeek).toBe(1);
    });

    it("client analytics scheduledThisWeek excludes 00:00–05:30 IST on the NEXT week's first day", async () => {
      // Week (IST) = Sun 29 Nov 00:00 IST .. Sun 6 Dec 00:00 IST (= 2026-12-05T18:30Z).
      // Old window ended at 2026-12-06T00:00Z (05:30 IST Sun 6 Dec) and leaked this post in.
      pinClock("2026-11-29T20:00:00.000Z");
      const { client, project } = await seedProject("Next");
      await prisma.contentPost.create({
        data: { title: "Thu", projectId: project.id, createdById: adminId, status: "SCHEDULED", scheduledAt: new Date("2026-12-03T06:30:00.000Z") },
      });
      await prisma.contentPost.create({
        data: { title: "Next Sun 01:00 IST", projectId: project.id, createdById: adminId, status: "SCHEDULED", scheduledAt: new Date("2026-12-05T19:30:00.000Z") },
      });
      const clientToken = jwt.sign(
        { userId: client.id, email: client.email, type: "client" },
        process.env.JWT_SECRET || "dev-secret",
        { expiresIn: "15m" },
      );

      const res = await request(app).get("/v1/client/analytics").set("Authorization", `Bearer ${clientToken}`);
      expect(res.status).toBe(200);
      expect(res.body.data.scheduledThisWeek).toBe(1);
    });
  });
});
