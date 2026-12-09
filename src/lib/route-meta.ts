/**
 * What a middleware enforces, recorded on the handler it returns (8.3, D-238), so the OpenAPI
 * document is read from the routes as they run rather than written by hand.
 */
import type { Permission } from "@supershop/shared";
import type { ZodType } from "zod";

export interface RouteMeta {
  readonly schemas?: {
    readonly params?: ZodType;
    readonly query?: ZodType;
    readonly body?: ZodType;
  };
  /** A signed-in session (cookie or bearer token) or an API key. */
  readonly auth?: true;
  /** Every one of these permissions. */
  readonly allOf?: readonly Permission[];
  /** At least one of these permissions. */
  readonly anyOf?: readonly Permission[];
  /** The `X-Branch-Id` header names one of the caller's branches. */
  readonly branch?: true;
  readonly rateLimit?: { readonly limit: number; readonly windowMs: number };
}

const META = new WeakMap<object, RouteMeta>();

/** Records what `handler` enforces; returns the handler. */
export function withMeta<T extends object>(handler: T, meta: RouteMeta): T {
  META.set(handler, meta);
  return handler;
}

export function metaOf(handler: unknown): RouteMeta | undefined {
  return typeof handler === "function" ? META.get(handler) : undefined;
}
