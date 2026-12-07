import {
  automationBodySchema,
  automationListQuerySchema,
  automationMessageQuerySchema,
  campaignActionBodySchema,
  campaignBodySchema,
  campaignListQuerySchema,
  campaignMessageQuerySchema,
  cancelReferralBodySchema,
  createAutomationBodySchema,
  createCampaignBodySchema,
  createReferralBodySchema,
  feedbackAnswerBodySchema,
  feedbackListQuerySchema,
  feedbackSummaryQuerySchema,
  idParamSchema,
  recordFeedbackBodySchema,
  referralListQuerySchema,
  unsubscribeBodySchema,
} from "@supershop/shared";
import { Router, type RequestHandler } from "express";
import { z } from "zod";
import { notFound } from "../../lib/errors";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { shareLinkLimiter } from "../../middleware/rate-limit";
import { input, validate } from "../../middleware/validate";
import * as automations from "./automations.service";
import * as campaigns from "./campaigns.service";
import * as feedback from "./feedback.service";
import * as referrals from "./referrals.service";
import * as unsubscribe from "./unsubscribe.service";

const idSchemas = { params: idParamSchema };

/** /api/v1/campaigns/… (task 7.6, MKT-03, D-168). */
export const campaignsRouter: Router = Router();
campaignsRouter.use(requireAuth());
const viewCampaigns = requirePermission("campaign.view");
const manageCampaigns = requirePermission("campaign.manage");

const campaignListSchemas = { query: campaignListQuerySchema };
campaignsRouter.get("/", viewCampaigns, validate(campaignListSchemas), async (req, res) => {
  const { query } = input(req, campaignListSchemas);
  const { rows, total } = await campaigns.list(query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

const campaignCreateSchemas = { body: createCampaignBodySchema };
campaignsRouter.post("/", manageCampaigns, validate(campaignCreateSchemas), async (req, res) => {
  const { body } = input(req, campaignCreateSchemas);
  const { campaign, created } = await campaigns.create(authedCtx(req), body);
  res.status(created ? 201 : 200).json({ data: campaign });
});

campaignsRouter.get("/:id", viewCampaigns, validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await campaigns.get(params.id) });
});

const campaignUpdateSchemas = { params: idParamSchema, body: campaignBodySchema };
campaignsRouter.patch(
  "/:id",
  manageCampaigns,
  validate(campaignUpdateSchemas),
  async (req, res) => {
    const { params, body } = input(req, campaignUpdateSchemas);
    res.json({ data: await campaigns.update(authedCtx(req), params.id, body) });
  },
);

const campaignActionSchemas = { params: idParamSchema, body: campaignActionBodySchema };
campaignsRouter.post(
  "/:id/actions",
  requirePermission("campaign.send"),
  validate(campaignActionSchemas),
  async (req, res) => {
    const { params, body } = input(req, campaignActionSchemas);
    res.json({ data: await campaigns.act(authedCtx(req), params.id, body.action) });
  },
);

