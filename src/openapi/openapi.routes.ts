import { Router } from "express";
import { requireAnyPermission, requireAuth } from "../middleware/auth";
import { documentOf } from "./document";

/**
 * /api/v1/openapi.json (8.3, D-238): the generated document, for staff who build integrations.
 * The document itself is the body (no envelope), as OpenAPI tools expect.
 */
export const openapiRouter: Router = Router();
openapiRouter.use(requireAuth(), requireAnyPermission("api_key.manage", "integration.manage"));

openapiRouter.get("/", (req, res) => {
  res.json(documentOf(req.app));
});
