/**
 * Business customers, their addresses and portal buyers, and contract price lists
 * (B2B-01, 02, 05, 08; task 7.11, D-173).
 */
import type {
  businessBuyerBodySchema,
  businessCustomerListQuerySchema,
  createBusinessCustomerBodySchema,
  createPriceListBodySchema,
  priceListListQuerySchema,
  updateBusinessBuyerBodySchema,
  updateBusinessCustomerBodySchema,
  updatePriceListBodySchema,
} from "@supershop/shared";
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  type B2bPriceListDto,
  type BusinessAddressDto,
  type BusinessBuyerDto,
  type BusinessCustomerDto,
  type StoreAddress,
  addPaisa,
  paisa,
  subtractPaisa,
} from "@supershop/shared";
import { and, asc, desc, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { z } from "zod";
import { db, type DbOrTx } from "../../db/client";
import { businessCustomers, customers, priceLists } from "../../db/schema";
import { AppError, conflictError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { likePattern, pageWindow } from "../../lib/pagination";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import * as authRepository from "../auth/auth.repository";
import * as sessionRepository from "../auth/session.repository";
import * as customersRepository from "../customers/customers.repository";
import { branchRefs, lineVariants } from "../inventory/scope";
import * as repo from "./b2b.repository";

type CreateBody = z.output<typeof createBusinessCustomerBodySchema>;
type UpdateBody = z.output<typeof updateBusinessCustomerBodySchema>;
type ListQuery = z.output<typeof businessCustomerListQuerySchema>;
type BuyerBody = z.output<typeof businessBuyerBodySchema>;
type BuyerUpdate = z.output<typeof updateBusinessBuyerBodySchema>;
type PriceListBody = z.output<typeof createPriceListBodySchema>;
type PriceListUpdate = z.output<typeof updatePriceListBodySchema>;
type PriceListQuery = z.output<typeof priceListListQuerySchema>;

export function addressDto(row: repo.BusinessAddressRow): BusinessAddressDto {
  return {
    id: row.id,
    label: row.label,
    address: row.address as unknown as StoreAddress,
    contactName: row.contactName,
    contactPhone: row.contactPhone,
    isDefault: row.isDefault,
  };
}

/** Only the fields sent (exactOptionalPropertyTypes: no undefined values). */
function sent<T extends object>(fields: T): { [K in keyof T]?: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as {
    [K in keyof T]?: Exclude<T[K], undefined>;
  };
}

/** The company; 404 when the id is not a business customer. */
export async function requireBusiness(database: DbOrTx, customerId: string) {
  const row = await repo.findBusiness(database, customerId);
  if (!row) throw notFound("Business customer");
  return row;
}

/** B2B-08: a company on hold or closed takes no new quotes, orders or deliveries. */
export function assertTrading(row: repo.BusinessCustomerRow): void {
  if (row.status !== "active") {
    throw ruleError(
      BUSINESS_RULES.BUSINESS_CUSTOMER_INACTIVE,
      row.status === "on_hold"
        ? "This company is on hold: lift the hold before trading"
        : "This company is closed",
      { customerId: row.customerId, status: row.status },
    );
  }
}

/** An active address of the company (or its default when none is named). */
export async function addressFor(
  database: DbOrTx,
  customerId: string,
  addressId: string | null,
): Promise<repo.BusinessAddressRow | null> {
  if (addressId === null) {
    const [first] = await repo.addressesOf(database, customerId);
    return first?.isDefault ? first : (first ?? null);
  }
  const row = await repo.findAddress(database, addressId);
  if (!row || row.customerId !== customerId || !row.isActive) {
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
      { path: "addressId", message: "This is not one of the company's addresses" },
    ]);
  }
  return row;
}

function buyerDto(row: Awaited<ReturnType<typeof repo.buyersOf>>[number]): BusinessBuyerDto {
  return {
    id: row.id,
    name: row.name,
    phone: row.phone,
    email: row.email,
    role: row.role,
    isActive: row.isActive,
    lastLoginAt: row.lastLoginAt?.toISOString() ?? null,
  };
}

