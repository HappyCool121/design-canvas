import crypto from "node:crypto";
import type {
  AuthorRole,
  CanvasDocument,
  CanvasVersionSummary,
  CommentAnchor,
  FocusSession,
  HistoryEntityKind,
  VersionActor,
} from "../shared/types.js";

export type SandboxErrorCode =
  | "SANDBOX_READ_DENIED"
  | "SANDBOX_WRITE_DENIED"
  | "SANDBOX_CREATE_DENIED"
  | "EXCLUSIVE_LOCK_CONFLICT"
  | "SANDBOX_ESCAPE_DENIED"
  | "SESSION_NOT_FOUND"
  | "VERSION_CONFLICT";

export class SandboxError extends Error {
  public readonly statusCode: number;
  public readonly code: SandboxErrorCode;
  public readonly conflictSession?: {
    id: string;
    name: string;
    assignedAgent?: string | null;
  };

  constructor(
    message: string,
    statusCode: number,
    code: SandboxErrorCode,
    conflictSession?: FocusSession | null,
  ) {
    super(message);
    this.name = "SandboxError";
    this.statusCode = statusCode;
    this.code = code;
    if (conflictSession) {
      this.conflictSession = {
        id: conflictSession.id,
        name: conflictSession.name,
        assignedAgent: conflictSession.assignedAgent ?? null,
      };
    }
  }
}

export interface ActorContext {
  role: AuthorRole;
  agentName?: string;
  /** Optional stable principal identifier (derived from verified capability token or agent session) */
  principalId?: string;
  /** Hard-bound focus session from transport (URL query, HTTP header, signed capability, or stdio env/flag) */
  boundFocusSession?: string;
  /** Soft/cooperative focus session passed via tool arguments */
  requestedFocusSession?: string;
  /** True when the transport bound this connection to a specific focus session */
  isHardBound: boolean;
  /** Optional board ID cryptographically bound via signed capability token */
  boundBoardId?: string;
  /** Optional single-node restriction (e.g. short-lived internal preview capture capability) */
  boundNodeId?: string;
  /** True when the actor identity was derived from a verified signed capability token */
  authenticatedByCapability?: boolean;
}

export interface CapabilityClaims {
  role: "human" | "agent";
  boardId?: string;
  focusSessionId?: string;
  agentName?: string;
  principalId?: string;
  nodeId?: string;
  jti?: string;
  sessionCookie?: boolean;
  port?: number;
  iat: number;
  exp?: number;
}

export const ORCA_SESSION_COOKIE_NAME = "dc_orca_session";

export function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf-8");
  const bufB = Buffer.from(b, "utf-8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function parseCookieHeader(cookieHeader: string | undefined, name: string): string | undefined {
  if (!cookieHeader) return undefined;
  const parts = cookieHeader.split(";");
  for (const part of parts) {
    const eqIdx = part.indexOf("=");
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim();
    if (key !== name) continue;
    const rawVal = part.slice(eqIdx + 1).trim();
    if (!rawVal) return undefined;
    try {
      return decodeURIComponent(rawVal);
    } catch {
      return rawVal;
    }
  }
  return undefined;
}

const CAPABILITY_PREFIX = "dc1";

export function createCapabilitySecret(): string {
  return crypto.randomBytes(32).toString("hex");
}

export function issueCapabilityToken(
  secret: string,
  claims: Omit<CapabilityClaims, "iat"> & { iat?: number },
): string {
  if (!secret) {
    throw new Error("Capability secret is required to issue a token.");
  }
  const jti = claims.jti?.trim() || crypto.randomBytes(6).toString("hex");
  const normalized: CapabilityClaims = {
    role: claims.role,
    ...(claims.boardId ? { boardId: claims.boardId.trim() } : {}),
    ...(claims.focusSessionId ? { focusSessionId: claims.focusSessionId.trim() } : {}),
    ...(claims.agentName ? { agentName: claims.agentName.trim() } : {}),
    ...(claims.principalId ? { principalId: claims.principalId.trim() } : {}),
    ...(claims.nodeId ? { nodeId: claims.nodeId.trim() } : {}),
    ...(claims.sessionCookie === true ? { sessionCookie: true } : {}),
    ...(typeof claims.port === "number" && Number.isInteger(claims.port) && claims.port > 0
      ? { port: claims.port }
      : {}),
    jti,
    iat: typeof claims.iat === "number" && Number.isFinite(claims.iat) ? claims.iat : Math.floor(Date.now() / 1000),
    ...(typeof claims.exp === "number" && Number.isFinite(claims.exp) ? { exp: claims.exp } : {}),
  };
  const payloadB64 = Buffer.from(JSON.stringify(normalized), "utf-8").toString("base64url");
  const sigB64 = crypto.createHmac("sha256", secret).update(payloadB64).digest("base64url");
  return `${CAPABILITY_PREFIX}.${payloadB64}.${sigB64}`;
}

