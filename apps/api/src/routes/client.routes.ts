import { Router, Request, Response, NextFunction } from "express";
import { authenticate } from "../middleware/auth";
import { authenticateClient, requireClientOwner } from "../middleware/client-auth";
import { requirePermission } from "../middleware/rbac";
import { validate } from "../middleware/validate";
import { auditLog } from "../middleware/audit-log";
import { clientValidators, contentValidators } from "@dashmani/shared";
import * as clientAuthService from "../services/client-auth.service";
import * as clientTeamService from "../services/client-team.service";
import * as projectService from "../services/project.service";
import * as approvalService from "../services/approval.service";
import * as contentService from "../services/content.service";
import * as clientService from "../services/client.service";
import * as analyticsService from "../services/analytics.service";
import * as clientSocialAccountService from "../services/client-social-account.service";
import { success } from "../utils/response";
import { parsePagination } from "../utils/pagination";
import { prisma } from "@dashmani/db";
import { AppError } from "../middleware/error-handler";
import { uploadDocument, toUploadUrl } from "../middleware/upload";

const router = Router();

// ===== CLIENT AUTH =====

router.post("/client/auth/login", validate(clientValidators.clientLoginSchema), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const result = await clientAuthService.clientLogin(req.body.email, req.body.password);
    return success(res, result);
  } catch (err) { next(err); }
});

router.post("/client/auth/refresh", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const result = await clientAuthService.clientRefresh(req.body.refreshToken);
    return success(res, result);
  } catch (err) { next(err); }
});

router.post("/client/auth/logout", authenticateClient, async (req: Request, res: Response, next: NextFunction) => {
  try {
    await clientAuthService.clientLogout((req as any).client.id, (req as any).client.memberId ?? undefined);
    return success(res, { message: "Logged out" });
  } catch (err) { next(err); }
});

router.post("/client/auth/forgot-password", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { email } = req.body;
    if (!email || typeof email !== "string") {
      return success(res, { message: "If that email exists, a reset link has been sent" });
    }
    await clientAuthService.clientForgotPassword(email.trim().toLowerCase());
    return success(res, { message: "If that email exists, a reset link has been sent" });
  } catch (err) { next(err); }
});

router.post("/client/auth/reset-password", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { token, newPassword } = req.body;
    if (!token || !newPassword || newPassword.length < 8) {
      throw new AppError(400, "VALIDATION_ERROR", "Token and a password of at least 8 characters are required");
    }
    await clientAuthService.clientResetPassword(token, newPassword);
    return success(res, { message: "Password reset successfully" });
  } catch (err) { next(err); }
});

// ===== CLIENT PORTAL ENDPOINTS (client-authenticated) =====

router.get("/client/dashboard", authenticateClient, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const clientId = (req as any).client.id;
    const client = await clientAuthService.getClientById(clientId);
    const projects = await projectService.listProjects({ clientId, limit: 10 });
    const approvals = await approvalService.listApprovals({ clientId, status: "PENDING", limit: 10 });
    return success(res, { client, projects: projects.items, pendingApprovals: approvals.items });
  } catch (err) { next(err); }
});

router.get("/client/projects", authenticateClient, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const clientId = (req as any).client.id;
    const pagination = parsePagination(req.query as any);
    const result = await projectService.listProjects({
      ...pagination,
      clientId,
      status: req.query.status as string,
      search: req.query.search as string,
    });
    return success(res, result.items, result.meta);
  } catch (err) { next(err); }
});

router.get("/client/projects/:id", authenticateClient, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const project = await projectService.getProjectById(req.params.id);
    if (project.client.id !== (req as any).client.id) {
      throw new AppError(403, "FORBIDDEN", "You do not have access to this");
    }
    return success(res, project);
  } catch (err) { next(err); }
});

// POST /v1/client/content/brief  — client-initiated content request (creates a DRAFT ContentPost)
router.post(
  "/client/content/brief",
  authenticateClient,
  validate(clientValidators.createBriefSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const clientId = (req as any).client.id;
      const post = await contentService.createClientBrief(clientId, req.body);
      return success(res, post, undefined, 201);
    } catch (err) { next(err); }
  }
);

