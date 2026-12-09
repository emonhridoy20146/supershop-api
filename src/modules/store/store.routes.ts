import {
  reportOrderProblemBodySchema,
  cancelCreditMandateBodySchema,
  createCreditMandateBodySchema,
  createCreditTransferClaimBodySchema,
  startCreditRepaymentBodySchema,
  ownConsentBodySchema,
  ownDataRequestBodySchema,
  checkoutBodySchema,
  checkoutQuoteBodySchema,
  idParamSchema,
  putCartBodySchema,
  storeSavedAddressBodySchema,
  updateStoreSavedAddressBodySchema,
  storeBranchQuerySchema,
  storeProductListQuerySchema,
  storeProductParamSchema,
  storeBannerQuerySchema,
  storeSlotQuerySchema,
  storeOrderListQuerySchema,
  storeZoneMatchQuerySchema,
  storeRecommendationQuerySchema,
  storeSponsoredQuerySchema,
  recordAdClicksBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import * as messaging from "../messaging/messaging.service";
import * as mandates from "../credit/mandates.service";
import * as repayments from "../credit/repayments.service";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { sendDownload } from "../../lib/send-file";
import * as privacyRequests from "../privacy/requests.service";
import { requireAuth, requirePermission, signedInUserId } from "../../middleware/auth";
import { clientIp, storefrontLimiter } from "../../middleware/rate-limit";
import { input, validate } from "../../middleware/validate";
import * as catalog from "./catalog.service";
import { cancelByCustomer } from "../orders/orders.service";
import * as orderProblems from "../orders/order-problems.service";
import { storeTiers } from "../crm/tiers.service";
import * as addresses from "./addresses.service";
import * as checkout from "./checkout.service";
import * as storefront from "./storefront.service";
import * as recommendations from "./recommendations.service";
import * as adBookings from "../display/ad-bookings.service";

/**
 * /api/v1/store — the storefront (ONL-01…04, 11). Catalog, branches, zones and slots are public
 * (docs/06 §3, D-120); the cart, quote, checkout and the customer's orders need a customer
 * session with `store.order`. Every route shares the per-address storefront limit.
 */
export const storeRouter: Router = Router();
storeRouter.use(storefrontLimiter);

storeRouter.get("/branches", async (_req, res) => {
  res.json({ data: await catalog.branches() });
});

/** MKT-01: the membership levels, for the shop's membership page. */
storeRouter.get("/tiers", async (_req, res) => {
  res.json({ data: await storeTiers() });
});

/**
 * ADS-01 (D-224): the sponsored products of a search, category or home page, each marked
 * Sponsored. Serving counts a view, so the answer is never cached. D-227: a view counts once per
 * visitor (the signed-in customer, else the network address) within the de-duplication window.
 */
const sponsoredSchemas = { query: storeSponsoredQuerySchema };
storeRouter.get("/sponsored", validate(sponsoredSchemas), async (req, res) => {
  const { query } = input(req, sponsoredSchemas);
  const userId = await signedInUserId(req);
  const visitor = userId ? `user:${userId}` : `ip:${clientIp(req)}`;
  res.setHeader("Cache-Control", "private, no-store");
  res.json({ data: await adBookings.sponsored(query, visitor) });
});

/** ADS-01 (D-224): taps on sponsored products, each against the view it was served with. */
const adClickSchemas = { body: recordAdClicksBodySchema };
storeRouter.post("/ad-clicks", validate(adClickSchemas), async (req, res) => {
  const { body } = input(req, adClickSchemas);
  res.json({ data: await adBookings.recordClicks(body) });
});

const branchSchemas = { query: storeBranchQuerySchema };
storeRouter.get("/zones", validate(branchSchemas), async (req, res) => {
  const { query } = input(req, branchSchemas);
  res.json({ data: await catalog.zones(query.branchId) });
});

const matchSchemas = { query: storeZoneMatchQuerySchema };
storeRouter.get("/zones/match", validate(matchSchemas), async (req, res) => {
  const { query } = input(req, matchSchemas);
  res.json({ data: await catalog.matchZone(query) });
});

const slotSchemas = { query: storeSlotQuerySchema };
storeRouter.get("/slots", validate(slotSchemas), async (req, res) => {
  const { query } = input(req, slotSchemas);
  res.json({ data: await catalog.slots(query.branchId, query.from) });
});

/** ONL-16 (D-172): "frequently bought together" for a product. */
const recommendationSchemas = { query: storeRecommendationQuerySchema };
storeRouter.get("/recommendations", validate(recommendationSchemas), async (req, res) => {
  const { query } = input(req, recommendationSchemas);
  res.json({ data: await recommendations.boughtTogether(query.branchId, query.productId) });
});

/** ONL-16: the home page sections — public, and personalised for a signed-in customer. */
storeRouter.get("/home", validate(branchSchemas), async (req, res) => {
  const { query } = input(req, branchSchemas);
  res.json({ data: await recommendations.home(query.branchId) });
});

storeRouter.get(
  "/home/for-me",
  requireAuth(),
  requirePermission("store.order"),
  validate(branchSchemas),
  async (req, res) => {
    const { query } = input(req, branchSchemas);
    res.json({ data: await recommendations.homeFor(authedCtx(req), query.branchId) });
  },
);

storeRouter.get("/info", async (_req, res) => {
  res.json({ data: await storefront.storeInfo() });
});

const bannerSchemas = { query: storeBannerQuerySchema };
storeRouter.get("/banners", validate(bannerSchemas), async (req, res) => {
  const { query } = input(req, bannerSchemas);
  res.json({ data: await storefront.storeBanners(query.placement) });
});

storeRouter.get("/featured", validate(branchSchemas), async (req, res) => {
  const { query } = input(req, branchSchemas);
  res.json({ data: await storefront.storeFeatured(query.branchId) });
});

storeRouter.get("/catalog/categories", async (_req, res) => {
  res.json({ data: await catalog.categories() });
});

const productListSchemas = { query: storeProductListQuerySchema };
storeRouter.get("/catalog/products", validate(productListSchemas), async (req, res) => {
  const { query } = input(req, productListSchemas);
  const { rows, total } = await catalog.products(query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

const productSchemas = { params: storeProductParamSchema, query: storeBranchQuerySchema };
storeRouter.get("/catalog/products/:slug", validate(productSchemas), async (req, res) => {
  const { params, query } = input(req, productSchemas);
  res.json({ data: await catalog.product(query.branchId, params.slug) });
});

// Signed-in customers.

storeRouter.get("/account", requireAuth(), requirePermission("store.order"), async (req, res) => {
  res.json({ data: await storefront.storeAccount(authedCtx(req)) });
});

/** CUS-08 (D-197): the customer's own consents, given or withdrawn as easily as at the counter. */
storeRouter.get("/consents", requireAuth(), requirePermission("store.order"), async (req, res) => {
  const context = authedCtx(req);
  res.setHeader("Cache-Control", "private, no-store");
  res.json({ data: await messaging.customerConsents(await checkout.customerOf(context)) });
});

const ownConsentSchemas = { body: ownConsentBodySchema };
storeRouter.post(
  "/consents",
  requireAuth(),
  requirePermission("store.order"),
  validate(ownConsentSchemas),
  async (req, res) => {
    const context = authedCtx(req);
    const { body } = input(req, ownConsentSchemas);
    const customerId = await checkout.customerOf(context);
    const result = await messaging.recordOwnConsent(context, customerId, body);
    res.status(result.created ? 201 : 200).json({ data: result.consents });
  },
);

/** CUS-09 (D-243): the customer's own data requests; their sign-in is the identity check. */
storeRouter.get(
  "/privacy/requests",
  requireAuth(),
  requirePermission("store.order"),
  async (req, res) => {
    const customerId = await checkout.customerOf(authedCtx(req));
    res.setHeader("Cache-Control", "private, no-store");
    res.json({ data: await privacyRequests.ownRequests(customerId) });
  },
);

const ownRequestSchemas = { body: ownDataRequestBodySchema };
storeRouter.post(
  "/privacy/requests",
  requireAuth(),
  requirePermission("store.order"),
  validate(ownRequestSchemas),
  async (req, res) => {
    const context = authedCtx(req);
    const { body } = input(req, ownRequestSchemas);
    const customerId = await checkout.customerOf(context);
    const result = await privacyRequests.createOwnRequest(context, customerId, body);
    res.status(result.created ? 201 : 200).json({ data: result.request });
  },
);

const ownExportSchemas = { params: idParamSchema };
storeRouter.get(
  "/privacy/requests/:id/export",
  requireAuth(),
  requirePermission("store.order"),
  validate(ownExportSchemas),
  async (req, res) => {
    const context = authedCtx(req);
    const { params } = input(req, ownExportSchemas);
    const customerId = await checkout.customerOf(context);
    sendDownload(res, await privacyRequests.exportRequest(context, params.id, customerId));
  },
);

// CRD-19 (D-201): the customer's credit dues, paid from the app.
storeRouter.get("/credit", requireAuth(), requirePermission("store.account"), async (req, res) => {
  const customerId = await checkout.customerOf(authedCtx(req));
  res.setHeader("Cache-Control", "private, no-store");
  res.json({ data: await repayments.appPage(customerId) });
});

const repaySchemas = { body: startCreditRepaymentBodySchema };
storeRouter.post(
  "/credit/pay",
  requireAuth(),
  requirePermission("store.account"),
  validate(repaySchemas),
  async (req, res) => {
    const { body } = input(req, repaySchemas);
    const customerId = await checkout.customerOf(authedCtx(req));
    res.status(201).json({ data: await repayments.startFromApp(customerId, body) });
  },
);

const transferClaimSchemas = { body: createCreditTransferClaimBodySchema };
storeRouter.post(
  "/credit/transfer-claims",
  requireAuth(),
  requirePermission("store.account"),
  validate(transferClaimSchemas),
  async (req, res) => {
    const context = authedCtx(req);
    const { body } = input(req, transferClaimSchemas);
    const customerId = await checkout.customerOf(context);
    const result = await repayments.claimFromApp(context, customerId, body);
    res.status(result.created ? 201 : 200).json({ data: result.page });
  },
);

// CRD-20 (D-202): bKash auto-debit of the dues, set up and cancelled by the customer.
const autoDebitSchemas = { body: createCreditMandateBodySchema };
storeRouter.post(
  "/credit/auto-debit",
  requireAuth(),
  requirePermission("store.account"),
  validate(autoDebitSchemas),
  async (req, res) => {
    const context = authedCtx(req);
    const { body } = input(req, autoDebitSchemas);
    const customerId = await checkout.customerOf(context);
    const result = await mandates.createMandate(context, customerId, "app", body);
    res.status(result.created ? 201 : 200).json({ data: result.mandate });
  },
);

const autoDebitCancelSchemas = { params: idParamSchema, body: cancelCreditMandateBodySchema };
storeRouter.post(
  "/credit/auto-debit/:id/cancel",
  requireAuth(),
  requirePermission("store.account"),
  validate(autoDebitCancelSchemas),
  async (req, res) => {
    const context = authedCtx(req);
    const { params, body } = input(req, autoDebitCancelSchemas);
    const customerId = await checkout.customerOf(context);
    res.json({ data: await mandates.cancelOwn(context, customerId, params.id, body.reason) });
  },
);

storeRouter.get("/cart", requireAuth(), requirePermission("store.order"), async (req, res) => {
  res.json({ data: await checkout.getCart(authedCtx(req)) });
});

const cartSchemas = { body: putCartBodySchema };
storeRouter.put(
  "/cart",
  requireAuth(),
  requirePermission("store.order"),
  validate(cartSchemas),
  async (req, res) => {
    const { body } = input(req, cartSchemas);
    res.json({ data: await checkout.putCart(authedCtx(req), body) });
  },
);

// APP-03 (D-260): the customer's saved delivery addresses.
storeRouter.get(
  "/addresses",
  requireAuth(),
  requirePermission("store.account"),
  async (req, res) => {
    res.setHeader("Cache-Control", "private, no-store");
    res.json({ data: await addresses.list(authedCtx(req)) });
  },
);

const addAddressSchemas = { body: storeSavedAddressBodySchema };
storeRouter.post(
  "/addresses",
  requireAuth(),
  requirePermission("store.account"),
  validate(addAddressSchemas),
  async (req, res) => {
    const { body } = input(req, addAddressSchemas);
    const { address, created } = await addresses.add(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: address });
  },
);

const updateAddressSchemas = { params: idParamSchema, body: updateStoreSavedAddressBodySchema };
storeRouter.patch(
  "/addresses/:id",
  requireAuth(),
  requirePermission("store.account"),
  validate(updateAddressSchemas),
  async (req, res) => {
    const { params, body } = input(req, updateAddressSchemas);
    res.json({ data: await addresses.update(authedCtx(req), params.id, body) });
  },
);

const removeAddressSchemas = { params: idParamSchema };
storeRouter.delete(
  "/addresses/:id",
  requireAuth(),
  requirePermission("store.account"),
  validate(removeAddressSchemas),
  async (req, res) => {
    const { params } = input(req, removeAddressSchemas);
    await addresses.remove(authedCtx(req), params.id);
    res.status(204).end();
  },
);

const quoteSchemas = { body: checkoutQuoteBodySchema };
storeRouter.post(
  "/checkout/quote",
  requireAuth(),
  requirePermission("store.order"),
  validate(quoteSchemas),
  async (req, res) => {
    const { body } = input(req, quoteSchemas);
    const context = authedCtx(req);
    res.json({
      data: await checkout.quote(context, await addresses.withSavedAddress(context, body)),
    });
  },
);

const checkoutSchemas = { body: checkoutBodySchema };
storeRouter.post(
  "/checkout",
  requireAuth(),
  requirePermission("store.order"),
  validate(checkoutSchemas),
  async (req, res) => {
    const { body } = input(req, checkoutSchemas);
    const context = authedCtx(req);
    const { order, created } = await checkout.checkout(
      context,
      await addresses.withSavedAddress(context, body),
    );
    res.status(created ? 201 : 200).json({ data: order });
  },
);

const myOrdersSchemas = { query: storeOrderListQuerySchema };
storeRouter.get(
  "/orders",
  requireAuth(),
  requirePermission("store.order"),
  validate(myOrdersSchemas),
  async (req, res) => {
    const { query } = input(req, myOrdersSchemas);
    const { rows, total } = await checkout.myOrders(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const orderSchemas = { params: idParamSchema };
storeRouter.get(
  "/orders/:id",
  requireAuth(),
  requirePermission("store.order"),
  validate(orderSchemas),
  async (req, res) => {
    const { params } = input(req, orderSchemas);
    const context = authedCtx(req);
    res.json({ data: await checkout.orderOf(await checkout.customerOf(context), params.id) });
  },
);

storeRouter.post(
  "/orders/:id/cancel",
  requireAuth(),
  requirePermission("store.order"),
  validate(orderSchemas),
  async (req, res) => {
    const { params } = input(req, orderSchemas);
    const context = authedCtx(req);
    const customerId = await checkout.customerOf(context);
    await cancelByCustomer(context, customerId, params.id);
    res.json({ data: await checkout.orderOf(customerId, params.id) });
  },
);

// ONL-24 (D-207): "Report a problem" with a delivered order, and where each report stands.
storeRouter.get(
  "/orders/:id/problems",
  requireAuth(),
  requirePermission("store.order"),
  validate(orderSchemas),
  async (req, res) => {
    const { params } = input(req, orderSchemas);
    const customerId = await checkout.customerOf(authedCtx(req));
    res.json({ data: await orderProblems.ofOrder(customerId, params.id) });
  },
);

const reportProblemSchemas = { params: idParamSchema, body: reportOrderProblemBodySchema };
storeRouter.post(
  "/orders/:id/problems",
  requireAuth(),
  requirePermission("store.order"),
  validate(reportProblemSchemas),
  async (req, res) => {
    const { params, body } = input(req, reportProblemSchemas);
    const context = authedCtx(req);
    const customerId = await checkout.customerOf(context);
    const result = await orderProblems.report(context, customerId, params.id, body);
    res.status(result.created ? 201 : 200).json({ data: result.problem });
  },
);

storeRouter.post(
  "/orders/:id/reorder",
  requireAuth(),
  requirePermission("store.order"),
  validate(orderSchemas),
  async (req, res) => {
    const { params } = input(req, orderSchemas);
    res.json({ data: await checkout.reorder(authedCtx(req), params.id) });
  },
);
