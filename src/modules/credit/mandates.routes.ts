import {
  cancelCreditMandateBodySchema,
  creditMandateListQuerySchema,
  idParamSchema,
} from "@supershop/shared";
import { Router, type Request } from "express";
import { z } from "zod";
import { env } from "../../config/env";
import { notFound } from "../../lib/errors";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { shareLinkLimiter } from "../../middleware/rate-limit";
import { input, validate } from "../../middleware/validate";
import { gatewayOf } from "../integrations/payments";
import * as mandates from "./mandates.service";

const SEE_OTHER = 303;
/** The longest gateway field kept from a return. */
const FIELD_MAX = 200;

/**
 * /api/v1/credit-mandates — CRD-20 (D-202): customers' bKash auto-debit agreements, for staff.
 * Seen with `credit.view`; cancelled with `credit.account.manage`.
 */
export const creditMandatesRouter: Router = Router();
creditMandatesRouter.use(requireAuth());

const listSchemas = { query: creditMandateListQuerySchema };
creditMandatesRouter.get(
  "/",
  requirePermission("credit.view"),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const result = await mandates.list(authedCtx(req), query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

const idSchemas = { params: idParamSchema };
creditMandatesRouter.get(
  "/:id",
  requirePermission("credit.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await mandates.get(authedCtx(req), params.id) });
  },
);

const cancelSchemas = { params: idParamSchema, body: cancelCreditMandateBodySchema };
creditMandatesRouter.post(
  "/:id/cancel",
  requirePermission("credit.account.manage"),
  validate(cancelSchemas),
  async (req, res) => {
    const { params, body } = input(req, cancelSchemas);
    res.json({ data: await mandates.cancelByStaff(authedCtx(req), params.id, body.reason) });
  },
);

/**
 * PUBLIC (docs/06-security.md §3): /api/v1/public/auto-debit — bKash sends the customer back here
 * after confirming an agreement (bKash itself is then asked); the result page reads the set-up by
 * its random reference, without name or number. Rate-limited like share links.
 */
export const publicAutoDebitRouter: Router = Router();
publicAutoDebitRouter.use(shareLinkLimiter);

function fields(req: Request): Record<string, string> {
  return Object.fromEntries(
    Object.entries(req.query).flatMap(([key, value]) =>
      typeof value === "string" ? [[key, value.slice(0, FIELD_MAX)] as const] : [],
    ),
  );
}

publicAutoDebitRouter.get("/bkash/return", async (req, res) => {
  res.redirect(SEE_OTHER, await mandates.handleAgreementReturn(fields(req)));
});

/** Development only: the fake gateway's agreement page confirms at once and comes back. */
publicAutoDebitRouter.get("/bkash/fake-agree", (req, res) => {
  if (env.NODE_ENV === "production" || gatewayOf("bkash")?.mode !== "fake") {
    throw notFound("Gateway");
  }
  const query = fields(req);
  const params = new URLSearchParams({ ref: query.ref ?? "", status: query.status ?? "success" });
  res.redirect(SEE_OTHER, `/api/v1/public/auto-debit/bkash/return?${params.toString()}`);
});

/**
 * "P" then 13 Crockford base-32 characters, any case. Matches "P0193ABCDEFGH"; rejects "P01".
 * https://regex101.com/?regex=%5EP%5B0-9A-Za-z%5D%7B13%7D%24&testString=P0193ABCDEFGHJ
 */
const REFERENCE_PATTERN = /^P[0-9A-Za-z]{13}$/;
const referenceSchema = z.strictObject({ reference: z.string().regex(REFERENCE_PATTERN) });

publicAutoDebitRouter.get("/result/:reference", async (req, res) => {
  const parsed = referenceSchema.safeParse(req.params);
  if (!parsed.success) throw notFound("Auto-debit agreement");
  res.setHeader("Cache-Control", "private, no-store");
  res.json({ data: await mandates.resultOf(parsed.data.reference) });
});
