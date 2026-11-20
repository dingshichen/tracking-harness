import { z } from "zod";

export const SessionStatusSchema = z.enum([
  "idle",
  "running",
  "awaiting_approval",
  "awaiting_clarification",
  "awaiting_takeover",
  "paused",
  "error"
]);
export type SessionStatus = z.infer<typeof SessionStatusSchema>;

export const ALLOWED_SESSION_TRANSITIONS: Record<SessionStatus, readonly SessionStatus[]> = {
  idle: ["running", "error"],
  running: [
    "idle",
    "awaiting_approval",
    "awaiting_clarification",
    "awaiting_takeover",
    "paused",
    "error"
  ],
  awaiting_approval: ["running", "paused", "idle", "error"],
  awaiting_clarification: ["running", "paused", "idle", "error"],
  awaiting_takeover: ["running", "paused", "idle", "error"],
  paused: ["running", "idle", "error"],
  error: ["running", "idle"]
};

export function canTransitionSessionStatus(from: SessionStatus, to: SessionStatus): boolean {
  if (from === to) return true;
  return ALLOWED_SESSION_TRANSITIONS[from].includes(to);
}

export function assertValidSessionTransition(from: SessionStatus, to: SessionStatus): void {
  if (!canTransitionSessionStatus(from, to)) {
    throw new Error(`Invalid session status transition: ${from} -> ${to}`);
  }
}

export const SessionGroupSchema = z.object({
  id: z.string(),
  name: z.string(),
  sortOrder: z.number().int().default(0),
  createdAt: z.string(),
  updatedAt: z.string()
});
export type SessionGroup = z.infer<typeof SessionGroupSchema>;

export const SessionSummarySchema = z.object({
  id: z.string(),
  title: z.string(),
  status: SessionStatusSchema,
  workbenchMode: z.enum(["cowork", "code"]).default("cowork"),
  permissionMode: z.enum(["ask", "plan", "code", "auto"]).default("auto"),
  workspaceRoot: z.string(),
  modelId: z.string().optional(),
  lastSeq: z.number().int().nonnegative().default(0),
  isUnread: z.boolean().optional(),
  isPinned: z.boolean().optional(),
  isArchived: z.boolean().optional(),
  groupId: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string()
});
export type SessionSummary = z.infer<typeof SessionSummarySchema>;
