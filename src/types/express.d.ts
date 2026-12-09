import type { Actor } from "../lib/request-context";
import type { DeviceContext } from "../modules/sync/device";

// Request-scoped fields added by middleware. Extend here, never with `as any`.
declare global {
  namespace Express {
    interface Request {
      /** Set by middleware/request-id.ts; echoed in the X-Request-Id header and error bodies. */
      requestId: string;
      /** Set by `requireAuth()`. */
      auth?: {
        readonly actor: Actor;
        readonly sessionId: string;
        readonly terminalId: string | null;
        /** True when the session came from the `sid` cookie (browser) rather than a bearer token. */
        readonly viaCookie: boolean;
      };
      /** Set by `requireDevice()` on `/sync/*`: the registered desktop counter (D-252). */
      device?: DeviceContext;
      /** Set by `requireBranch()`: the acting branch, verified against the actor's branches. */
      branchId?: string;
      /** Set by `validate()`: the parsed body, query and params. */
      parsed?: { body?: unknown; query?: unknown; params?: unknown };
    }
  }
}

export {};
