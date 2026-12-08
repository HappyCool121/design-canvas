import { z } from "zod";

export const authorRoleSchema = z.enum(["human", "agent"]);
export const noteColorSchema = z.enum(["neutral", "amber", "indigo", "emerald"]);
export const groupColorSchema = z.enum(["slate", "indigo", "emerald", "amber", "rose", "violet"]);
export const focusColorSchema = z.enum(["amber", "indigo", "emerald", "rose", "violet", "sky"]);
export const focusRestrictionModeSchema = z.enum(["unrestricted", "write-scoped", "isolated"]);
export const historyEntityKindSchema = z.enum(["canvas", "node", "group", "thread", "focus"]);
export const webPreviewRenderModeSchema = z.enum(["auto", "live", "baked"]);
export const threadStatusSchema = z.enum(["open", "resolved"]);
export const viewportPresetSchema = z.enum([
  "desktop",
  "laptop",
  "tablet",
  "mobile",
  "custom",
  "responsive",
]);

export const imageCropSchema = z
  .object({
    x: z.number().min(0).max(0.98),
    y: z.number().min(0).max(0.98),
    width: z.number().min(0.02).max(1),
    height: z.number().min(0.02).max(1),
  })
  .refine((c) => c.x + c.width <= 1.001 && c.y + c.height <= 1.001, {
    message: "Crop rectangle must fit within [0, 1] image bounds",
  });

export const httpUrlSchema = z
  .string()
  .trim()
  .url("Must be a valid URL")
  .refine((val) => {
    try {
      const parsed = new URL(val);
      return parsed.protocol === "http:" || parsed.protocol === "https:";
    } catch {
      return false;
    }
  }, "Only http:// and https:// URLs are supported");

export const webPreviewSourceSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("url"),
    url: httpUrlSchema,
  }),
  z.object({
    kind: z.literal("html"),
    html: z.string().max(500_000),
    css: z.string().max(200_000).optional(),
  }),
]);

export const commentAnchorSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("node-point"),
    nodeId: z.string().min(1),
    nx: z.number().min(0).max(1),
    ny: z.number().min(0).max(1),
    timestamp: z.number().min(0).max(86400).optional(),
  }),
  z.object({
    kind: z.literal("canvas-point"),
    x: z.number().finite(),
    y: z.number().finite(),
  }),
]);

export const renameCanvasSchema = z.object({
  name: z.string().trim().min(1).max(120),
});

export const createNoteNodeSchema = z.object({
  type: z.literal("note"),
  title: z.string().trim().min(1).max(160).default("Design Note"),
  description: z.string().max(2000).default(""),
  content: z.string().max(10000).default(""),
  color: noteColorSchema.default("amber"),
  x: z.number().finite().default(120),
  y: z.number().finite().default(120),
  width: z.number().min(160).max(1600).default(280),
  height: z.number().min(120).max(1600).default(220),
  groupId: z.string().nullable().optional(),
  createdBy: authorRoleSchema.default("human"),
  createdByName: z.string().trim().min(1).max(80).optional(),
});

export const createImageFromPathSchema = z.object({
  type: z.literal("image-from-path"),
  filePath: z.string().min(1),
  title: z.string().trim().min(1).max(160).optional(),
  description: z.string().max(2000).default(""),
  x: z.number().finite().optional(),
  y: z.number().finite().optional(),
  width: z.number().min(80).max(4000).optional(),
  height: z.number().min(80).max(4000).optional(),
  groupId: z.string().nullable().optional(),
  createdBy: authorRoleSchema.default("agent"),
  createdByName: z.string().trim().min(1).max(80).optional(),
});

export const createVideoFromPathSchema = z.object({
  type: z.literal("video-from-path"),
  filePath: z.string().min(1),
  title: z.string().trim().min(1).max(160).optional(),
  description: z.string().max(2000).default(""),
  x: z.number().finite().optional(),
  y: z.number().finite().optional(),
  width: z.number().min(80).max(4000).optional(),
  height: z.number().min(80).max(4000).optional(),
  loop: z.boolean().optional(),
  muted: z.boolean().optional(),
  groupId: z.string().nullable().optional(),
  createdBy: authorRoleSchema.default("agent"),
  createdByName: z.string().trim().min(1).max(80).optional(),
});

