import type { RequestHandler } from "express";
import { acceptedCorrelationId, withCorrelation } from "../lib/correlation";

/**
 * The request's id (OPS-02, D-233): the caller's `X-Request-Id` when well formed, else a new
 * one. It is echoed back, and the rest of the request runs inside its correlation context.
 */
export const requestId: RequestHandler = (req, res, next) => {
  req.requestId = acceptedCorrelationId(req.get("x-request-id"));
  res.setHeader("X-Request-Id", req.requestId);
  withCorrelation(req.requestId, next);
};
