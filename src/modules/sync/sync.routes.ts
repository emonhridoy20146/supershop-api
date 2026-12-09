import {
  idParamSchema,
  registerTerminalBodySchema,
  registrationCodeBodySchema,
  resolveSyncFlagBodySchema,
  resolveSyncFlagsBodySchema,
  revokeTerminalKeyBodySchema,
  storedValueHoldBodySchema,
  syncCatalogQuerySchema,
  syncChangesQuerySchema,
  syncFlagListQuerySchema,
  syncGiftCardBalanceBodySchema,
  syncPushBodySchema,
  unsentExportBodySchema,
  type SyncHelloDto,
} from "@supershop/shared";
import { Router } from "express";
import { z } from "zod";
import { db } from "../../db/client";
import { listMeta } from "../../lib/pagination";
import { authedCtx, ctx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { deviceStoredValueLimiter, registrationLimiter } from "../../middleware/rate-limit";
import { input, validate } from "../../middleware/validate";
import { getSetting } from "../org/settings.service";
import * as changes from "./changes.service";
import { deviceOf, requireDevice } from "./device";
import * as flags from "./flags.service";
import * as holds from "./holds.service";
import * as pushService from "./push.service";
import * as registration from "./registration.service";
import * as syncRepository from "./sync.repository";

/**
 * /api/v1/sync — the desktop counter's own endpoints (docs/08, D-252). `POST /register` is
 * public (one-time code, rate-limited); every other route needs the device key.
 */
export const syncRouter: Router = Router();

const registerSchemas = { body: registerTerminalBodySchema };
syncRouter.post("/register", registrationLimiter, validate(registerSchemas), async (req, res) => {
  const { body } = input(req, registerSchemas);
  res.status(201).json({ data: await registration.register(ctx(req), body) });
});

syncRouter.get("/hello", requireDevice(), async (req, res) => {
  const device = deviceOf(req);
  const now = new Date();
  await syncRepository.updateTerminal(db, device.terminalId, { lastSeenAt: now });
  const minAppVersion = await getSetting("pos.desktopMinAppVersion");
  const data: SyncHelloDto = {
    serverTime: now.toISOString(),
    terminal: { id: device.terminalId, code: device.terminalCode, name: device.terminalName },
    branch: { id: device.branchId, code: device.branchCode, name: device.branchName },
    active: true,
    minAppVersion: minAppVersion === "" ? null : minAppVersion,
  };
  res.json({ data });
});

const changesSchemas = { query: syncChangesQuerySchema };
syncRouter.get("/changes", requireDevice(), validate(changesSchemas), async (req, res) => {
  const { query } = input(req, changesSchemas);
  const device = deviceOf(req);
  const data = await changes.changes(device, query);
  await syncRepository.updateTerminal(db, device.terminalId, {
    lastSeenAt: new Date(),
    ...(data.hasMore ? {} : { lastSyncAt: new Date() }),
  });
  res.json({ data });
});

const catalogSchemas = { query: syncCatalogQuerySchema };
syncRouter.get("/catalog", requireDevice(), validate(catalogSchemas), async (req, res) => {
  const { query } = input(req, catalogSchemas);
  res.json({ data: await changes.catalogPage(deviceOf(req), query) });
});

const pushSchemas = { body: syncPushBodySchema };
syncRouter.post("/push", requireDevice(), validate(pushSchemas), async (req, res) => {
  const { body } = input(req, pushSchemas);
  res.json({ data: await pushService.push(deviceOf(req), body, ctx(req)) });
});

// D-254: gift cards and the wallet are checked and held online, before the counter's sale.
const giftCardBalanceSchemas = { body: syncGiftCardBalanceBodySchema };
syncRouter.post(
  "/gift-cards/balance",
  requireDevice(),
  deviceStoredValueLimiter,
  validate(giftCardBalanceSchemas),
  async (req, res) => {
    const { body } = input(req, giftCardBalanceSchemas);
    res.json({ data: await holds.giftCardBalance(body.code) });
  },
);

const holdSchemas = { body: storedValueHoldBodySchema };
syncRouter.post(
  "/holds",
  requireDevice(),
  deviceStoredValueLimiter,
  validate(holdSchemas),
  async (req, res) => {
    const { body } = input(req, holdSchemas);
    res.status(201).json({ data: await holds.take(deviceOf(req), body) });
  },
);

/** /api/v1/desktop-terminals — desktop counters' sync health (back office, task 9.10). */
export const desktopTerminalsRouter: Router = Router();
desktopTerminalsRouter.use(requireAuth());

const terminalsQuery = { query: z.strictObject({ branchId: z.uuidv7().optional() }) };
desktopTerminalsRouter.get(
  "/",
  requirePermission("terminal.view"),
  validate(terminalsQuery),
  async (req, res) => {
    const { query } = input(req, terminalsQuery);
    res.json({ data: await flags.terminals(authedCtx(req), query) });
  },
);

const codeSchemas = { params: idParamSchema, body: registrationCodeBodySchema };
desktopTerminalsRouter.post(
  "/:id/registration-code",
  requirePermission("terminal.manage"),
  validate(codeSchemas),
  async (req, res) => {
    const { params, body } = input(req, codeSchemas);
    res.status(201).json({ data: await registration.issueCode(authedCtx(req), params.id, body) });
  },
);

const revokeSchemas = { params: idParamSchema, body: revokeTerminalKeyBodySchema };
desktopTerminalsRouter.post(
  "/:id/revoke-key",
  requirePermission("terminal.manage"),
  validate(revokeSchemas),
  async (req, res) => {
    const { params, body } = input(req, revokeSchemas);
    await registration.revokeKey(authedCtx(req), params.id, body);
    res.json({ data: { revoked: true } });
  },
);

const exportSchemas = { body: unsentExportBodySchema };
desktopTerminalsRouter.post(
  "/exports",
  requirePermission("sync.review"),
  validate(exportSchemas),
  async (req, res) => {
    const { body } = input(req, exportSchemas);
    res.json({ data: await pushService.uploadExport(authedCtx(req), body) });
  },
);

/** /api/v1/sync-flags — review flags raised by offline documents (docs/08 §5–6). */
export const syncFlagsRouter: Router = Router();
syncFlagsRouter.use(requireAuth());
const review = requirePermission("sync.review");

const listSchemas = { query: syncFlagListQuerySchema };
syncFlagsRouter.get("/", review, validate(listSchemas), async (req, res) => {
  const { query } = input(req, listSchemas);
  const { rows, total } = await flags.listFlags(authedCtx(req), query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

const resolveManySchemas = { body: resolveSyncFlagsBodySchema };
syncFlagsRouter.post("/resolve", review, validate(resolveManySchemas), async (req, res) => {
  const { body } = input(req, resolveManySchemas);
  res.json({ data: await flags.resolveFlags(authedCtx(req), body.ids, body.note) });
});

const idSchemas = { params: idParamSchema };
syncFlagsRouter.get("/:id", review, validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await flags.getFlag(authedCtx(req), params.id) });
});

const resolveSchemas = { params: idParamSchema, body: resolveSyncFlagBodySchema };
syncFlagsRouter.post("/:id/resolve", review, validate(resolveSchemas), async (req, res) => {
  const { params, body } = input(req, resolveSchemas);
  res.json({ data: await flags.resolveFlag(authedCtx(req), params.id, body.note) });
});