export async function customerDto(
  database: DbOrTx,
  customerId: string,
): Promise<BusinessCustomerDto> {
  const row = await requireBusiness(database, customerId);
  const [customer] = await repo.customerRefs(database, [customerId]);
  if (!customer) throw notFound("Business customer");
  const branches = await branchRefs(database, [row.branchId]);
  const people = new Map(
    (await repo.userRefs(database, [row.salesRepId])).map((user) => [user.id, user]),
  );
  const list = row.priceListId ? await repo.findPriceList(database, row.priceListId) : undefined;
  const credit = await repo.creditOf(database, customerId);
  const branch = branches.get(row.branchId);
  const rep = row.salesRepId ? people.get(row.salesRepId) : undefined;
  return {
    id: row.customerId,
    customer: { id: customer.id, code: customer.code, name: customer.name, phone: customer.phone },
    legalName: row.legalName,
    bin: row.bin,
    tin: row.tin,
    tradeLicenceNo: row.tradeLicenceNo,
    tradeLicenceExpiresOn: row.tradeLicenceExpiresOn,
    branch: branch ?? { id: row.branchId, code: "", name: "" },
    salesRep: rep ? { id: rep.id, name: rep.name } : null,
    priceList: list ? { id: list.id, name: list.name } : null,
    paymentTermsDays: row.paymentTermsDays,
    minOrderPaisa: row.minOrderPaisa,
    deliveryChargePaisa: row.deliveryChargePaisa,
    freeDeliveryFromPaisa: row.freeDeliveryFromPaisa,
    deliveryWeekdays: row.deliveryWeekdays,
    status: row.status,
    notes: row.notes,
    addresses: (await repo.addressesOf(database, customerId)).map(addressDto),
    buyers: (await repo.buyersOf(database, customerId)).map(buyerDto),
    credit: credit
      ? {
          status: credit.status,
          limitPaisa: credit.limitPaisa,
          balancePaisa: credit.balancePaisa,
          availablePaisa: Math.max(
            0,
            subtractPaisa(paisa(credit.limitPaisa), paisa(credit.balancePaisa)),
          ),
          allowsB2b: credit.allowedChannels.includes("b2b"),
        }
      : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

const SORT_COLUMNS = {
  legalName: businessCustomers.legalName,
  createdAt: businessCustomers.createdAt,
} as const;

export async function list(
  context: AuthedContext,
  query: ListQuery,
): Promise<{ rows: BusinessCustomerDto[]; total: number }> {
  const conditions: (SQL | undefined)[] = [];
  const scope = context.actor.branchIds;
  if (scope !== "all") {
    conditions.push(
      scope.size === 0 ? sql`false` : inArray(businessCustomers.branchId, [...scope]),
    );
  }
  if (query.status) conditions.push(eq(businessCustomers.status, query.status));
  if (query.branchId) conditions.push(eq(businessCustomers.branchId, query.branchId));
  if (query.salesRepId) conditions.push(eq(businessCustomers.salesRepId, query.salesRepId));
  if (query.priceListId) conditions.push(eq(businessCustomers.priceListId, query.priceListId));
  if (query.q) {
    const pattern = likePattern(query.q);
    const byPhone = await customersRepository.phoneCondition(db, query.q);
    conditions.push(
      sql`(${businessCustomers.legalName} ilike ${pattern} or ${customers.name} ilike ${pattern} or ${customers.code} ilike ${pattern}${byPhone ? sql` or ${byPhone}` : sql``} or ${businessCustomers.bin} ilike ${pattern})`,
    );
  }
  const column = SORT_COLUMNS[query.sort.field];
  const { ids, total } = await repo.listBusinesses(
    db,
    and(...conditions),
    [query.sort.direction === "asc" ? asc(column) : desc(column)],
    pageWindow(query),
  );
  const rows: BusinessCustomerDto[] = [];
  for (const id of ids) rows.push(await customerDto(db, id));
  return { rows, total };
}

/** Staff see a company of their branches only (else "not found"). */
export async function visibleBusiness(
  context: AuthedContext,
  database: DbOrTx,
  customerId: string,
): Promise<repo.BusinessCustomerRow> {
  const row = await requireBusiness(database, customerId);
  const scope = context.actor.branchIds;
  if (scope !== "all" && !scope.has(row.branchId)) throw notFound("Business customer");
  return row;
}

export async function get(context: AuthedContext, id: string): Promise<BusinessCustomerDto> {
  await visibleBusiness(context, db, id);
  return customerDto(db, id);
}

async function assertBranch(database: DbOrTx, context: AuthedContext, branchId: string) {
  const [branch] = await repo.branchRow(database, branchId);
  if (!branch || !branch.isActive) {
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
      { path: "branchId", message: "Choose an active branch" },
    ]);
  }
  const scope = context.actor.branchIds;
  if (scope !== "all" && !scope.has(branchId)) throw notFound("Branch");
}

