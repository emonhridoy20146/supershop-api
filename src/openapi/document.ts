/**
 * The OpenAPI 3.1 document (8.3, D-238), read from the running app: each route's path and
 * methods from the Express router, and what its middleware enforces from `route-meta`
 * (validation schemas, sign-in, permissions, branch header, rate limits). Request schemas are the
 * shared Zod schemas as JSON Schema; every response uses the standard envelope
 * (docs/04-api-conventions.md §2, §6).
 */
import { ERROR_CODES, ERROR_HTTP_STATUS, type Permission } from "@supershop/shared";
import type { Application } from "express";
import { z, type ZodType } from "zod";
import { env } from "../config/env";
import { metaOf, type RouteMeta } from "../lib/route-meta";

interface Layer {
  readonly rawPath?: unknown;
  readonly handle: unknown;
  readonly route?: {
    readonly path: unknown;
    readonly methods: Readonly<Record<string, boolean | undefined>>;
    readonly stack: readonly Layer[];
  };
}

/** What every middleware on one route enforces, together. */
export interface OperationMeta {
  readonly schemas: NonNullable<RouteMeta["schemas"]>;
  readonly auth: boolean;
  readonly allOf: readonly Permission[];
  /** Each group needs at least one of its permissions. */
  readonly anyOf: readonly (readonly Permission[])[];
  readonly branch: boolean;
  readonly rateLimits: readonly NonNullable<RouteMeta["rateLimit"]>[];
}

export interface Operation {
  readonly method: string;
  /** Express form, e.g. `/api/v1/products/:id`. */
  readonly path: string;
  readonly meta: OperationMeta;
}

type JsonSchema = Record<string, unknown>;

const API_PREFIX = "/api/v1/";
// Path parameters: matches ":id" in "/products/:id", not "/products/id". https://regex101.com/r/5xQe2B/1
const PATH_PARAM = /:([A-Za-z0-9_]+)/g;
// Word breaks in a path: matches "/", "-" and "_" in "price-list/:id", not "a.b". https://regex101.com/r/m8YvGf/1
const WORD_BREAK = /[/\-_]/;
const OK = "200";
const MS_PER_SECOND = 1000;

const childStack = (handle: unknown): readonly Layer[] | undefined =>
  typeof handle === "function" && "stack" in handle && Array.isArray(handle.stack)
    ? (handle.stack as Layer[])
    : undefined;

const definedMeta = (layers: readonly Layer[]): RouteMeta[] =>
  layers.flatMap((layer) => {
    const meta = metaOf(layer.handle);
    return meta ? [meta] : [];
  });

export function mergeMeta(metas: readonly RouteMeta[]): OperationMeta {
  return {
    schemas: metas.reduce<OperationMeta["schemas"]>(
      (schemas, meta) => ({ ...schemas, ...meta.schemas }),
      {},
    ),
    auth: metas.some((meta) => meta.auth === true),
    allOf: [...new Set(metas.flatMap((meta) => meta.allOf ?? []))],
    anyOf: metas.flatMap((meta) => (meta.anyOf ? [meta.anyOf] : [])),
    branch: metas.some((meta) => meta.branch === true),
    rateLimits: metas.flatMap((meta) => (meta.rateLimit ? [meta.rateLimit] : [])),
  };
}

function walk(
  stack: readonly Layer[],
  prefix: string,
  inherited: readonly RouteMeta[],
): Operation[] {
  return stack.reduce<{ operations: Operation[]; before: RouteMeta[] }>(
    (acc, layer) => {
      const applied = [...inherited, ...acc.before];
      if (layer.route) {
        const route = layer.route;
        const meta = mergeMeta([...applied, ...definedMeta(route.stack)]);
        const methods = Object.keys(route.methods).filter(
          (method) => route.methods[method] === true && method !== "_all",
        );
        const path = route.path === "/" && prefix ? prefix : `${prefix}${String(route.path)}`;
        return {
          ...acc,
          operations: [...acc.operations, ...methods.map((method) => ({ method, path, meta }))],
        };
      }
      const child = childStack(layer.handle);
      if (child) {
        const mount =
          typeof layer.rawPath === "string" && layer.rawPath !== "/" ? layer.rawPath : "";
        return { ...acc, operations: [...acc.operations, ...walk(child, prefix + mount, applied)] };
      }
      const meta = metaOf(layer.handle);
      return meta ? { ...acc, before: [...acc.before, meta] } : acc;
    },
    { operations: [], before: [] },
  ).operations;
}