export function issueOrcaSessionCookie(secret: string, port: number, ttlSeconds = 12 * 60 * 60): string {
  if (!Number.isInteger(port) || port <= 0) {
    throw new Error("Valid bound port is required to issue an Orca session cookie.");
  }
  return issueCapabilityToken(secret, {
    role: "human",
    sessionCookie: true,
    port,
    exp: Math.floor(Date.now() / 1000) + ttlSeconds,
  });
}

export function verifyOrcaSessionCookie(
  secret: string | null | undefined,
  cookieValue: string | null | undefined,
  expectedPort: number,
): CapabilityClaims | null {
  if (!Number.isInteger(expectedPort) || expectedPort <= 0) return null;
  const claims = verifyCapabilityToken(secret, cookieValue);
  if (!claims) return null;
  if (claims.role !== "human" || claims.sessionCookie !== true) return null;
  if (claims.nodeId || claims.boardId || claims.focusSessionId) return null;
  if (claims.port !== expectedPort) return null;
  return claims;
}

export function verifyCapabilityToken(
  secret: string | null | undefined,
  token: string | null | undefined,
): CapabilityClaims | null {
  if (!secret || !token || typeof token !== "string") return null;
  const trimmed = token.trim();
  if (!trimmed) return null;
  const parts = trimmed.split(".");
  if (parts.length !== 3 || parts[0] !== CAPABILITY_PREFIX) return null;
  const [, payloadB64, sigB64] = parts;
  if (!payloadB64 || !sigB64) return null;

  const expectedSig = crypto.createHmac("sha256", secret).update(payloadB64).digest("base64url");
  const providedBuf = Buffer.from(sigB64, "utf-8");
  const expectedBuf = Buffer.from(expectedSig, "utf-8");
  if (providedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(providedBuf, expectedBuf)) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf-8"));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  if (obj.role !== "human" && obj.role !== "agent") return null;
  if (typeof obj.iat !== "number" || !Number.isFinite(obj.iat)) return null;
  if (obj.exp !== undefined) {
    if (typeof obj.exp !== "number" || !Number.isFinite(obj.exp)) return null;
    const now = obj.exp < 1e12 ? Date.now() / 1000 : Date.now();
    if (now > obj.exp) return null;
  }
  if (obj.boardId !== undefined && typeof obj.boardId !== "string") return null;
  if (obj.focusSessionId !== undefined && typeof obj.focusSessionId !== "string") return null;
  if (obj.agentName !== undefined && typeof obj.agentName !== "string") return null;
  if (obj.principalId !== undefined && typeof obj.principalId !== "string") return null;
  if (obj.nodeId !== undefined && typeof obj.nodeId !== "string") return null;
  if (obj.jti !== undefined && typeof obj.jti !== "string") return null;
  if (obj.sessionCookie !== undefined && typeof obj.sessionCookie !== "boolean") return null;
  if (obj.port !== undefined && (typeof obj.port !== "number" || !Number.isInteger(obj.port) || obj.port <= 0)) {
    return null;
  }

  return {
    role: obj.role,
    ...(obj.boardId?.trim() ? { boardId: obj.boardId.trim() } : {}),
    ...(obj.focusSessionId?.trim() ? { focusSessionId: obj.focusSessionId.trim() } : {}),
    ...(obj.agentName?.trim() ? { agentName: obj.agentName.trim() } : {}),
    ...(obj.principalId?.trim() ? { principalId: obj.principalId.trim() } : {}),
    ...(obj.nodeId?.trim() ? { nodeId: obj.nodeId.trim() } : {}),
    ...(obj.jti?.trim() ? { jti: obj.jti.trim() } : {}),
    ...(obj.sessionCookie === true ? { sessionCookie: true } : {}),
    ...(typeof obj.port === "number" ? { port: obj.port } : {}),
    iat: obj.iat,
    ...(typeof obj.exp === "number" ? { exp: obj.exp } : {}),
  };
}

export function actorFromCapabilityClaims(claims: CapabilityClaims): ActorContext {
  const isAgent = claims.role === "agent";
  const principalId =
    claims.principalId?.trim() ||
    `cap:${claims.role}:${crypto
      .createHash("sha256")
      .update(
        JSON.stringify({
          role: claims.role,
          boardId: claims.boardId ?? null,
          focusSessionId: claims.focusSessionId ?? null,
          agentName: claims.agentName ?? null,
          nodeId: claims.nodeId ?? null,
          jti: claims.jti ?? null,
          iat: claims.iat,
          exp: claims.exp ?? null,
        }),
      )
      .digest("hex")
      .slice(0, 16)}`;
  return {
    role: claims.role,
    agentName: claims.agentName || (isAgent ? "Design Agent" : "You"),
    principalId,
    boundFocusSession: claims.focusSessionId,
    isHardBound: isAgent && Boolean(claims.focusSessionId),
    boundBoardId: claims.boardId,
    boundNodeId: claims.nodeId,
    authenticatedByCapability: true,
  };
}