const campaignMessageSchemas = { params: idParamSchema, query: campaignMessageQuerySchema };
campaignsRouter.get(
  "/:id/messages",
  viewCampaigns,
  validate(campaignMessageSchemas),
  async (req, res) => {
    const { params, query } = input(req, campaignMessageSchemas);
    const { rows, total } = await campaigns.messages(params.id, query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

/** /api/v1/automations/… (task 7.6, MKT-04, D-168). */
export const automationsRouter: Router = Router();
automationsRouter.use(requireAuth());

const automationListSchemas = { query: automationListQuerySchema };
automationsRouter.get("/", viewCampaigns, validate(automationListSchemas), async (req, res) => {
  const { query } = input(req, automationListSchemas);
  const { rows, total } = await automations.list(query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

const automationCreateSchemas = { body: createAutomationBodySchema };
automationsRouter.post(
  "/",
  manageCampaigns,
  validate(automationCreateSchemas),
  async (req, res) => {
    const { body } = input(req, automationCreateSchemas);
    const { automation, created } = await automations.create(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: automation });
  },
);

automationsRouter.get("/:id", viewCampaigns, validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await automations.get(params.id) });
});

const automationUpdateSchemas = { params: idParamSchema, body: automationBodySchema };
automationsRouter.patch(
  "/:id",
  manageCampaigns,
  validate(automationUpdateSchemas),
  async (req, res) => {
    const { params, body } = input(req, automationUpdateSchemas);
    res.json({ data: await automations.update(authedCtx(req), params.id, body) });
  },
);

const automationMessageSchemas = { params: idParamSchema, query: automationMessageQuerySchema };
automationsRouter.get(
  "/:id/messages",
  viewCampaigns,
  validate(automationMessageSchemas),
  async (req, res) => {
    const { params, query } = input(req, automationMessageSchemas);
    const { rows, total } = await automations.messages(params.id, query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

/** /api/v1/feedback/… (task 7.6, MKT-10, D-168). */
export const feedbackRouter: Router = Router();
feedbackRouter.use(requireAuth());
const viewFeedback = requirePermission("feedback.view");

const feedbackListSchemas = { query: feedbackListQuerySchema };
feedbackRouter.get("/", viewFeedback, validate(feedbackListSchemas), async (req, res) => {
  const { query } = input(req, feedbackListSchemas);
  const { rows, total } = await feedback.list(authedCtx(req), query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

const feedbackSummarySchemas = { query: feedbackSummaryQuerySchema };
feedbackRouter.get("/summary", viewFeedback, validate(feedbackSummarySchemas), async (req, res) => {
  const { query } = input(req, feedbackSummarySchemas);
  res.json({ data: await feedback.summary(authedCtx(req), query) });
});

const feedbackRecordSchemas = { body: recordFeedbackBodySchema };
// Counter staff who register customers also note their feedback (MKT-10, D-168).
feedbackRouter.post(
  "/",
  requirePermission("customer.create"),
  validate(feedbackRecordSchemas),
  async (req, res) => {
    const { body } = input(req, feedbackRecordSchemas);
    const result = await feedback.record(authedCtx(req), body);
    res.status(result.created ? 201 : 200).json({ data: result.feedback });
  },
);

feedbackRouter.get("/:id", viewFeedback, validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await feedback.get(authedCtx(req), params.id) });
});

/** /api/v1/referrals/… (task 7.6, MKT-07, D-168). */
export const referralsRouter: Router = Router();
referralsRouter.use(requireAuth());

const referralListSchemas = { query: referralListQuerySchema };
referralsRouter.get(
  "/",
  requirePermission("referral.manage"),
  validate(referralListSchemas),
  async (req, res) => {
    const { query } = input(req, referralListSchemas);
    const { rows, total } = await referrals.list(query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const referralCreateSchemas = { body: createReferralBodySchema };
referralsRouter.post(
  "/",
  requirePermission("customer.create"),
  validate(referralCreateSchemas),
  async (req, res) => {
    const { body } = input(req, referralCreateSchemas);
    const { referral, created } = await referrals.create(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: referral });
  },
);

const codeSchemas = { params: z.strictObject({ customerId: idParamSchema.shape.id }) };
referralsRouter.get(
  "/codes/:customerId",
  requirePermission("customer.view"),
  validate(codeSchemas),
  async (req, res) => {
    const { params } = input(req, codeSchemas);
    res.json({ data: await referrals.codeOf(params.customerId) });
  },
);

referralsRouter.get(
  "/:id",
  requirePermission("referral.manage"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await referrals.get(params.id) });
  },
);

const referralCancelSchemas = { params: idParamSchema, body: cancelReferralBodySchema };
referralsRouter.post(
  "/:id/cancel",
  requirePermission("referral.manage"),
  validate(referralCancelSchemas),
  async (req, res) => {
    const { params, body } = input(req, referralCancelSchemas);
    res.json({ data: await referrals.cancel(authedCtx(req), params.id, body) });
  },
);

/**
 * PUBLIC (docs/06-security.md §3): /api/v1/public/feedback/:token and
 * /api/v1/public/unsubscribe/:token — the unguessable token (feedback) or the signature
 * (unsubscribe) is the credential; rate-limited per address; a bad token answers 404.
 */
const tokenParam = z.strictObject({ token: z.string().min(16).max(80) });
const tokenOnly: RequestHandler = (req, _res, next) => {
  const parsed = tokenParam.safeParse(req.params);
  if (!parsed.success) throw notFound("Link");
  next();
};

export const publicFeedbackRouter: Router = Router();
publicFeedbackRouter.use(shareLinkLimiter);
publicFeedbackRouter.get("/:token", tokenOnly, async (req, res) => {
  const { token } = tokenParam.parse(req.params);
  res.setHeader("Cache-Control", "private, no-store");
  res.json({ data: await feedback.form(token) });
});
const answerSchemas = { body: feedbackAnswerBodySchema };
publicFeedbackRouter.post("/:token", tokenOnly, validate(answerSchemas), async (req, res) => {
  const { token } = tokenParam.parse(req.params);
  const { body } = input(req, answerSchemas);
  res.json({ data: await feedback.answer(token, body) });
});

export const publicUnsubscribeRouter: Router = Router();
publicUnsubscribeRouter.use(shareLinkLimiter);
publicUnsubscribeRouter.get("/:token", tokenOnly, async (req, res) => {
  const { token } = tokenParam.parse(req.params);
  res.setHeader("Cache-Control", "private, no-store");
  res.json({ data: await unsubscribe.view(token) });
});
const unsubscribeSchemas = { body: unsubscribeBodySchema };
publicUnsubscribeRouter.post(
  "/:token",
  tokenOnly,
  validate(unsubscribeSchemas),
  async (req, res) => {
    const { token } = tokenParam.parse(req.params);
    const { body } = input(req, unsubscribeSchemas);
    res.json({ data: await unsubscribe.confirm(token, body.everyChannel) });
  },
);
