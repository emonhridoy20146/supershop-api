import {
  createCreditTransferClaimBodySchema,
  startCreditRepaymentBodySchema,
  statementTokenParamSchema,
} from "@supershop/shared";
import { Router, type RequestHandler } from "express";
import { notFound } from "../../lib/errors";
import { sendPdf } from "../../lib/pdf";
import { shareLinkLimiter } from "../../middleware/rate-limit";
import { input, validate } from "../../middleware/validate";
import { publicStatement } from "./credit-notify.service";
import * as repayments from "./repayments.service";
import { renderStatementPdf, statementFileName } from "./statement-pdf";

/**
 * PUBLIC (docs/06-security.md §3, D-125): /api/v1/public/statements/:token — the monthly
 * statement link sent by SMS (CRD-17). The unguessable token is the credential; rate-limited per
 * address; unknown, lapsed and revoked links all answer 404.
 */
export const publicStatementsRouter: Router = Router();

const statementToken: RequestHandler = (req, _res, next) => {
  const parsed = statementTokenParamSchema.safeParse(req.params);
  if (!parsed.success) throw notFound("Statement");
  req.parsed = { params: parsed.data };
  next();
};

publicStatementsRouter.get("/:token", shareLinkLimiter, statementToken, async (req, res) => {
  const { params } = input(req, { params: statementTokenParamSchema });
  res.setHeader("Cache-Control", "private, no-store");
  res.json({ data: await publicStatement(params.token) });
});

publicStatementsRouter.get("/:token/pdf", shareLinkLimiter, statementToken, async (req, res) => {
  const { params } = input(req, { params: statementTokenParamSchema });
  const report = await publicStatement(params.token);
  sendPdf(res, await renderStatementPdf(report), statementFileName(report));
});

// CRD-19 (D-201): paying the dues from the statement link.

publicStatementsRouter.get(
  "/:token/repayment",
  shareLinkLimiter,
  statementToken,
  async (req, res) => {
    const { params } = input(req, { params: statementTokenParamSchema });
    res.setHeader("Cache-Control", "private, no-store");
    res.json({ data: await repayments.statementPage(params.token) });
  },
);

const startSchemas = { params: statementTokenParamSchema, body: startCreditRepaymentBodySchema };
publicStatementsRouter.post(
  "/:token/repayment",
  shareLinkLimiter,
  statementToken,
  validate(startSchemas),
  async (req, res) => {
    const { params, body } = input(req, startSchemas);
    res.setHeader("Cache-Control", "private, no-store");
    res.status(201).json({ data: await repayments.startFromStatement(params.token, body) });
  },
);

const claimSchemas = {
  params: statementTokenParamSchema,
  body: createCreditTransferClaimBodySchema,
};
publicStatementsRouter.post(
  "/:token/transfer-claims",
  shareLinkLimiter,
  statementToken,
  validate(claimSchemas),
  async (req, res) => {
    const { params, body } = input(req, claimSchemas);
    const result = await repayments.claimFromStatement(params.token, body, req.requestId);
    res.setHeader("Cache-Control", "private, no-store");
    res.status(result.created ? 201 : 200).json({ data: result.page });
  },
);
