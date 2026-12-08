import {
  creditTransferClaimListQuerySchema,
  idParamSchema,
  rejectCreditTransferClaimBodySchema,
  verifyCreditTransferClaimBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { z } from "zod";
import { notFound } from "../../lib/errors";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { shareLinkLimiter } from "../../middleware/rate-limit";
import { input, validate } from "../../middleware/validate";
import * as repayments from "./repayments.service";

/**
 * /api/v1/credit-transfer-claims — CRD-19 (D-201): customers' bank transfer claims for their
 * dues; staff with `credit.transfer.verify` verify (booking the payment) or reject them.
 */
export const creditTransferClaimsRouter: Router = Router();
creditTransferClaimsRouter.use(requireAuth());

const listSchemas = { query: creditTransferClaimListQuerySchema };
creditTransferClaimsRouter.get(
  "/",
  requirePermission("credit.view"),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const result = await repayments.listClaims(authedCtx(req), query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

const idSchemas = { params: idParamSchema };
creditTransferClaimsRouter.get(
  "/:id",
  requirePermission("credit.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await repayments.getClaim(authedCtx(req), params.id) });
  },
);

const verifySchemas = { params: idParamSchema, body: verifyCreditTransferClaimBodySchema };
creditTransferClaimsRouter.post(
  "/:id/verify",
  requirePermission("credit.transfer.verify"),
  validate(verifySchemas),
  async (req, res) => {
    const { params, body } = input(req, verifySchemas);
    res.json({ data: await repayments.verifyClaim(authedCtx(req), params.id, body.note) });
  },
);

const rejectSchemas = { params: idParamSchema, body: rejectCreditTransferClaimBodySchema };
creditTransferClaimsRouter.post(
  "/:id/reject",
  requirePermission("credit.transfer.verify"),
  validate(rejectSchemas),
  async (req, res) => {
    const { params, body } = input(req, rejectSchemas);
    res.json({ data: await repayments.rejectClaim(authedCtx(req), params.id, body.reason) });
  },
);

/**
 * PUBLIC (docs/06-security.md §3): /api/v1/public/credit-repayments/:reference — where the
 * customer lands after paying dues at a gateway. The reference is the attempt's random
 * 14-character id; the answer has no name or phone. Rate-limited like share links.
 */
export const publicCreditRepaymentsRouter: Router = Router();

/**
 * "P" then 13 Crockford base-32 characters, any case. Matches "P0193ABCDEFGH"; rejects "P01".
 * https://regex101.com/?regex=%5EP%5B0-9A-Za-z%5D%7B13%7D%24&testString=P0193ABCDEFGHJ
 */
const REFERENCE_PATTERN = /^P[0-9A-Za-z]{13}$/;
const referenceSchema = z.strictObject({ reference: z.string().regex(REFERENCE_PATTERN) });

publicCreditRepaymentsRouter.get("/:reference", shareLinkLimiter, async (req, res) => {
  const parsed = referenceSchema.safeParse(req.params);
  if (!parsed.success) throw notFound("Payment");
  res.setHeader("Cache-Control", "private, no-store");
  res.json({ data: await repayments.resultOf(parsed.data.reference) });
});