/** Every API operation of the app, first registration of each method and path. */
export function collectOperations(app: Application): Operation[] {
  const root = (app as unknown as { router: { stack: readonly Layer[] } }).router.stack;
  const seen = new Set<string>();
  return walk(root, "", []).filter((operation) => {
    const key = `${operation.method} ${operation.path}`;
    if (!operation.path.startsWith(API_PREFIX) || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** `/products/:id` → `/products/{id}`. */
export function openApiPath(path: string): string {
  return path.replace(PATH_PARAM, "{$1}");
}

function pathParamNames(path: string): string[] {
  return [...path.matchAll(PATH_PARAM)].flatMap((match) => (match[1] ? [match[1]] : []));
}

/** The request side of a Zod schema as JSON Schema (transforms and refinements omitted). */
export function jsonSchemaOf(schema: ZodType): JsonSchema {
  const json = z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }) as JsonSchema;
  return Object.fromEntries(Object.entries(json).filter(([name]) => name !== "$schema"));
}

const tagOf = (path: string): string => path.slice(API_PREFIX.length).split("/")[0] ?? "api";

function operationId(method: string, path: string): string {
  const words = path
    .slice(API_PREFIX.length)
    .split(WORD_BREAK)
    .filter((word) => word.length > 0)
    .map((word) => (word.startsWith(":") ? `By${word.slice(1)}` : word));
  return [method, ...words]
    .map((word, index) => (index === 0 ? word : word.charAt(0).toUpperCase() + word.slice(1)))
    .join("");
}

function objectParameters(schema: ZodType | undefined, where: "query" | "path"): JsonSchema[] {
  if (!schema) return [];
  const json = jsonSchemaOf(schema);
  const properties = (json.properties ?? {}) as Record<string, JsonSchema>;
  const required = new Set((json.required ?? []) as string[]);
  return Object.entries(properties).map(([name, property]) => ({
    name,
    in: where,
    required: where === "path" || required.has(name),
    schema: property,
    ...(typeof property.description === "string" ? { description: property.description } : {}),
  }));
}

function parametersOf(operation: Operation): JsonSchema[] {
  const fromSchema = objectParameters(operation.meta.schemas.params, "path");
  const named = new Set(fromSchema.map((parameter) => parameter.name));
  const plainPath = pathParamNames(operation.path)
    .filter((name) => !named.has(name))
    .map((name) => ({ name, in: "path", required: true, schema: { type: "string" } }));
  const branch = operation.meta.branch ? [{ $ref: "#/components/parameters/BranchId" }] : [];
  return [
    ...fromSchema,
    ...plainPath,
    ...objectParameters(operation.meta.schemas.query, "query"),
    ...branch,
  ];
}

function permissionText(meta: OperationMeta): string {
  const all =
    meta.allOf.length > 0 ? [`Requires ${meta.allOf.map((p) => `\`${p}\``).join(", ")}.`] : [];
  const any = meta.anyOf.map(
    (group) => `Requires one of ${group.map((p) => `\`${p}\``).join(", ")}.`,
  );
  const limits = meta.rateLimits.map(
    (limit) =>
      `Rate-limited: ${limit.limit} requests per ${Math.round(limit.windowMs / MS_PER_SECOND)} s.`,
  );
  const access = meta.auth ? [] : ["Public: no sign-in."];
  return [...access, ...all, ...any, ...limits].join(" ");
}

const errorResponse = (code: (typeof ERROR_CODES)[number]) => ({
  description: code,
  content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
});

function responsesOf(meta: OperationMeta): JsonSchema {
  const codes: (typeof ERROR_CODES)[number][] = [
    "VALIDATION_FAILED",
    ...(meta.auth ? (["UNAUTHENTICATED", "FORBIDDEN"] as const) : []),
    "NOT_FOUND",
    "CONFLICT",
    "BUSINESS_RULE",
    ...(meta.rateLimits.length > 0 ? (["RATE_LIMITED"] as const) : []),
  ];
  return {
    [OK]: {
      description: "The standard envelope: `data`, and `meta` on lists",
      content: { "application/json": { schema: { $ref: "#/components/schemas/Envelope" } } },
    },
    ...Object.fromEntries(
      codes.map((code) => [String(ERROR_HTTP_STATUS[code]), errorResponse(code)]),
    ),
    default: errorResponse("INTERNAL"),
  };
}

function operationObject(operation: Operation): JsonSchema {
  const body = operation.meta.schemas.body;
  const description = permissionText(operation.meta);
  const permissions = {
    ...(operation.meta.allOf.length > 0 ? { allOf: operation.meta.allOf } : {}),
    ...(operation.meta.anyOf.length > 0 ? { anyOf: operation.meta.anyOf } : {}),
  };
  return {
    operationId: operationId(operation.method, operation.path),
    tags: [tagOf(operation.path)],
    ...(description ? { description } : {}),
    parameters: parametersOf(operation),
    ...(body
      ? {
          requestBody: {
            required: true,
            content: { "application/json": { schema: jsonSchemaOf(body) } },
          },
        }
      : {}),
    security: operation.meta.auth ? [{ session: [] }, { bearer: [] }] : [],
    ...(Object.keys(permissions).length > 0 ? { "x-permissions": permissions } : {}),
    responses: responsesOf(operation.meta),
  };
}

const COMPONENTS = {
  securitySchemes: {
    session: { type: "apiKey", in: "cookie", name: "sid", description: "Web session cookie" },
    bearer: {
      type: "http",
      scheme: "bearer",
      description: "A session token (desktop POS, Android) or a scoped API key (INT-05)",
    },
  },
  parameters: {
    BranchId: {
      name: "X-Branch-Id",
      in: "header",
      required: true,
      description: "The acting branch: one of the caller's branches",
      schema: { type: "string", format: "uuid" },
    },
  },
  schemas: {
    Envelope: {
      type: "object",
      required: ["data"],
      properties: {
        data: {},
        meta: {
          type: "object",
          properties: {
            page: { type: "integer" },
            pageSize: { type: "integer" },
            total: { type: "integer" },
          },
        },
      },
    },
    ErrorResponse: {
      type: "object",
      required: ["error"],
      properties: {
        error: {
          type: "object",
          required: ["code", "message"],
          properties: {
            code: { type: "string", enum: [...ERROR_CODES] },
            message: { type: "string" },
            details: {},
            requestId: { type: "string" },
          },
        },
      },
    },
  },
};

/** The whole document for the given operations. */
export function buildDocument(operations: readonly Operation[]): JsonSchema {
  const paths = operations.reduce<Record<string, Record<string, JsonSchema>>>((all, operation) => {
    const path = openApiPath(operation.path);
    return { ...all, [path]: { ...all[path], [operation.method]: operationObject(operation) } };
  }, {});
  return {
    openapi: "3.1.0",
    info: {
      title: "SuperShop API",
      version: env.APP_VERSION,
      description:
        "Generated from the routes and their shared Zod schemas (docs/04-api-conventions.md). Amounts are integer paisa, quantities integer milli-units.",
    },
    servers: [{ url: "/" }],
    tags: [...new Set(operations.map((operation) => tagOf(operation.path)))]
      .sort()
      .map((name) => ({ name })),
    paths,
    components: COMPONENTS,
  };
}

const documents = new WeakMap<Application, JsonSchema>();

/** The app's document, built once per app. */
export function documentOf(app: Application): JsonSchema {
  const cached = documents.get(app);
  if (cached) return cached;
  const document = buildDocument(collectOperations(app));
  documents.set(app, document);
  return document;
}