async function assertRep(database: DbOrTx, salesRepId: string | null | undefined) {
  if (!salesRepId) return;
  if (!(await repo.activeStaff(database, salesRepId))) {
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
      { path: "salesRepId", message: "Choose an active staff member" },
    ]);
  }
}

async function assertPriceList(database: DbOrTx, priceListId: string | null | undefined) {
  if (!priceListId) return;
  const list = await repo.findPriceList(database, priceListId);
  if (!list) {
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
      { path: "priceListId", message: "This price list does not exist" },
    ]);
  }
}

function assertOneDefault(addresses: readonly { isDefault: boolean }[]) {
  if (addresses.filter((address) => address.isDefault).length > 1) {
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
      { path: "addresses", message: "Only one address can be the default" },
    ]);
  }
}

export async function create(
  context: AuthedContext,
  body: CreateBody,
): Promise<{ customer: BusinessCustomerDto; created: boolean }> {
  const customerId = body.customerId ?? body.newCustomer?.id;
  if (!customerId) throw new AppError("INTERNAL", "no customer id");
  const existing = await repo.findBusiness(db, customerId);
  if (existing) {
    if (existing.legalName !== body.legalName) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "This customer is already a business");
    }
    return { customer: await customerDto(db, customerId), created: false };
  }
  await assertBranch(db, context, body.branchId);
  await assertRep(db, body.salesRepId);
  await assertPriceList(db, body.priceListId);
  assertOneDefault(body.addresses);
  await db.transaction(async (tx) => {
    const now = new Date();
    if (body.newCustomer) {
      const { newCustomer } = body;
      if (await customersRepository.findCustomer(tx, newCustomer.id)) {
        throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A customer already has this id");
      }
      if (
        newCustomer.phone !== null &&
        (await customersRepository.findByPhone(tx, newCustomer.phone))
      ) {
        throw conflictError(CONFLICT_REASONS.DUPLICATE, "Another customer has this phone", {
          field: "newCustomer.phone",
        });
      }
      const code = await customersRepository.nextCode(tx);
      await customersRepository.insertCustomer(tx, {
        id: newCustomer.id,
        code,
        name: newCustomer.name,
        phone: newCustomer.phone,
        homeBranchId: body.branchId,
        createdAt: now,
        updatedAt: now,
        createdBy: context.actor.id,
        updatedBy: context.actor.id,
      });
      await audit.record(tx, context, {
        action: "customer.created",
        entityType: "customer",
        entityId: newCustomer.id,
        branchId: body.branchId,
        after: { code, name: newCustomer.name, via: "business_customer" },
      });
    } else {
      const customer = await customersRepository.findCustomer(tx, customerId);
      if (!customer || !customer.isActive || customer.mergedIntoId) {
        throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
          { path: "customerId", message: "Choose an active customer" },
        ]);
      }
    }
    await repo.insertBusiness(tx, {
      customerId,
      legalName: body.legalName,
      bin: body.bin,
      tin: body.tin,
      tradeLicenceNo: body.tradeLicenceNo,
      tradeLicenceExpiresOn: body.tradeLicenceExpiresOn,
      branchId: body.branchId,
      salesRepId: body.salesRepId,
      priceListId: body.priceListId,
      paymentTermsDays: body.paymentTermsDays,
      minOrderPaisa: body.minOrderPaisa,
      deliveryChargePaisa: body.deliveryChargePaisa,
      freeDeliveryFromPaisa: body.freeDeliveryFromPaisa,
      deliveryWeekdays: [...body.deliveryWeekdays],
      notes: body.notes,
      createdBy: context.actor.id,
      updatedBy: context.actor.id,
    });
    for (const address of body.addresses) {
      await repo.insertAddress(tx, {
        ...address,
        address: address.address as unknown as Record<string, unknown>,
        customerId,
      });
    }
    await audit.record(tx, context, {
      action: "business_customer.created",
      entityType: "business_customer",
      entityId: customerId,
      branchId: body.branchId,
      after: {
        legalName: body.legalName,
        bin: body.bin,
        priceListId: body.priceListId,
        paymentTermsDays: body.paymentTermsDays,
        addresses: body.addresses.length,
      },
    });
  });
  return { customer: await customerDto(db, customerId), created: true };
}

