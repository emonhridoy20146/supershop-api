// Request-scoped fields added by middleware. Extend here, never with `as any`.
declare global {
  namespace Express {
    interface Request {
      /** Set by middleware/request-id.ts; echoed in the X-Request-Id header and error bodies. */
      requestId: string;
    }
  }
}

export {};