export const HUMAN_ACTOR: ActorContext = {
  role: "human",
  agentName: "You",
  isHardBound: false,
};

export interface SessionScope {
  groupIds: Set<string>;
  nodeIds: Set<string>;
  threadIds: Set<string>;
}

export function normalizeAgentActor(
  baseActor?: ActorContext,
  overrides?: { focusSession?: string; agentName?: string },
): ActorContext {
  if (baseActor && baseActor.role === "human" && !overrides?.focusSession && !overrides?.agentName) {
    return baseActor;
  }
  const role: AuthorRole = baseActor?.role ?? "agent";
  const isHardBound = Boolean(baseActor?.isHardBound && baseActor?.boundFocusSession);
  const agentName =
    overrides?.agentName?.trim() ||
    baseActor?.agentName?.trim() ||
    (role === "human" ? "You" : "Design Agent");

  return {
    role,
    agentName,
    principalId: baseActor?.principalId,
    boundFocusSession: baseActor?.boundFocusSession,
    requestedFocusSession: overrides?.focusSession?.trim() || baseActor?.requestedFocusSession,
    isHardBound,
    boundBoardId: baseActor?.boundBoardId,
    boundNodeId: baseActor?.boundNodeId,
    authenticatedByCapability: baseActor?.authenticatedByCapability,
  };
}

export function findFocusSession(doc: CanvasDocument, ref?: string | null): FocusSession | null {
  if (!ref || !ref.trim()) return null;
  const trimmed = ref.trim();
  const byId = doc.focusSessions.find((s) => s.id === trimmed);
  if (byId) return byId;
  const lower = trimmed.toLowerCase();
  return doc.focusSessions.find((s) => s.name.trim().toLowerCase() === lower) ?? null;
}

export function resolveEffectiveFocusSession(
  doc: CanvasDocument,
  actor?: ActorContext | null,
): FocusSession | null {
  if (!actor || actor.role === "human") {
    return actor?.requestedFocusSession ? findFocusSession(doc, actor.requestedFocusSession) : null;
  }

  if (actor.isHardBound) {
    const boundRef = actor.boundFocusSession;
    const bound = findFocusSession(doc, boundRef);
    if (!bound) {
      throw new SandboxError(
        `Bound focus session "${boundRef}" does not exist on this canvas. Access denied (fail-closed).`,
        403,
        "SESSION_NOT_FOUND",
      );
    }
    if (actor.requestedFocusSession) {
      const requested = findFocusSession(doc, actor.requestedFocusSession);
      if (!requested || requested.id !== bound.id) {
        throw new SandboxError(
          `This agent connection is sandboxed to focus session "${bound.name}" (${bound.id}) and cannot switch to "${actor.requestedFocusSession}".`,
          403,
          "SANDBOX_ESCAPE_DENIED",
          bound,
        );
      }
    }
    return bound;
  }

  if (actor.requestedFocusSession) {
    const requested = findFocusSession(doc, actor.requestedFocusSession);
    if (!requested) {
      throw new SandboxError(
        `Focus session "${actor.requestedFocusSession}" not found.`,
        404,
        "SESSION_NOT_FOUND",
      );
    }
    return requested;
  }

  return null;
}

export function getSessionScope(doc: CanvasDocument, session: FocusSession): SessionScope {
  const groupIds = new Set(session.groupIds);
  const nodeIds = new Set(session.nodeIds);

  for (const node of doc.nodes) {
    if (node.groupId && groupIds.has(node.groupId)) {
      nodeIds.add(node.id);
    }
  }

  const threadIds = new Set<string>();
  for (const thread of doc.threads) {
    if (thread.anchor.kind === "node-point" && nodeIds.has(thread.anchor.nodeId)) {
      threadIds.add(thread.id);
    } else if (thread.anchor.kind === "canvas-point" && thread.focusSessionId === session.id) {
      threadIds.add(thread.id);
    }
  }

  return { groupIds, nodeIds, threadIds };
}

export function findExclusiveLockConflict(
  doc: CanvasDocument,
  entityKind: "node" | "group" | "thread",
  entityId: string,
  actorSessionId?: string | null,
): FocusSession | null {
  for (const session of doc.focusSessions) {
    if (!session.exclusiveWriteLock) continue;
    if (actorSessionId && session.id === actorSessionId) continue;
    const scope = getSessionScope(doc, session);
    if (entityKind === "node" && scope.nodeIds.has(entityId)) return session;
    if (entityKind === "group" && scope.groupIds.has(entityId)) return session;
    if (entityKind === "thread" && scope.threadIds.has(entityId)) return session;
  }
  return null;
}