export const createWebPreviewNodeSchema = z.object({
  type: z.literal("web-preview"),
  source: webPreviewSourceSchema,
  title: z.string().trim().min(1).max(160).optional(),
  description: z.string().max(2000).default(""),
  viewportPreset: viewportPresetSchema.default("desktop"),
  viewportWidth: z.number().int().min(240).max(3840).optional(),
  viewportHeight: z.number().int().min(200).max(3840).optional(),
  aspectLocked: z.boolean().optional(),
  renderMode: webPreviewRenderModeSchema.optional(),
  x: z.number().finite().optional(),
  y: z.number().finite().optional(),
  width: z.number().min(180).max(3840).optional(),
  height: z.number().min(140).max(3840).optional(),
  groupId: z.string().nullable().optional(),
  createdBy: authorRoleSchema.default("human"),
  createdByName: z.string().trim().min(1).max(80).optional(),
});

export const updateNodeSchema = z.object({
  title: z.string().trim().min(1).max(160).optional(),
  description: z.string().max(2000).optional(),
  x: z.number().finite().optional(),
  y: z.number().finite().optional(),
  width: z.number().min(80).max(6000).optional(),
  height: z.number().min(60).max(6000).optional(),
  zIndex: z.number().int().optional(),
  bringToFront: z.boolean().optional(),
  groupId: z.string().nullable().optional(),
  content: z.string().max(10000).optional(),
  color: noteColorSchema.optional(),
  source: webPreviewSourceSchema.optional(),
  sourcePatch: z
    .object({
      html: z.string().max(500_000).optional(),
      css: z.string().max(200_000).optional(),
    })
    .optional(),
  viewportPreset: viewportPresetSchema.optional(),
  viewportWidth: z.number().int().min(240).max(3840).optional(),
  viewportHeight: z.number().int().min(200).max(3840).optional(),
  aspectLocked: z.boolean().optional(),
  renderMode: webPreviewRenderModeSchema.optional(),
  bumpRevision: z.boolean().optional(),
  loop: z.boolean().optional(),
  muted: z.boolean().optional(),
  naturalWidth: z.number().int().positive().max(16384).optional(),
  naturalHeight: z.number().int().positive().max(16384).optional(),
  duration: z.number().min(0).max(86400).optional(),
  crop: imageCropSchema.nullable().optional(),
  expectedVersion: z.number().int().min(1).optional(),
});

export const batchMoveNodesSchema = z.object({
  moves: z
    .array(
      z.object({
        id: z.string().min(1),
        x: z.number().finite(),
        y: z.number().finite(),
      }),
    )
    .min(1)
    .max(500),
});

export const createGroupSchema = z.object({
  title: z.string().trim().min(1).max(160).default("Group"),
  description: z.string().max(4000).default(""),
  color: groupColorSchema.default("indigo"),
  nodeIds: z.array(z.string().min(1)).optional(),
  x: z.number().finite().optional(),
  y: z.number().finite().optional(),
  width: z.number().min(220).max(12000).optional(),
  height: z.number().min(160).max(12000).optional(),
  collapsed: z.boolean().optional().default(false),
  createdBy: authorRoleSchema.default("human"),
  createdByName: z.string().trim().min(1).max(80).optional(),
});

export const updateGroupSchema = z.object({
  title: z.string().trim().min(1).max(160).optional(),
  description: z.string().max(4000).optional(),
  color: groupColorSchema.optional(),
  x: z.number().finite().optional(),
  y: z.number().finite().optional(),
  width: z.number().min(220).max(12000).optional(),
  height: z.number().min(160).max(12000).optional(),
  collapsed: z.boolean().optional(),
  zIndex: z.number().int().optional(),
  bringToFront: z.boolean().optional(),
  moveMembersDelta: z
    .object({
      dx: z.number().finite(),
      dy: z.number().finite(),
    })
    .optional(),
  addNodeIds: z.array(z.string().min(1)).optional(),
  removeNodeIds: z.array(z.string().min(1)).optional(),
  fitToMembers: z.boolean().optional(),
  expectedVersion: z.number().int().min(1).optional(),
});

export const setFocusSchema = z.object({
  nodeIds: z.array(z.string().min(1)).optional(),
  groupIds: z.array(z.string().min(1)).optional(),
  note: z.string().max(1000).optional(),
  sessionRef: z.string().trim().min(1).max(120).optional(),
});

export const toggleFocusSchema = z.object({
  nodeIds: z.array(z.string().min(1)).optional(),
  groupIds: z.array(z.string().min(1)).optional(),
  mode: z.enum(["toggle", "add", "remove"]).optional().default("toggle"),
  sessionRef: z.string().trim().min(1).max(120).optional(),
});

