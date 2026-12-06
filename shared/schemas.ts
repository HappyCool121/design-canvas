import { z } from "zod";

export const authorRoleSchema = z.enum(["human", "agent"]);
export const noteColorSchema = z.enum(["neutral", "amber", "indigo", "emerald"]);
export const threadStatusSchema = z.enum(["open", "resolved"]);
export const viewportPresetSchema = z.enum([
  "desktop",
  "laptop",
  "tablet",
  "mobile",
  "custom",
  "responsive",
]);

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
  createdBy: authorRoleSchema.default("human"),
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
  createdBy: authorRoleSchema.default("agent"),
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
  x: z.number().finite().optional(),
  y: z.number().finite().optional(),
  width: z.number().min(180).max(3840).optional(),
  height: z.number().min(140).max(3840).optional(),
  createdBy: authorRoleSchema.default("human"),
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
  content: z.string().max(10000).optional(),
  color: noteColorSchema.optional(),
  source: webPreviewSourceSchema.optional(),
  viewportPreset: viewportPresetSchema.optional(),
  viewportWidth: z.number().int().min(240).max(3840).optional(),
  viewportHeight: z.number().int().min(200).max(3840).optional(),
  aspectLocked: z.boolean().optional(),
  bumpRevision: z.boolean().optional(),
});

export const createThreadSchema = z.object({
  anchor: commentAnchorSchema,
  body: z.string().trim().min(1).max(4000),
  author: authorRoleSchema.default("human"),
  authorName: z.string().trim().min(1).max(80).optional(),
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
export type CreateWebPreviewNodeInput = z.infer<typeof createWebPreviewNodeSchema>;
export type UpdateNodeInput = z.infer<typeof updateNodeSchema>;
export type CreateThreadInput = z.infer<typeof createThreadSchema>;
export type CreateMessageInput = z.infer<typeof createMessageSchema>;
export type UpdateThreadInput = z.infer<typeof updateThreadSchema>;