function formatLockMessage(kind: string, id: string, lockSession: FocusSession): string {
  const owner = lockSession.assignedAgent ? ` (assigned to "${lockSession.assignedAgent}")` : "";
  return `${kind} "${id}" is exclusively write-locked by focus session "${lockSession.name}"${owner}. You have read-only access to it.`;
}

export function isScopedRestriction(session: FocusSession | null): boolean {
  return Boolean(session && (session.restrictionMode === "write-scoped" || session.restrictionMode === "isolated"));
}

export function assertCanReadNode(doc: CanvasDocument, actor: ActorContext | undefined, nodeId: string): FocusSession | null {
  if (!actor || actor.role === "human") return null;
  const session = resolveEffectiveFocusSession(doc, actor);
  if (session?.restrictionMode === "isolated") {
    const scope = getSessionScope(doc, session);
    if (!scope.nodeIds.has(nodeId)) {
      throw new SandboxError(
        `Access denied: node "${nodeId}" is outside isolated focus session "${session.name}".`,
        403,
        "SANDBOX_READ_DENIED",
        session,
      );
    }
  }
  return session;
}

export function assertCanReadGroup(doc: CanvasDocument, actor: ActorContext | undefined, groupId: string): FocusSession | null {
  if (!actor || actor.role === "human") return null;
  const session = resolveEffectiveFocusSession(doc, actor);
  if (session?.restrictionMode === "isolated") {
    const scope = getSessionScope(doc, session);
    if (!scope.groupIds.has(groupId)) {
      throw new SandboxError(
        `Access denied: group "${groupId}" is outside isolated focus session "${session.name}".`,
        403,
        "SANDBOX_READ_DENIED",
        session,
      );
    }
  }
  return session;
}

export function assertCanReadThread(doc: CanvasDocument, actor: ActorContext | undefined, threadId: string): FocusSession | null {
  if (!actor || actor.role === "human") return null;
  const session = resolveEffectiveFocusSession(doc, actor);
  if (session?.restrictionMode === "isolated") {
    const scope = getSessionScope(doc, session);
    if (!scope.threadIds.has(threadId)) {
      throw new SandboxError(
        `Access denied: comment thread "${threadId}" is outside isolated focus session "${session.name}".`,
        403,
        "SANDBOX_READ_DENIED",
        session,
      );
    }
  }
  return session;
}

export function filterDocumentForActor(doc: CanvasDocument, actor?: ActorContext): CanvasDocument {
  if (!actor || actor.role === "human") return structuredClone(doc);
  const session = resolveEffectiveFocusSession(doc, actor);
  if (!session || session.restrictionMode !== "isolated") {
    return structuredClone(doc);
  }

  const scope = getSessionScope(doc, session);
  const cloned = structuredClone(doc);
  cloned.groups = cloned.groups.filter((g) => scope.groupIds.has(g.id));
  cloned.nodes = cloned.nodes.filter((n) => scope.nodeIds.has(n.id));
  cloned.threads = cloned.threads.filter((t) => scope.threadIds.has(t.id));
  cloned.focusSessions = cloned.focusSessions.filter((s) => s.id === session.id);
  cloned.activeFocusSessionId = session.id;
  cloned.focus = {
    nodeIds: [...session.nodeIds],
    groupIds: [...session.groupIds],
    note: session.note,
    updatedAt: session.updatedAt,
  };
  return cloned;
}

export function filterHistorySummariesForActor(
  doc: CanvasDocument,
  summaries: CanvasVersionSummary[],
  actor?: ActorContext,
): CanvasVersionSummary[] {
  if (!actor || actor.role === "human") return summaries;
  const session = resolveEffectiveFocusSession(doc, actor);
  if (!session || session.restrictionMode !== "isolated") return summaries;

  const scope = getSessionScope(doc, session);
  return summaries.filter((entry) => {
    if (entry.actor.focusSessionId === session.id) return true;
    if (entry.isCheckpoint && entry.affectedEntities.length === 0) return true;
    return entry.affectedEntities.some((ref) => {
      if (ref.kind === "node") return scope.nodeIds.has(ref.id);
      if (ref.kind === "group") return scope.groupIds.has(ref.id);
      if (ref.kind === "thread") return scope.threadIds.has(ref.id);
      if (ref.kind === "focus") return ref.id === session.id;
      return false;
    });
  });
}

