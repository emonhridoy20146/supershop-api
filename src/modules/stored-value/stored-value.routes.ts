import {
  adjustGiftCardBodySchema,
  createGiftCardBatchBodySchema,
  giftCardActionBodySchema,
  giftCardEntriesQuerySchema,
  giftCardListQuerySchema,
  giftCardLookupBodySchema,
  idParamSchema,
  issueComplimentaryGiftCardBodySchema,
  sellGiftCardsBodySchema,
  walletAdjustBodySchema,
  walletEntriesQuerySchema,
  walletTopupBodySchema,
  walletWithdrawBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { z } from "zod";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requireBranch, requirePermission } from "../../middleware/auth";
import { shareLinkLimiter } from "../../middleware/rate-limit";
import { input, validate } from "../../middleware/validate";
import * as giftCards from "./gift-cards.service";
import * as wallet from "./wallet.service";

const idSchemas = { params: idParamSchema };

/** /api/v1/gift-cards/… (task 7.7, MKT-05, POS-23, D-169). */
export const giftCardsRouter: Router = Router();
giftCardsRouter.use(requireAuth());
const viewCards = requirePermission("gift_card.view");
const manageCards = requirePermission("gift_card.manage");

const listSchemas = { query: giftCardListQuerySchema };
giftCardsRouter.get("/", viewCards, validate(listSchemas), async (req, res) => {
  const { query } = input(req, listSchemas);
  const { rows, total } = await giftCards.list(query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

const batchSchemas = { body: createGiftCardBatchBodySchema };
giftCardsRouter.post("/batches", manageCards, validate(batchSchemas), async (req, res) => {
  const { body } = input(req, batchSchemas);
  const result = await giftCards.createBatch(authedCtx(req), body);
  res.status(result.created ? 201 : 200).json({ data: result.batch });
});

const sellSchemas = { body: sellGiftCardsBodySchema };
giftCardsRouter.post(
  "/sales",
  requirePermission("gift_card.sell"),
  requireBranch(),
  validate(sellSchemas),
  async (req, res) => {
    const { body } = input(req, sellSchemas);
    const result = await giftCards.sell(authedCtx(req), body);
    res.status(result.created ? 201 : 200).json({ data: result.sale });
  },
);

giftCardsRouter.get("/sales/:id", viewCards, validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await giftCards.getSale(authedCtx(req), params.id) });
});

const issueSchemas = { body: issueComplimentaryGiftCardBodySchema };
giftCardsRouter.post(
  "/complimentary",
  manageCards,
  requireBranch(),
  validate(issueSchemas),
  async (req, res) => {
    const { body } = input(req, issueSchemas);
    const result = await giftCards.issueComplimentary(authedCtx(req), body);
    res.status(result.created ? 201 : 200).json({ data: result.sale });
  },
);

const lookupSchemas = { body: giftCardLookupBodySchema };
giftCardsRouter.post("/lookup", viewCards, validate(lookupSchemas), async (req, res) => {
  const { body } = input(req, lookupSchemas);
  res.json({ data: await giftCards.lookup(body.code) });
});

giftCardsRouter.get("/:id", viewCards, validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await giftCards.get(params.id) });
});

const entriesSchemas = { params: idParamSchema, query: giftCardEntriesQuerySchema };
giftCardsRouter.get("/:id/entries", viewCards, validate(entriesSchemas), async (req, res) => {
  const { params, query } = input(req, entriesSchemas);
  const { rows, total } = await giftCards.entries(params.id, query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

const actionSchemas = { params: idParamSchema, body: giftCardActionBodySchema };
giftCardsRouter.post("/:id/actions", manageCards, validate(actionSchemas), async (req, res) => {
  const { params, body } = input(req, actionSchemas);
  res.json({ data: await giftCards.act(authedCtx(req), params.id, body) });
});

const adjustSchemas = { params: idParamSchema, body: adjustGiftCardBodySchema };
giftCardsRouter.post(
  "/:id/adjustments",
  manageCards,
  requireBranch(),
  validate(adjustSchemas),
  async (req, res) => {
    const { params, body } = input(req, adjustSchemas);
    res.json({ data: await giftCards.adjust(authedCtx(req), params.id, body) });
  },
);

/** /api/v1/public/gift-cards/balance: the customer's own balance check (rate-limited). */
export const publicGiftCardsRouter: Router = Router();
publicGiftCardsRouter.post(
  "/balance",
  shareLinkLimiter,
  validate(lookupSchemas),
  async (req, res) => {
    const { body } = input(req, lookupSchemas);
    res.json({ data: await giftCards.balance(body.code) });
  },
);

/** /api/v1/wallets/… (task 7.7, MKT-06, D-169). */
export const walletsRouter: Router = Router();
walletsRouter.use(requireAuth());
const viewWallets = requirePermission("wallet.view");
const adjustWallets = requirePermission("wallet.adjust");

const topupSchemas = { body: walletTopupBodySchema };
walletsRouter.post(
  "/topups",
  requirePermission("wallet.topup"),
  requireBranch(),
  validate(topupSchemas),
  async (req, res) => {
    const { body } = input(req, topupSchemas);
    const result = await wallet.topup(authedCtx(req), body);
    res.status(result.created ? 201 : 200).json({ data: result.transaction });
  },
);

const withdrawSchemas = { body: walletWithdrawBodySchema };
walletsRouter.post(
  "/withdrawals",
  adjustWallets,
  requireBranch(),
  validate(withdrawSchemas),
  async (req, res) => {
    const { body } = input(req, withdrawSchemas);
    const result = await wallet.withdraw(authedCtx(req), body);
    res.status(result.created ? 201 : 200).json({ data: result.transaction });
  },
);

const walletAdjustSchemas = { body: walletAdjustBodySchema };
walletsRouter.post(
  "/adjustments",
  adjustWallets,
  requireBranch(),
  validate(walletAdjustSchemas),
  async (req, res) => {
    const { body } = input(req, walletAdjustSchemas);
    res.json({ data: await wallet.adjust(authedCtx(req), body) });
  },
);

walletsRouter.get("/transactions/:id", viewWallets, validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await wallet.getTransaction(authedCtx(req), params.id) });
});

const customerSchemas = { params: z.strictObject({ customerId: idParamSchema.shape.id }) };
walletsRouter.get("/:customerId", viewWallets, validate(customerSchemas), async (req, res) => {
  const { params } = input(req, customerSchemas);
  res.json({ data: await wallet.get(params.customerId) });
});

const walletEntriesSchemas = {
  params: customerSchemas.params,
  query: walletEntriesQuerySchema,
};
walletsRouter.get(
  "/:customerId/entries",
  viewWallets,
  validate(walletEntriesSchemas),
  async (req, res) => {
    const { params, query } = input(req, walletEntriesSchemas);
    const { rows, total } = await wallet.entries(params.customerId, query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);