export async function update(
  context: AuthedContext,
  customerId: string,
  body: UpdateBody,
): Promise<BusinessCustomerDto> {
  await db.transaction(async (tx) => {
    await visibleBusiness(context, tx, customerId);
    const before = await repo.lockBusiness(tx, customerId);
    if (!before) throw notFound("Business customer");
    if (body.branchId !== undefined) await assertBranch(tx, context, body.branchId);
    await assertRep(tx, body.salesRepId);
    await assertPriceList(tx, body.priceListId);
    const { addresses, ...fields } = body;
    await repo.updateBusiness(tx, customerId, {
      ...sent(fields),
      ...(fields.deliveryWeekdays ? { deliveryWeekdays: [...fields.deliveryWeekdays] } : {}),
      updatedBy: context.actor.id,
    });
    if (addresses) {
      assertOneDefault(addresses);
      const current = await repo.addressesOf(tx, customerId, false);
      const known = new Map(current.map((row) => [row.id, row]));
      const kept = new Set(addresses.map((address) => address.id));
      await repo.clearDefaultAddress(tx, customerId);
      // An address taken off stays for the documents that name it.
      for (const row of current) {
        if (!kept.has(row.id) && row.isActive) {
          await repo.updateAddress(tx, row.id, { isActive: false, isDefault: false });
        }
      }
      for (const address of addresses) {
        const values = {
          label: address.label,
          address: address.address as unknown as Record<string, unknown>,
          contactName: address.contactName,
          contactPhone: address.contactPhone,
          isDefault: address.isDefault,
          isActive: true,
        };
        const row = known.get(address.id);
        if (row && row.customerId !== customerId) {
          throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "Another company has this address id");
        }
        if (row) await repo.updateAddress(tx, address.id, values);
        else {
          if (await repo.findAddress(tx, address.id)) {
            throw conflictError(
              CONFLICT_REASONS.ID_MISMATCH,
              "Another company has this address id",
            );
          }
          await repo.insertAddress(tx, { id: address.id, customerId, ...values });
        }
      }
    }
    await audit.record(tx, context, {
      action: "business_customer.updated",
      entityType: "business_customer",
      entityId: customerId,
      branchId: fields.branchId ?? before.branchId,
      before: Object.fromEntries(
        Object.keys(fields).map((key) => [key, before[key as keyof typeof before]]),
      ),
      after: { ...fields, ...(addresses ? { addresses: addresses.length } : {}) },
    });
  });
  return customerDto(db, customerId);
}

// Buyers (B2B-07) ---------------------------------------------------------------------------------

export async function addBuyer(
  context: AuthedContext,
  customerId: string,
  body: BuyerBody,
): Promise<{ customer: BusinessCustomerDto; created: boolean }> {
  const existing = await repo.findBuyer(db, body.id);
  if (existing) {
    if (existing.customerId !== customerId || existing.phone !== body.phone) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different buyer has this id");
    }
    return { customer: await customerDto(db, customerId), created: false };
  }
  await db.transaction(async (tx) => {
    await visibleBusiness(context, tx, customerId);
    const company = await repo.lockBusiness(tx, customerId);
    if (!company) throw notFound("Business customer");
    const email = body.email?.toLowerCase() ?? null;
    if (
      (await repo.phoneUsedByBuyer(tx, body.phone)) ||
      (await repo.userWithPhone(tx, body.phone))
    ) {
      throw ruleError(
        BUSINESS_RULES.BUYER_PHONE_TAKEN,
        "Another portal buyer signs in with this phone",
        { phone: body.phone },
      );
    }
    const roleId = await repo.buyerRoleId(tx);
    if (!roleId) throw new AppError("INTERNAL", "the b2b_buyer role is missing; run the seed");
    const userId = body.id;
    await authRepository.insertCustomerUser(
      tx,
      {
        id: userId,
        type: "customer",
        name: body.name,
        phone: body.phone,
        email,
        customerId,
        createdBy: context.actor.id,
      },
      roleId,
    );
    await repo.insertBuyer(tx, {
      id: body.id,
      customerId,
      userId,
      name: body.name,
      phone: body.phone,
      email,
      role: body.role,
      createdBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "business_buyer.created",
      entityType: "business_buyer",
      entityId: body.id,
      branchId: company.branchId,
      after: { customerId, name: body.name, role: body.role, phone: body.phone },
    });
  });
  return { customer: await customerDto(db, customerId), created: true };
}