export function assertCanRenameCanvas(doc: CanvasDocument, actor?: ActorContext): FocusSession | null {
  if (!actor || actor.role === "human") return null;
  const session = resolveEffectiveFocusSession(doc, actor);
  if (isScopedRestriction(session)) {
    throw new SandboxError(
      `Renaming the board is not permitted in ${session!.restrictionMode} focus session "${session!.name}".`,
      403,
      "SANDBOX_WRITE_DENIED",
      session,
    );
  }
  return session;
}

export function assertCanMutateNode(
  doc: CanvasDocument,
  actor: ActorContext | undefined,
  nodeId: string,
  options?: { targetGroupId?: string | null },
): FocusSession | null {
  if (!actor || actor.role === "human") return null;
  const session = resolveEffectiveFocusSession(doc, actor);

  const lockConflict = findExclusiveLockConflict(doc, "node", nodeId, session?.id);
  if (lockConflict) {
    throw new SandboxError(formatLockMessage("Node", nodeId, lockConflict), 409, "EXCLUSIVE_LOCK_CONFLICT", lockConflict);
  }

  if (options?.targetGroupId) {
    const groupLock = findExclusiveLockConflict(doc, "group", options.targetGroupId, session?.id);
    if (groupLock) {
      throw new SandboxError(
        formatLockMessage("Target group", options.targetGroupId, groupLock),
        409,
        "EXCLUSIVE_LOCK_CONFLICT",
        groupLock,
      );
    }
  }

  if (isScopedRestriction(session)) {
    const scope = getSessionScope(doc, session!);
    if (!scope.nodeIds.has(nodeId)) {
      throw new SandboxError(
        `Write denied: node "${nodeId}" is outside ${session!.restrictionMode} focus session "${session!.name}".`,
        403,
        "SANDBOX_WRITE_DENIED",
        session,
      );
    }
    if (options?.targetGroupId && !scope.groupIds.has(options.targetGroupId)) {
      throw new SandboxError(
        `Write denied: cannot move node "${nodeId}" into group "${options.targetGroupId}" outside focus session "${session!.name}".`,
        403,
        "SANDBOX_WRITE_DENIED",
        session,
      );
    }
  }

  return session;
}

export function assertCanMutateGroup(
  doc: CanvasDocument,
  actor: ActorContext | undefined,
  groupId: string,
  options?: { addNodeIds?: string[]; removeNodeIds?: string[]; deleteMembers?: boolean },
): FocusSession | null {
  if (!actor || actor.role === "human") return null;
  const session = resolveEffectiveFocusSession(doc, actor);

  const groupLock = findExclusiveLockConflict(doc, "group", groupId, session?.id);
  if (groupLock) {
    throw new SandboxError(formatLockMessage("Group", groupId, groupLock), 409, "EXCLUSIVE_LOCK_CONFLICT", groupLock);
  }

  const members = doc.nodes.filter((n) => n.groupId === groupId);
  if (options?.deleteMembers) {
    for (const member of members) {
      const memberLock = findExclusiveLockConflict(doc, "node", member.id, session?.id);
      if (memberLock) {
        throw new SandboxError(
          formatLockMessage("Group member node", member.id, memberLock),
          409,
          "EXCLUSIVE_LOCK_CONFLICT",
          memberLock,
        );
      }
    }
  }

  for (const nodeId of options?.addNodeIds ?? []) {
    const nodeLock = findExclusiveLockConflict(doc, "node", nodeId, session?.id);
    if (nodeLock) {
      throw new SandboxError(formatLockMessage("Node", nodeId, nodeLock), 409, "EXCLUSIVE_LOCK_CONFLICT", nodeLock);
    }
  }

  if (isScopedRestriction(session)) {
    const scope = getSessionScope(doc, session!);
    if (!scope.groupIds.has(groupId)) {
      throw new SandboxError(
        `Write denied: group "${groupId}" is outside ${session!.restrictionMode} focus session "${session!.name}".`,
        403,
        "SANDBOX_WRITE_DENIED",
        session,
      );
    }
    for (const nodeId of options?.addNodeIds ?? []) {
      if (!scope.nodeIds.has(nodeId)) {
        throw new SandboxError(
          `Write denied: cannot add external node "${nodeId}" into group "${groupId}" from focus session "${session!.name}".`,
          403,
          "SANDBOX_WRITE_DENIED",
          session,
        );
      }
    }
  }

  return session;
}

