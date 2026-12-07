import { timingSafeEqual } from "node:crypto";
import {
  cancelCourierBookingBodySchema,
  COURIER_PROVIDERS,
  courierBookingListQuerySchema,
  courierRemittanceListQuerySchema,
  createCourierBookingBodySchema,
  createCourierRemittanceBodySchema,
  idParamSchema,
  mapAutocompleteQuerySchema,
  mapPlaceParamSchema,
  mapReverseQuerySchema,
  postCourierRemittanceBodySchema,
} from "@supershop/shared";
import express, { Router, type Request } from "express";
import { z } from "zod";
import { env } from "../../config/env";
import { AppError, notFound } from "../../lib/errors";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { sendPdf } from "../../lib/pdf";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { storefrontLimiter, webhookLimiter } from "../../middleware/rate-limit";
import { input, validate } from "../../middleware/validate";
import * as bookings from "./bookings.service";
import { renderParcelLabel } from "./label-pdf";
import * as maps from "./maps.service";
import * as remittances from "./remittances.service";

const idSchemas = { params: idParamSchema };
/**
 * A bearer token. Matches "Bearer abc" (keeps "abc"); leaves "Basic abc".
 * https://regex101.com/?regex=%5EBearer%5Cs%2B&flags=i&testString=Bearer%20abc
 */
const BEARER = /^Bearer\s+/i;

/** /api/v1/couriers/… (task 7.9, INT-03, ONL-18, D-171). */
export const couriersRouter: Router = Router();
couriersRouter.use(requireAuth());
const viewCouriers = requirePermission("courier.view");
const bookCouriers = requirePermission("courier.book");
const reconcile = requirePermission("payment_gateway.reconcile");

const bookingListSchemas = { query: courierBookingListQuerySchema };
couriersRouter.get("/bookings", viewCouriers, validate(bookingListSchemas), async (req, res) => {
  const { query } = input(req, bookingListSchemas);
  const { rows, total } = await bookings.list(authedCtx(req), query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

const bookSchemas = { body: createCourierBookingBodySchema };
couriersRouter.post("/bookings", bookCouriers, validate(bookSchemas), async (req, res) => {
  const { body } = input(req, bookSchemas);
  const { booking, created } = await bookings.book(authedCtx(req), body);
  res.status(created ? 201 : 200).json({ data: booking });
});

couriersRouter.get("/bookings/:id", viewCouriers, validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await bookings.get(authedCtx(req), params.id) });
});

couriersRouter.get("/bookings/:id/label", viewCouriers, validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  const booking = await bookings.get(authedCtx(req), params.id);
  if (!booking.trackingCode) throw notFound("Label");
  sendPdf(res, await renderParcelLabel(booking), `parcel-${booking.order.number}.pdf`);
});

const cancelSchemas = { params: idParamSchema, body: cancelCourierBookingBodySchema };
couriersRouter.post(
  "/bookings/:id/cancel",
  bookCouriers,
  validate(cancelSchemas),
  async (req, res) => {
    const { params, body } = input(req, cancelSchemas);
    res.json({ data: await bookings.cancel(authedCtx(req), params.id, body.reason) });
  },
);

couriersRouter.post(
  "/bookings/:id/refresh",
  viewCouriers,
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await bookings.refresh(authedCtx(req), params.id) });
  },
);

const remittanceListSchemas = { query: courierRemittanceListQuerySchema };
couriersRouter.get("/remittances", reconcile, validate(remittanceListSchemas), async (req, res) => {
  const { query } = input(req, remittanceListSchemas);
  const { rows, total } = await remittances.list(query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

const remittanceSchemas = { body: createCourierRemittanceBodySchema };
couriersRouter.post("/remittances", reconcile, validate(remittanceSchemas), async (req, res) => {
  const { body } = input(req, remittanceSchemas);
  const { remittance, created } = await remittances.create(authedCtx(req), body);
  res.status(created ? 201 : 200).json({ data: remittance });
});

couriersRouter.get("/remittances/:id", reconcile, validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await remittances.get(params.id) });
});

const postSchemas = { params: idParamSchema, body: postCourierRemittanceBodySchema };
couriersRouter.post("/remittances/:id/post", reconcile, validate(postSchemas), async (req, res) => {
  const { params, body } = input(req, postSchemas);
  res.json({ data: await remittances.post(authedCtx(req), params.id, body) });
});

couriersRouter.post("/remittances/:id/cancel", reconcile, validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await remittances.cancel(authedCtx(req), params.id) });
});

/**
 * WEBHOOK: a courier says a parcel moved (Steadfast sends `Authorization: Bearer <secret>`,
 * Pathao `X-PATHAO-Signature: <secret>`, others `?token=<secret>`). The body only names the
 * parcel; its status is asked of the courier itself. Refused when the secret is not set.
 */
function secretGiven(req: Request): boolean {
  const secret = env.COURIER_WEBHOOK_SECRET;
  if (!secret) return false;
  const candidates = [
    (req.get("authorization") ?? "").replace(BEARER, ""),
    req.get("x-pathao-signature") ?? "",
    typeof req.query.token === "string" ? req.query.token : "",
  ];
  const expected = Buffer.from(secret, "utf8");
  return candidates.some((candidate) => {
    const given = Buffer.from(candidate, "utf8");
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}

const courierParam = z.strictObject({ courier: z.enum(COURIER_PROVIDERS) });
export const courierWebhookRouter: Router = Router();
courierWebhookRouter.use(webhookLimiter);
courierWebhookRouter.post("/:courier", express.json({ limit: "64kb" }), async (req, res) => {
  const parsed = courierParam.safeParse(req.params);
  if (!parsed.success) throw notFound("Courier");
  if (!secretGiven(req)) throw new AppError("UNAUTHENTICATED", "Secret missing or wrong");
  const body: unknown = req.body;
  const fields = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  // Pathao checks the integration with this header (the value Pathao gives the merchant).
  if (parsed.data.courier === "pathao" && env.PATHAO_WEBHOOK_INTEGRATION_SECRET) {
    res.setHeader(
      "X-Pathao-Merchant-Webhook-Integration-Secret",
      env.PATHAO_WEBHOOK_INTEGRATION_SECRET,
    );
  }
  res.status(202).json({ data: await bookings.handleWebhook(parsed.data.courier, fields) });
});

/** PUBLIC: address search for the checkout and the back office (the key stays here). */
export const mapsRouter: Router = Router();
mapsRouter.use(storefrontLimiter);
const autocompleteSchemas = { query: mapAutocompleteQuerySchema };
mapsRouter.get("/autocomplete", validate(autocompleteSchemas), async (req, res) => {
  const { query } = input(req, autocompleteSchemas);
  res.json({ data: await maps.autocomplete(query) });
});
const placeSchemas = { params: mapPlaceParamSchema };
mapsRouter.get("/places/:placeId", validate(placeSchemas), async (req, res) => {
  const { params } = input(req, placeSchemas);
  res.json({ data: await maps.place(params.placeId) });
});
const reverseSchemas = { query: mapReverseQuerySchema };
mapsRouter.get("/reverse", validate(reverseSchemas), async (req, res) => {
  const { query } = input(req, reverseSchemas);
  res.json({ data: await maps.reverse(query) });
});
