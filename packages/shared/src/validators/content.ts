import { z } from "zod";
import { safeString, isHttpUrl, HTTP_URL_MESSAGE } from "../utils/sanitize";

export const createContentPostSchema = z.object({
  title: safeString.pipe(z.string().min(2, "Title must be at least 2 characters").max(200)),
  caption: safeString.pipe(z.string().max(5000)).optional(),
  mediaUrls: z.array(z.string().url("Each media URL must be a valid URL").refine(isHttpUrl, HTTP_URL_MESSAGE)).max(10).optional(),
  projectId: z.string().uuid("Invalid project ID"),
  accountId: z.string().uuid("Account is required"),
  scheduledAt: z.string().datetime({ offset: true }),
});

export const updateContentPostSchema = z.object({
  title: safeString.pipe(z.string().min(2).max(200)).optional(),
  caption: safeString.pipe(z.string().max(5000)).nullable().optional(),
  mediaUrls: z.array(z.string().url().refine(isHttpUrl, HTTP_URL_MESSAGE)).max(10).optional(),
  projectId: z.string().uuid().optional(),
  accountId: z.string().uuid().nullable().optional(),
  scheduledAt: z.string().datetime({ offset: true }).nullable().optional(),
});

export const updateContentStatusSchema = z.object({
  status: z.enum([
    "DRAFT",
    "PENDING_APPROVAL",
    "APPROVED",
    "SCHEDULED",
    "PUBLISHED",
    "FAILED",
    "REJECTED",
  ]),
});

export const contentCalendarQuerySchema = z.object({
  year: z.coerce.number().int().min(2020).max(2100),
  month: z.coerce.number().int().min(1).max(12),
  projectId: z.string().uuid().optional(),
});

export const respondContentApprovalSchema = z.object({
  // REVISION_REQUESTED is the client's "Revise": it is not a stored status (no enum value),
  // the post goes back to DRAFT for the team to rework. See respondToContentApproval.
  status: z.enum(["APPROVED", "REJECTED", "REVISION_REQUESTED"]),
  clientNote: z.string().max(2000).optional(),
});

export const addPostCommentSchema = z.object({
  body: z.string().min(1, "Comment body is required").max(5000),
});