export function assertCanMutateThread(
  doc: CanvasDocument,
  actor: ActorContext | undefined,
  threadId: string,
): FocusSession | null {
  if (!actor || actor.role === "human") return null;
  const session = resolveEffectiveFocusSession(doc, actor);
  const thread = doc.threads.find((t) => t.id === threadId);
  if (!thread) return session;

  if (thread.anchor.kind === "node-point") {
    const nodeLock = findExclusiveLockConflict(doc, "node", thread.anchor.nodeId, session?.id);
    if (nodeLock) {
      throw new SandboxError(
        formatLockMessage("Comment target node", thread.anchor.nodeId, nodeLock),
        409,
        "EXCLUSIVE_LOCK_CONFLICT",
        nodeLock,
      );
    }
  } else {
    const threadLock = findExclusiveLockConflict(doc, "thread", thread.id, session?.id);
    if (threadLock) {
      throw new SandboxError(
        formatLockMessage("Comment thread", thread.id, threadLock),
        409,
        "EXCLUSIVE_LOCK_CONFLICT",
        threadLock,
      );
    }
  }

  if (isScopedRestriction(session)) {
    const scope = getSessionScope(doc, session!);
    if (!scope.threadIds.has(thread.id)) {
      throw new SandboxError(
        `Write denied: comment thread "${threadId}" is outside ${session!.restrictionMode} focus session "${session!.name}".`,
        403,
        "SANDBOX_WRITE_DENIED",
        session,
      );
    }
  }

  return session;
}

export function assertCanCreate(
  doc: CanvasDocument,
  actor: ActorContext | undefined,
  target: {
    kind: "node" | "group" | "thread";
    groupId?: string | null;
    memberNodeIds?: string[];
    anchor?: CommentAnchor;
  },
): { session: FocusSession | null; autoAddToSessionId: string | null } {
  if (!actor || actor.role === "human") {
    return { session: null, autoAddToSessionId: null };
  }

  const session = resolveEffectiveFocusSession(doc, actor);

  if (target.groupId) {
    const lock = findExclusiveLockConflict(doc, "group", target.groupId, session?.id);
    if (lock) {
      throw new SandboxError(formatLockMessage("Group", target.groupId, lock), 409, "EXCLUSIVE_LOCK_CONFLICT", lock);
    }
  }

  for (const nodeId of target.memberNodeIds ?? []) {
    const lock = findExclusiveLockConflict(doc, "node", nodeId, session?.id);
    if (lock) {
      throw new SandboxError(formatLockMessage("Node", nodeId, lock), 409, "EXCLUSIVE_LOCK_CONFLICT", lock);
    }
  }

  if (target.anchor?.kind === "node-point") {
    const lock = findExclusiveLockConflict(doc, "node", target.anchor.nodeId, session?.id);
    if (lock) {
      throw new SandboxError(
        formatLockMessage("Node", target.anchor.nodeId, lock),
        409,
        "EXCLUSIVE_LOCK_CONFLICT",
        lock,
      );
    }
  }

  if (isScopedRestriction(session)) {
    if (!session!.allowCreate) {
      throw new SandboxError(
        `Create denied: focus session "${session!.name}" does not allow creating new items (allowCreate is disabled).`,
        403,
        "SANDBOX_CREATE_DENIED",
        session,
      );
    }
    const scope = getSessionScope(doc, session!);
    if (target.groupId && !scope.groupIds.has(target.groupId)) {
      throw new SandboxError(
        `Create denied: cannot place new item in group "${target.groupId}" outside focus session "${session!.name}".`,
        403,
        "SANDBOX_WRITE_DENIED",
        session,
      );
    }
    for (const nodeId of target.memberNodeIds ?? []) {
      if (!scope.nodeIds.has(nodeId)) {
        throw new SandboxError(
          `Create denied: cannot include external node "${nodeId}" in new group for focus session "${session!.name}".`,
          403,
          "SANDBOX_WRITE_DENIED",
          session,
        );
      }
    }
    if (target.anchor?.kind === "node-point" && !scope.nodeIds.has(target.anchor.nodeId)) {
      throw new SandboxError(
        `Create denied: cannot pin comment on node "${target.anchor.nodeId}" outside focus session "${session!.name}".`,
        403,
        "SANDBOX_WRITE_DENIED",
        session,
      );
    }
    return { session, autoAddToSessionId: session!.id };
  }

  return { session, autoAddToSessionId: null };
}

export function assertExclusiveLockAvailable(
  doc: CanvasDocument,
  candidateSessionId: string | null,
  nodeIds: string[],
  groupIds: string[],
): void {
  const expandedNodes = new Set(nodeIds);
  const groupSet = new Set(groupIds);
  for (const node of doc.nodes) {
    if (node.groupId && groupSet.has(node.groupId)) {
      expandedNodes.add(node.id);
    }
  }

  for (const other of doc.focusSessions) {
    if (!other.exclusiveWriteLock) continue;
    if (candidateSessionId && other.id === candidateSessionId) continue;
    const otherScope = getSessionScope(doc, other);
    for (const gid of groupSet) {
      if (otherScope.groupIds.has(gid)) {
        throw new SandboxError(
          `Exclusive write-lock conflict: group "${gid}" is already exclusively locked by focus session "${other.name}".`,
          409,
          "EXCLUSIVE_LOCK_CONFLICT",
          other,
        );
      }
    }
    for (const nid of expandedNodes) {
      if (otherScope.nodeIds.has(nid)) {
        throw new SandboxError(
          `Exclusive write-lock conflict: node "${nid}" is already exclusively locked by focus session "${other.name}".`,
          409,
          "EXCLUSIVE_LOCK_CONFLICT",
          other,
        );
      }
    }
  }
}