export const createFocusSessionSchema = z.object({
  name: z.string().trim().min(1).max(80),
  color: focusColorSchema.optional(),
  nodeIds: z.array(z.string().min(1)).optional().default([]),
  groupIds: z.array(z.string().min(1)).optional().default([]),
  note: z.string().max(1000).optional().default(""),
  restrictionMode: focusRestrictionModeSchema.optional().default("unrestricted"),
  allowCreate: z.boolean().optional().default(true),
  exclusiveWriteLock: z.boolean().optional().default(false),
  assignedAgent: z.string().trim().max(80).nullable().optional(),
  setActive: z.boolean().optional().default(true),
});

export const updateFocusSessionSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  color: focusColorSchema.optional(),
  nodeIds: z.array(z.string().min(1)).optional(),
  groupIds: z.array(z.string().min(1)).optional(),
  note: z.string().max(1000).optional(),
  restrictionMode: focusRestrictionModeSchema.optional(),
  allowCreate: z.boolean().optional(),
  exclusiveWriteLock: z.boolean().optional(),
  assignedAgent: z.string().trim().max(80).nullable().optional(),
  setActive: z.boolean().optional(),
  expectedVersion: z.number().int().min(1).optional(),
});

export const toggleFocusSessionSchema = z.object({
  nodeIds: z.array(z.string().min(1)).optional(),
  groupIds: z.array(z.string().min(1)).optional(),
  mode: z.enum(["toggle", "add", "remove"]).optional().default("toggle"),
});

export const createCheckpointSchema = z.object({
  label: z.string().trim().min(1).max(120),
  note: z.string().max(1000).optional(),
});

export const revertVersionSchema = z.object({
  mode: z.enum(["full", "surgical"]).default("full"),
  entityKind: historyEntityKindSchema.optional(),
  entityId: z.string().min(1).optional(),
  restoreMode: z.enum(["undo-change", "restore-snapshot"]).optional().default("undo-change"),
  includeFocus: z.boolean().optional().default(false),
  expectedHeadVersion: z.number().int().min(1).optional(),
  idempotencyKey: z.string().min(1).max(128).optional(),
});

export const createThreadSchema = z.object({
  anchor: commentAnchorSchema,
  body: z.string().trim().min(1).max(4000),
  author: authorRoleSchema.default("human"),
  authorName: z.string().trim().min(1).max(80).optional(),
  focusSessionId: z.string().nullable().optional(),
});

export const createMessageSchema = z.object({
  body: z.string().trim().min(1).max(4000),
  author: authorRoleSchema.default("human"),
  authorName: z.string().trim().min(1).max(80).optional(),
});

export const updateThreadSchema = z.object({
  status: threadStatusSchema.optional(),
  anchor: commentAnchorSchema.optional(),
});

export type CreateNoteNodeInput = z.infer<typeof createNoteNodeSchema>;
export type CreateImageFromPathInput = z.infer<typeof createImageFromPathSchema>;
export type CreateVideoFromPathInput = z.infer<typeof createVideoFromPathSchema>;
export type CreateWebPreviewNodeInput = z.infer<typeof createWebPreviewNodeSchema>;
export type UpdateNodeInput = z.infer<typeof updateNodeSchema>;
export type BatchMoveNodesInput = z.infer<typeof batchMoveNodesSchema>;
export type CreateGroupInput = z.infer<typeof createGroupSchema>;
export type UpdateGroupInput = z.infer<typeof updateGroupSchema>;
export type SetFocusInput = z.infer<typeof setFocusSchema>;
export type ToggleFocusInput = z.input<typeof toggleFocusSchema>;
export type CreateFocusSessionInput = z.input<typeof createFocusSessionSchema>;
export type UpdateFocusSessionInput = z.infer<typeof updateFocusSessionSchema>;
export type ToggleFocusSessionInput = z.input<typeof toggleFocusSessionSchema>;
export type CreateCheckpointInput = z.infer<typeof createCheckpointSchema>;
export type RevertVersionInput = z.input<typeof revertVersionSchema>;
export type CreateThreadInput = z.infer<typeof createThreadSchema>;
export type CreateMessageInput = z.infer<typeof createMessageSchema>;
export type UpdateThreadInput = z.infer<typeof updateThreadSchema>;