// LEGACY: returns the separate `Approval` model. Not consumed by the client portal UI
// (the client portal Approvals page reads `ContentPost` rows with status=PENDING_APPROVAL).
// Retained for admin/internal tooling.
router.get("/client/approvals", authenticateClient, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const clientId = (req as any).client.id;
    const pagination = parsePagination(req.query as any);
    const result = await approvalService.listApprovals({
      ...pagination,
      clientId,
      status: req.query.status as string,
    });
    return success(res, result.items, result.meta);
  } catch (err) { next(err); }
});

router.put("/client/approvals/:id/respond", authenticateClient, validate(clientValidators.respondApprovalSchema), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const clientId = (req as any).client.id;
    const approvalRecord = await prisma.approval.findFirst({
      where: { id: req.params.id },
      select: { project: { select: { clientId: true } } },
    });
    if (!approvalRecord || approvalRecord.project.clientId !== clientId) {
      return next(new AppError(403, "FORBIDDEN", "Access denied"));
    }
    const approval = await approvalService.respondToApproval(req.params.id, req.body.status, req.body.clientNote);
    return success(res, approval);
  } catch (err) { next(err); }
});

// ===== CLIENT CONTENT ENDPOINTS =====

router.get("/client/content", authenticateClient, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const clientId = (req as any).client.id;
    const pagination = parsePagination(req.query as any);
    const result = await contentService.listContentPosts({
      ...pagination,
      clientId,
      projectId: req.query.projectId as string,
      status: req.query.status as string,
      search: req.query.search as string,
    });
    return success(res, result.items, result.meta);
  } catch (err) { next(err); }
});

router.get("/client/content/calendar", authenticateClient, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const clientId = (req as any).client.id;
    const year = Number(req.query.year);
    const month = Number(req.query.month);
    if (!year || !month || month < 1 || month > 12) {
      return success(res, null, undefined, 400);
    }
    const data = await contentService.getCalendarData({
      year,
      month,
      clientId,
      projectId: req.query.projectId as string,
    });
    return success(res, data);
  } catch (err) { next(err); }
});

router.get("/client/content/:id", authenticateClient, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const post = await contentService.getContentPostById(req.params.id);
    if ((post.project as any).client.id !== (req as any).client.id) {
      throw new AppError(403, "FORBIDDEN", "You do not have access to this");
    }
    return success(res, post);
  } catch (err) { next(err); }
});

router.put("/client/content/:id/respond", authenticateClient, validate(contentValidators.respondContentApprovalSchema), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const clientId = (req as any).client.id;
    const post = await contentService.respondToContentApproval(req.params.id, clientId, req.body.status, req.body.clientNote);
    return success(res, post);
  } catch (err) { next(err); }
});

// GET /v1/client/content/:id/comments
router.get("/client/content/:id/comments", authenticateClient, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const clientId = (req as any).client.id;
    const comments = await contentService.getPostComments(req.params.id, clientId);
    return success(res, comments);
  } catch (err) { next(err); }
});

// POST /v1/client/content/:id/comments
router.post(
  "/client/content/:id/comments",
  authenticateClient,
  validate(contentValidators.addPostCommentSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const clientId = (req as any).client.id;
      const comment = await contentService.addPostComment(req.params.id, clientId, req.body.body);
      return success(res, comment, undefined, 201);
    } catch (err) { next(err); }
  }
);

// GET /v1/client/files
router.get("/client/files", authenticateClient, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const clientId = (req as any).client.id;
    const files = await clientService.getClientFiles(clientId, {
      projectId: req.query.projectId as string | undefined,
      search: req.query.search as string | undefined,
    });
    return success(res, files);
  } catch (err) { next(err); }
});

// POST /v1/client/files  — upload a file to a project
router.post(
  "/client/files",
  authenticateClient,
  uploadDocument.single("file"),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const clientId = (req as any).client.id;
      const { projectId } = req.body;

      if (!projectId || typeof projectId !== "string") {
        throw new AppError(400, "VALIDATION_ERROR", "projectId is required");
      }
      if (!req.file) {
        throw new AppError(400, "VALIDATION_ERROR", "No file provided");
      }

      // Verify the project belongs to this client
      const project = await prisma.project.findUnique({
        where: { id: projectId },
        select: { clientId: true, client: { select: { email: true } } },
      });
      if (!project || project.clientId !== clientId) {
        throw new AppError(403, "FORBIDDEN", "Access denied");
      }

      // Resolve the client's email to a User row (ProjectFile.uploadedById → User)
      const clientEmail = project.client?.email;
      if (!clientEmail) throw new AppError(404, "NOT_FOUND", "Client not found");
      const user = await prisma.user.findFirst({ where: { email: clientEmail } });
      if (!user) throw new AppError(400, "NO_USER_ACCOUNT", "No linked user account found for this client");

      const url = toUploadUrl(req.file.path);
      const file = await projectService.addFile(projectId, user.id, {
        name: req.file.originalname,
        url,
        size: req.file.size,
        mimeType: req.file.mimetype,
      });

      return success(res, file, undefined, 201);
    } catch (err) { next(err); }
  }
);