export function assertCanManageFocusSession(
  doc: CanvasDocument,
  actor: ActorContext | undefined,
  action: "create" | "update" | "delete" | "toggle",
  targetSession?: FocusSession | null,
  patch?: {
    restrictionMode?: unknown;
    allowCreate?: unknown;
    exclusiveWriteLock?: unknown;
    nodeIds?: string[];
    groupIds?: string[];
  },
): FocusSession | null {
  if (!actor || actor.role === "human") return null;
  const boundSession = resolveEffectiveFocusSession(doc, actor);

  if (actor.isHardBound) {
    if (action === "create" || action === "delete") {
      throw new SandboxError(
        `Sandboxed connection bound to "${boundSession!.name}" cannot ${action} focus sessions.`,
        403,
        "SANDBOX_ESCAPE_DENIED",
        boundSession,
      );
    }
    if (targetSession && boundSession && targetSession.id !== boundSession.id) {
      throw new SandboxError(
        `Sandboxed connection bound to "${boundSession.name}" cannot modify focus session "${targetSession.name}".`,
        403,
        "SANDBOX_ESCAPE_DENIED",
        boundSession,
      );
    }
    if (
      patch &&
      (patch.restrictionMode !== undefined ||
        patch.allowCreate !== undefined ||
        patch.exclusiveWriteLock !== undefined)
    ) {
      throw new SandboxError(
        `Sandboxed connection cannot modify restriction settings (restrictionMode, allowCreate, exclusiveWriteLock) on "${boundSession!.name}".`,
        403,
        "SANDBOX_ESCAPE_DENIED",
        boundSession,
      );
    }
    if (isScopedRestriction(boundSession) && targetSession) {
      const scope = getSessionScope(doc, boundSession!);
      for (const nid of patch?.nodeIds ?? []) {
        if (!scope.nodeIds.has(nid)) {
          throw new SandboxError(
            `Sandboxed connection cannot add external node "${nid}" to "${boundSession!.name}" to expand its sandbox.`,
            403,
            "SANDBOX_ESCAPE_DENIED",
            boundSession,
          );
        }
      }
      for (const gid of patch?.groupIds ?? []) {
        if (!scope.groupIds.has(gid)) {
          throw new SandboxError(
            `Sandboxed connection cannot add external group "${gid}" to "${boundSession!.name}" to expand its sandbox.`,
            403,
            "SANDBOX_ESCAPE_DENIED",
            boundSession,
          );
        }
      }
    }
  } else if (action === "delete" && targetSession?.exclusiveWriteLock && boundSession?.id !== targetSession.id) {
    throw new SandboxError(
      `Cannot delete focus session "${targetSession.name}" while it holds an exclusive write-lock.`,
      409,
      "EXCLUSIVE_LOCK_CONFLICT",
      targetSession,
    );
  } else if (
    action === "update" &&
    targetSession?.exclusiveWriteLock &&
    boundSession?.id !== targetSession.id &&
    (patch?.exclusiveWriteLock === false || patch?.restrictionMode !== undefined)
  ) {
    throw new SandboxError(
      `Cannot unlock or change restrictions on exclusively write-locked focus session "${targetSession.name}".`,
      409,
      "EXCLUSIVE_LOCK_CONFLICT",
      targetSession,
    );
  }

  return boundSession;
}

export interface RevertTargetCheck {
  entityKind: HistoryEntityKind;
  entityId: string;
  operation: "created" | "updated" | "deleted";
  /** For restoring a deleted node/thread: session that originally authored the target version */
  sourceVersionFocusSessionId?: string | null;
  /** Optional parent groupId for a node being restored */
  restoredGroupId?: string | null;
  /** Optional anchored nodeId for a thread being restored/reverted */
  threadNodeId?: string | null;
}

