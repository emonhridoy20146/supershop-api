import { loyaltyLiabilityQuerySchema, runLoyaltyLiabilityBodySchema } from "@supershop/shared";
import { Router } from "express";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as loyaltyLiability from "./loyalty-liability.service";

/**
 * /api/v1/loyalty-liability — the IFRS 15 loyalty points liability (FIN-15, D-205): the daily
 * measurements, and a manual catch-up run. Company-wide figures.
 */
export const loyaltyLiabilityRouter: Router = Router();
loyaltyLiabilityRouter.use(requireAuth());

const viewSchemas = { query: loyaltyLiabilityQuerySchema };
loyaltyLiabilityRouter.get(
  "/",
  requirePermission("report.accounting"),
  validate(viewSchemas),
  async (req, res) => {
    const { query } = input(req, viewSchemas);
    res.json({ data: await loyaltyLiability.view(authedCtx(req), query) });
  },
);

const runSchemas = { body: runLoyaltyLiabilityBodySchema };
loyaltyLiabilityRouter.post(
  "/run",
  requirePermission("journal.create"),
  validate(runSchemas),
  async (req, res) => {
    const { body } = input(req, runSchemas);
    res.json({ data: await loyaltyLiability.run(authedCtx(req), body) });
  },
);
