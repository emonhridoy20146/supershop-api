import type { Permission } from "@supershop/shared";
import type { Request } from "express";
import { AppError } from "./errors";

/** The authenticated principal behind a request (set by `requireAuth`). */
export interface Actor {
  readonly id: string;
  readonly type: "staff" | "supplier" | "customer" | "investor";
  readonly name: string;
  readonly roleKeys: readonly string[];
  readonly permissions: ReadonlySet<Permission>;
  readonly isOwner: boolean;
  /** Branches the actor may act in; owners act in every branch. */
  readonly branchIds: ReadonlySet<string> | "all";
  readonly sessionId: string;
  /**
   * Set when a third-party system calls with an API key (INT-05, D-183): `sessionId` is then the
   * key's id, and the permissions are the key's scopes held by its issuer.
   */
  readonly apiKeyId?: string;
  /**
   * OPS-08 (D-184): set while a support user views the system as this actor. `id`, `name` and
   * the rights are the viewed user's; every change is refused except stopping and signing out.
   */
  readonly impersonation?: {
    readonly id: string;
    readonly impersonatorId: string;
    readonly impersonatorName: string;
    readonly endsAt: Date;
  };
}

/**
 * What services receive instead of `req` (docs/02-architecture.md §4): who acts, where, and the
 * request identifiers used by the audit log.
 */
export interface RequestContext {
  readonly requestId: string;
  readonly ip: string | null;
  readonly userAgent: string | null;
  readonly actor: Actor | null;
  /** The acting branch from `X-Branch-Id`, checked by `requireBranch()`. */
  readonly branchId: string | null;
  readonly terminalId: string | null;
}

/** A context whose actor is known: what every authenticated service call receives. */
export interface AuthedContext extends RequestContext {
  readonly actor: Actor;
}

export function ctx(req: Request): RequestContext {
  return {
    requestId: req.requestId,
    ip: req.ip ?? null,
    userAgent: req.get("user-agent")?.slice(0, 500) ?? null,
    actor: req.auth?.actor ?? null,
    branchId: req.branchId ?? null,
    terminalId: req.auth?.terminalId ?? null,
  };
}

/** `ctx(req)` for routes behind `requireAuth()`; fails loudly if the middleware is missing. */
export function authedCtx(req: Request): AuthedContext {
  const context = ctx(req);
  if (!context.actor) throw new AppError("INTERNAL", "requireAuth() is missing on this route");
  return { ...context, actor: context.actor };
}

/** Context for work the system does by itself (jobs, seed). */
export function systemContext(requestId: string): RequestContext {
  return { requestId, ip: null, userAgent: null, actor: null, branchId: null, terminalId: null };
}