export function assertCanRevert(
  doc: CanvasDocument,
  actor: ActorContext | undefined,
  mode: "full" | "surgical",
  targets: RevertTargetCheck[],
): FocusSession | null {
  if (!actor || actor.role === "human") return null;
  const session = resolveEffectiveFocusSession(doc, actor);

  if (mode === "full") {
    if (isScopedRestriction(session)) {
      throw new SandboxError(
        `Full-board revert is blocked in ${session!.restrictionMode} focus session "${session!.name}". Use surgical revert (mode: "surgical") for items inside your focus session instead.`,
        403,
        "SANDBOX_WRITE_DENIED",
        session,
      );
    }
  }

  const scope = session && isScopedRestriction(session) ? getSessionScope(doc, session) : null;

  for (const t of targets) {
    if (t.entityKind === "canvas" || t.entityKind === "focus") {
      if (scope) {
        throw new SandboxError(
          `Cannot revert ${t.entityKind} changes inside ${session!.restrictionMode} focus session "${session!.name}".`,
          403,
          "SANDBOX_WRITE_DENIED",
          session,
        );
      }
      continue;
    }

    if (t.entityKind === "node") {
      const lock = findExclusiveLockConflict(doc, "node", t.entityId, session?.id);
      if (lock) {
        throw new SandboxError(formatLockMessage("Node", t.entityId, lock), 409, "EXCLUSIVE_LOCK_CONFLICT", lock);
      }
      if (t.restoredGroupId) {
        const gLock = findExclusiveLockConflict(doc, "group", t.restoredGroupId, session?.id);
        if (gLock) {
          throw new SandboxError(
            formatLockMessage("Group", t.restoredGroupId, gLock),
            409,
            "EXCLUSIVE_LOCK_CONFLICT",
            gLock,
          );
        }
      }
      if (scope) {
        const allowedRestoredDeletion =
          t.operation === "deleted" &&
          (t.sourceVersionFocusSessionId === session!.id ||
            (t.restoredGroupId !== undefined && t.restoredGroupId !== null && scope.groupIds.has(t.restoredGroupId)));
        if (!scope.nodeIds.has(t.entityId) && !allowedRestoredDeletion) {
          throw new SandboxError(
            `Revert denied: node "${t.entityId}" is outside focus session "${session!.name}".`,
            403,
            "SANDBOX_WRITE_DENIED",
            session,
          );
        }
      }
    } else if (t.entityKind === "group") {
      const lock = findExclusiveLockConflict(doc, "group", t.entityId, session?.id);
      if (lock) {
        throw new SandboxError(formatLockMessage("Group", t.entityId, lock), 409, "EXCLUSIVE_LOCK_CONFLICT", lock);
      }
      if (scope) {
        const allowedRestoredDeletion =
          t.operation === "deleted" && t.sourceVersionFocusSessionId === session!.id;
        if (!scope.groupIds.has(t.entityId) && !allowedRestoredDeletion) {
          throw new SandboxError(
            `Revert denied: group "${t.entityId}" is outside focus session "${session!.name}".`,
            403,
            "SANDBOX_WRITE_DENIED",
            session,
          );
        }
      }
    } else if (t.entityKind === "thread") {
      if (t.threadNodeId) {
        const nLock = findExclusiveLockConflict(doc, "node", t.threadNodeId, session?.id);
        if (nLock) {
          throw new SandboxError(
            formatLockMessage("Comment target node", t.threadNodeId, nLock),
            409,
            "EXCLUSIVE_LOCK_CONFLICT",
            nLock,
          );
        }
      }
      const tLock = findExclusiveLockConflict(doc, "thread", t.entityId, session?.id);
      if (tLock) {
        throw new SandboxError(
          formatLockMessage("Comment thread", t.entityId, tLock),
          409,
          "EXCLUSIVE_LOCK_CONFLICT",
          tLock,
        );
      }
      if (scope) {
        const allowedRestoredThread =
          t.sourceVersionFocusSessionId === session!.id ||
          (t.threadNodeId !== undefined && t.threadNodeId !== null && scope.nodeIds.has(t.threadNodeId));
        if (!scope.threadIds.has(t.entityId) && !allowedRestoredThread) {
          throw new SandboxError(
            `Revert denied: comment thread "${t.entityId}" is outside focus session "${session!.name}".`,
            403,
            "SANDBOX_WRITE_DENIED",
            session,
          );
        }
      }
    }
  }

  return session;
}

export function toVersionActor(doc: CanvasDocument, actor?: ActorContext | null): VersionActor {
  if (!actor || actor.role === "human") {
    return {
      role: "human",
      name: actor?.agentName?.trim() || "You",
      focusSessionId: null,
      focusSessionName: null,
    };
  }
  let session: FocusSession | null = null;
  try {
    session = resolveEffectiveFocusSession(doc, actor);
  } catch {
    session = findFocusSession(doc, actor.boundFocusSession || actor.requestedFocusSession);
  }
  return {
    role: "agent",
    name: actor.agentName?.trim() || "Design Agent",
    focusSessionId: session?.id ?? null,
    focusSessionName: session?.name ?? null,
  };
}