export async function updateBuyer(
  context: AuthedContext,
  customerId: string,
  buyerId: string,
  body: BuyerUpdate,
): Promise<BusinessCustomerDto> {
  await db.transaction(async (tx) => {
    const company = await visibleBusiness(context, tx, customerId);
    const before = await repo.lockBuyer(tx, buyerId);
    if (!before || before.customerId !== customerId) throw notFound("Buyer");
    if (body.isActive === true && !before.isActive) {
      if (await repo.phoneUsedByBuyer(tx, before.phone, before.id)) {
        throw ruleError(
          BUSINESS_RULES.BUYER_PHONE_TAKEN,
          "Another portal buyer signs in with this phone",
          { phone: before.phone },
        );
      }
    }
    const email = body.email === undefined ? undefined : (body.email?.toLowerCase() ?? null);
    await repo.updateBuyer(tx, buyerId, {
      ...(body.name !== undefined ? { name: body.name } : {}),
      ...(email !== undefined ? { email } : {}),
      ...(body.role !== undefined ? { role: body.role } : {}),
      ...(body.isActive !== undefined ? { isActive: body.isActive } : {}),
    });
    await repo.updateUser(tx, before.userId, {
      ...(body.name !== undefined ? { name: body.name } : {}),
      ...(email !== undefined ? { email } : {}),
      ...(body.isActive !== undefined ? { isActive: body.isActive } : {}),
      updatedBy: context.actor.id,
    });
    // A buyer taken off (or moved to a role that sees less) signs in again.
    if (body.isActive === false || (body.role !== undefined && body.role !== before.role)) {
      await sessionRepository.revokeUserSessions(
        tx,
        before.userId,
        body.isActive === false ? "user_deactivated" : "roles_changed",
        new Date(),
      );
    }
    await audit.record(tx, context, {
      action: "business_buyer.updated",
      entityType: "business_buyer",
      entityId: buyerId,
      branchId: company.branchId,
      before: {
        name: before.name,
        email: before.email,
        role: before.role,
        isActive: before.isActive,
      },
      after: body,
    });
  });
  return customerDto(db, customerId);
}

// Price lists (B2B-02) ----------------------------------------------------------------------------

export async function priceListDto(database: DbOrTx, id: string): Promise<B2bPriceListDto> {
  const row = await repo.findPriceList(database, id);
  if (!row) throw notFound("Price list");
  const items = await repo.priceItemsOf(database, id);
  const variantIds = [...new Set(items.map((item) => item.variantId))];
  const names = await lineVariants(database, variantIds);
  // The company-wide shelf price beside each contract price.
  const shelf = new Map(
    (await repo.existingVariants(database, variantIds)).map((variant) => [variant.id, variant]),
  );
  return {
    id: row.id,
    name: row.name,
    validFrom: row.validFrom,
    validTo: row.validTo,
    isActive: row.isActive,
    notes: row.notes,
    customerCount: await repo.priceListCustomerCount(database, id),
    items: items.map((item) => {
      const variant = names.get(item.variantId);
      return {
        variantId: item.variantId,
        sku: variant?.sku ?? "",
        name: variant ? `${variant.productName} ${variant.name}`.trim() : "",
        minQtyMilli: item.minQtyMilli,
        pricePaisa: item.pricePaisa,
        shelfPricePaisa: shelf.get(item.variantId)?.pricePaisa ?? 0,
        unitCode: variant?.unitCode ?? "",
        saleType: shelf.get(item.variantId)?.saleType ?? "piece",
      };
    }),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

async function assertVariants(database: DbOrTx, ids: readonly string[]) {
  const found = new Set((await repo.existingVariants(database, ids)).map((row) => row.id));
  const missing = ids.filter((id) => !found.has(id));
  if (missing.length > 0) {
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
      { path: "items", message: `Unknown products: ${missing.length}` },
    ]);
  }
}