// DELETE /v1/client/files/:id
router.delete("/client/files/:id", authenticateClient, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const clientId = (req as any).client.id;
    const fileRecord = await prisma.projectFile.findUnique({
      where: { id: req.params.id },
      select: { project: { select: { clientId: true } } },
    });
    if (!fileRecord || fileRecord.project.clientId !== clientId) {
      throw new AppError(403, "FORBIDDEN", "Access denied");
    }
    await projectService.deleteFile(req.params.id);
    return success(res, { message: "File deleted" });
  } catch (err) { next(err); }
});

// POST /v1/client/auth/invite-request  (admin only: create an invite for an email)
router.post(
  "/client/auth/invite-request",
  authenticate,
  requirePermission("clients", "create"),
  validate(clientValidators.createInviteSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const invite = await clientAuthService.createInvite(req.body.email);
      return success(res, invite, undefined, 201);
    } catch (err) { next(err); }
  }
);

// POST /v1/client/auth/signup  (public: self-serve account from the website's "Start a campaign";
// rate-limited by authLimiter in app.ts — mounted there because the key reads req.body)
router.post(
  "/client/auth/signup",
  validate(clientValidators.clientSignupSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const result = await clientAuthService.clientSignup(req.body);
      return success(res, result, undefined, 201);
    } catch (err) { next(err); }
  }
);

// GET /v1/client/auth/google/config  (public: whether "Sign in with Google" is set up, and the
// OAuth client id the browser's GIS button needs. Served at runtime so the portal needs no
// rebuild — the deploy script overwrites apps/*/.env.local and would drop a NEXT_PUBLIC_ var.)
router.get("/client/auth/google/config", async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const { googleClientId } = await import("../services/google-id-token");
    const clientId = googleClientId();
    res.setHeader("Cache-Control", "no-store");
    return success(res, { enabled: clientId !== null, clientId });
  } catch (err) { next(err); }
});

// POST /v1/client/auth/google  (public: sign in or sign up with a verified Google ID token;
// rate-limited by authLimiter in app.ts)
router.post(
  "/client/auth/google",
  validate(clientValidators.clientGoogleSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const result = await clientAuthService.clientGoogleSignIn(req.body);
      return success(res, result);
    } catch (err) { next(err); }
  }
);

// POST /v1/client/auth/register  (public: accept invite and set password)
router.post(
  "/client/auth/register",
  validate(clientValidators.clientRegisterSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const result = await clientAuthService.acceptInvite(
        req.body.token,
        req.body.password,
        req.body.contactName
      );
      return success(res, result, undefined, 201);
    } catch (err) { next(err); }
  }
);

// ===== TEAM LOGINS (more than one person per client company) =====

// GET /v1/client/auth/join/:token  (public: who the invite is for, before a password is set)
router.get("/client/auth/join/:token", async (req: Request, res: Response, next: NextFunction) => {
  try {
    res.setHeader("Cache-Control", "no-store");
    return success(res, await clientTeamService.describeInvite(req.params.token));
  } catch (err) { next(err); }
});

// POST /v1/client/auth/join  (public: accept a team invite — set a password, get a session;
// rate-limited by authLimiter in app.ts)
router.post("/client/auth/join", validate(clientValidators.clientJoinSchema), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const member = await clientTeamService.acceptMemberInvite(req.body);
    return success(res, await clientAuthService.issueClientSession(member.client, member), undefined, 201);
  } catch (err) { next(err); }
});

// GET /v1/client/team  (any login of the company may see who else signs in)
router.get("/client/team", authenticateClient, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const team = await clientTeamService.listTeam((req as any).client.id);
    return success(res, { ...team, you: (req as any).client.memberId ?? "owner" });
  } catch (err) { next(err); }
});