export async function listPriceLists(
  _context: AuthedContext,
  query: PriceListQuery,
): Promise<{ rows: B2bPriceListDto[]; total: number }> {
  const conditions: (SQL | undefined)[] = [];
  if (query.active !== undefined) conditions.push(eq(priceLists.isActive, query.active));
  if (query.q) conditions.push(sql`${priceLists.name} ilike ${likePattern(query.q)}`);
  const column = query.sort.field === "name" ? priceLists.name : priceLists.createdAt;
  const { ids, total } = await repo.listPriceLists(
    db,
    and(...conditions),
    [query.sort.direction === "asc" ? asc(column) : desc(column)],
    pageWindow(query),
  );
  const rows: B2bPriceListDto[] = [];
  for (const id of ids) rows.push(await priceListDto(db, id));
  return { rows, total };
}

export function getPriceList(_context: AuthedContext, id: string): Promise<B2bPriceListDto> {
  return priceListDto(db, id);
}

export async function createPriceList(
  context: AuthedContext,
  body: PriceListBody,
): Promise<{ priceList: B2bPriceListDto; created: boolean }> {
  const existing = await repo.findPriceList(db, body.id);
  if (existing) {
    if (existing.name !== body.name) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different price list has this id");
    }
    return { priceList: await priceListDto(db, body.id), created: false };
  }
  await assertVariants(
    db,
    body.items.map((item) => item.variantId),
  );
  await db.transaction(async (tx) => {
    if (await repo.priceListNameTaken(tx, body.name)) {
      throw conflictError(CONFLICT_REASONS.DUPLICATE, "Another price list has this name", {
        field: "name",
      });
    }
    await repo.insertPriceList(tx, {
      id: body.id,
      name: body.name,
      validFrom: body.validFrom,
      validTo: body.validTo,
      notes: body.notes,
      createdBy: context.actor.id,
    });
    await repo.replacePriceItems(
      tx,
      body.id,
      body.items.map((item) => ({ id: newId(), priceListId: body.id, ...item })),
    );
    await audit.record(tx, context, {
      action: "business_price_list.created",
      entityType: "business_price_list",
      entityId: body.id,
      branchId: null,
      after: {
        name: body.name,
        validFrom: body.validFrom,
        validTo: body.validTo,
        items: body.items,
      },
    });
  });
  return { priceList: await priceListDto(db, body.id), created: true };
}

export async function updatePriceList(
  context: AuthedContext,
  id: string,
  body: PriceListUpdate,
): Promise<B2bPriceListDto> {
  if (body.items)
    await assertVariants(
      db,
      body.items.map((item) => item.variantId),
    );
  await db.transaction(async (tx) => {
    const before = await repo.lockPriceList(tx, id);
    if (!before) throw notFound("Price list");
    if (body.name !== undefined && (await repo.priceListNameTaken(tx, body.name, id))) {
      throw conflictError(CONFLICT_REASONS.DUPLICATE, "Another price list has this name", {
        field: "name",
      });
    }
    const validFrom = body.validFrom !== undefined ? body.validFrom : before.validFrom;
    const validTo = body.validTo !== undefined ? body.validTo : before.validTo;
    if (validFrom && validTo && validTo < validFrom) {
      throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
        { path: "validTo", message: "The list ends before it starts" },
      ]);
    }
    const { items, ...fields } = body;
    await repo.updatePriceList(tx, id, sent(fields));
    const beforeItems = items ? await repo.priceItemsOf(tx, id) : [];
    if (items) {
      await repo.replacePriceItems(
        tx,
        id,
        items.map((item) => ({ id: newId(), priceListId: id, ...item })),
      );
    }
    await audit.record(tx, context, {
      action: "business_price_list.updated",
      entityType: "business_price_list",
      entityId: id,
      branchId: null,
      before: {
        name: before.name,
        validFrom: before.validFrom,
        validTo: before.validTo,
        isActive: before.isActive,
        ...(items
          ? {
              items: beforeItems.map((item) => ({
                variantId: item.variantId,
                minQtyMilli: item.minQtyMilli,
                pricePaisa: item.pricePaisa,
              })),
            }
          : {}),
      },
      after: body,
    });
  });
  return priceListDto(db, id);
}

/** Sum helper for DTO totals (all money through the shared helpers). */
export function sumPaisa(values: readonly number[]): number {
  return addPaisa(...values.map((value) => paisa(value)));
}