const ownerName = async (clientId: string) => {
  const c = await clientAuthService.getClientById(clientId);
  return `${c.contactName} (account owner)`;
};

router.post("/client/team", authenticateClient, requireClientOwner, validate(clientValidators.clientTeamInviteSchema), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const clientId = (req as any).client.id;
    return success(res, await clientTeamService.inviteMember(clientId, req.body, await ownerName(clientId)), undefined, 201);
  } catch (err) { next(err); }
});

// PUT /v1/client/team/me/email — a team login turns its own campaign / invoice emails on or off.
router.put("/client/team/me/email", authenticateClient, validate(clientValidators.clientTeamEmailChoicesSchema), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { id: clientId, memberId } = (req as any).client;
    if (!memberId) throw new AppError(400, "OWNER_ALWAYS_EMAILED", "The account owner always receives campaign and invoice emails.");
    return success(res, await clientTeamService.setMyEmailChoices(clientId, memberId, req.body));
  } catch (err) { next(err); }
});

router.post("/client/team/:memberId/resend", authenticateClient, requireClientOwner, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const clientId = (req as any).client.id;
    return success(res, await clientTeamService.resendInvite(clientId, req.params.memberId, await ownerName(clientId)));
  } catch (err) { next(err); }
});

router.post("/client/team/:memberId/disable", authenticateClient, requireClientOwner, async (req: Request, res: Response, next: NextFunction) => {
  try {
    return success(res, await clientTeamService.disableMember((req as any).client.id, req.params.memberId));
  } catch (err) { next(err); }
});

router.post("/client/team/:memberId/enable", authenticateClient, requireClientOwner, async (req: Request, res: Response, next: NextFunction) => {
  try {
    return success(res, await clientTeamService.enableMember((req as any).client.id, req.params.memberId));
  } catch (err) { next(err); }
});

router.delete("/client/team/:memberId", authenticateClient, requireClientOwner, async (req: Request, res: Response, next: NextFunction) => {
  try {
    return success(res, await clientTeamService.removeMember((req as any).client.id, req.params.memberId));
  } catch (err) { next(err); }
});

// GET /v1/client/analytics
router.get("/client/analytics", authenticateClient, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const clientId = (req as any).client.id;
    const data = await analyticsService.getClientContentAnalytics(clientId);
    return success(res, data);
  } catch (err) { next(err); }
});

// GET /v1/client/social-accounts — the client's connected social accounts (linked to their projects)
router.get("/client/social-accounts", authenticateClient, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const clientId = (req as any).client.id;
    return success(res, await clientSocialAccountService.listClientSocialAccounts(clientId));
  } catch (err) { next(err); }
});

// GET /v1/client/social-accounts/:id — everything held for ONE connected account.
// 404 unless the account is linked to one of this client's projects (never confirms an id exists).
router.get("/client/social-accounts/:id", authenticateClient, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const clientId = (req as any).client.id;
    return success(res, await clientSocialAccountService.getClientSocialAccountDetail(clientId, req.params.id));
  } catch (err) { next(err); }
});

// ===== ADMIN CLIENT MANAGEMENT (employee-authenticated) =====

router.get("/clients", authenticate, requirePermission("clients", "view"), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const pagination = parsePagination(req.query as any);
    const result = await clientAuthService.listClients({
      ...pagination,
      search: req.query.search as string,
      status: req.query.status as string,
    });
    return success(res, result.items, result.meta);
  } catch (err) { next(err); }
});

router.get("/clients/:id", authenticate, requirePermission("clients", "view"), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const client = await clientAuthService.getClientById(req.params.id);
    return success(res, client);
  } catch (err) { next(err); }
});

router.post("/clients", authenticate, requirePermission("clients", "create"), validate(clientValidators.createClientSchema), auditLog("clients", "create"), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const client = await clientAuthService.createClient(req.body);
    return success(res, client, undefined, 201);
  } catch (err) { next(err); }
});

router.put("/clients/:id", authenticate, requirePermission("clients", "edit"), validate(clientValidators.updateClientSchema), auditLog("clients", "update"), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const client = await clientAuthService.updateClient(req.params.id, req.body);
    return success(res, client);
  } catch (err) { next(err); }
});

export default router;
