/**
 * Customers (CUS-01…04): the company-wide customer master with groups, addresses, loyalty points
 * and purchase history. A phone number belongs to one customer. Customers and groups are synced
 * to terminals, so they are deactivated, never deleted. Points change only through the points
 * ledger service.
 */
import {
  BUSINESS_RULES,
  businessDateOf,
  CONFLICT_REASONS,
  MAX_CUSTOMER_ADDRESSES,
  maskName,
  maskPhone,
  type CustomerAddressBody,
  type CustomerAddressDto,
  type CustomerDto,
  type CustomerGroupDto,
  type CustomerSaleDto,
  type CustomerSalesSummaryDto,
  type Guardian,
  type PointsEntryDto,
  type PointsSummaryDto,
} from "@supershop/shared";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { isPgError, PG_ERROR } from "../../db/errors";
import { AppError, conflictError, duplicateError, notFound, ruleError } from "../../lib/errors";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { loyaltyMembers } from "../messaging/consents.service";
import { findConsent } from "../messaging/consents.repository";
import { recordConsentIn } from "../messaging/messaging.service";
import * as customersRepository from "./customers.repository";
import { namedAs } from "./naming";
import type { CustomerAddressRow, CustomerGroupRow, CustomerRow } from "./customers.repository";
import * as pointsRepository from "./points.repository";
import * as pointsService from "./points.service";

function fieldError(path: string, message: string): AppError {
  return new AppError("VALIDATION_FAILED", "Check the highlighted fields", [{ path, message }]);
}

function staleError(what: string): AppError {
  return conflictError(
    CONFLICT_REASONS.STALE,
    `Someone else changed this ${what}. Reload and try again.`,
  );
}

// ---------------------------------------------------------------------------------------------
// Groups (CUS-04)

async function groupDtos(rows: readonly CustomerGroupRow[]): Promise<CustomerGroupDto[]> {
  const counts = await customersRepository.customerCounts(
    db,
    rows.map((row) => row.id),
  );
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    discountBp: row.discountBp,
    isActive: row.isActive,
    customerCount: counts.get(row.id) ?? 0,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }));
}

async function groupDto(id: string): Promise<CustomerGroupDto> {
  const row = await customersRepository.findGroup(db, id);
  if (!row) throw notFound("Customer group");
  const [dto] = await groupDtos([row]);
  if (!dto) throw notFound("Customer group");
  return dto;
}

export async function listGroups(
  _context: AuthedContext,
  query: Parameters<typeof customersRepository.listGroups>[1] &
    Parameters<typeof customersRepository.listGroups>[2],
): Promise<{ rows: CustomerGroupDto[]; total: number }> {
  const result = await customersRepository.listGroups(db, query, query);
  return { rows: await groupDtos(result.rows), total: result.total };
}

export function getGroup(_context: AuthedContext, id: string): Promise<CustomerGroupDto> {
  return groupDto(id);
}

function mapGroupNameViolation(error: unknown): never {
  if (isPgError(error, PG_ERROR.UNIQUE_VIOLATION, "customer_groups_name_lower_uq")) {
    throw duplicateError("name", "Another customer group has this name");
  }
  throw error;
}

export async function createGroup(
  context: AuthedContext,
  body: { readonly id: string; readonly name: string; readonly discountBp: number | null },
): Promise<{ group: CustomerGroupDto; created: boolean }> {
  const existing = await customersRepository.findGroup(db, body.id);
  if (existing) {
    if (existing.name !== body.name) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different customer group has this id");
    }
    return { group: await groupDto(body.id), created: false };
  }
  if (await customersRepository.groupNameTaken(db, body.name)) {
    throw duplicateError("name", "Another customer group has this name");
  }
  try {
    await db.transaction(async (tx) => {
      const now = new Date();
      const row = await customersRepository.insertGroup(tx, {
        ...body,
        createdAt: now,
        updatedAt: now,
        createdBy: context.actor.id,
        updatedBy: context.actor.id,
      });
      await audit.record(tx, context, {
        action: "customer_group.created",
        entityType: "customer_group",
        entityId: row.id,
        branchId: null,
        after: { name: row.name, discountBp: row.discountBp },
      });
    });
  } catch (error) {
    mapGroupNameViolation(error);
  }
  return { group: await groupDto(body.id), created: true };
}

export async function updateGroup(
  context: AuthedContext,
  id: string,
  body: {
    readonly name?: string | undefined;
    readonly discountBp?: number | null | undefined;
    readonly ifUnmodifiedSince?: string | undefined;
  },
): Promise<CustomerGroupDto> {
  if (body.name !== undefined && (await customersRepository.groupNameTaken(db, body.name, id))) {
    throw duplicateError("name", "Another customer group has this name");
  }
  try {
    await db.transaction(async (tx) => {
      const current = await customersRepository.lockGroup(tx, id);
      if (!current) throw notFound("Customer group");
      if (
        body.ifUnmodifiedSince &&
        current.updatedAt.getTime() > Date.parse(body.ifUnmodifiedSince)
      ) {
        throw staleError("customer group");
      }
      const next = {
        name: body.name ?? current.name,
        discountBp: body.discountBp === undefined ? current.discountBp : body.discountBp,
      };
      if (next.name === current.name && next.discountBp === current.discountBp) return;
      await customersRepository.updateGroup(tx, id, {
        ...next,
        updatedAt: new Date(),
        updatedBy: context.actor.id,
      });
      await audit.record(tx, context, {
        action: "customer_group.updated",
        entityType: "customer_group",
        entityId: id,
        branchId: null,
        before: { name: current.name, discountBp: current.discountBp },
        after: next,
      });
    });
  } catch (error) {
    mapGroupNameViolation(error);
  }
  return groupDto(id);
}

/** A deactivated group gives no member discount and takes no new customers. */
export async function setGroupActive(
  context: AuthedContext,
  id: string,
  isActive: boolean,
): Promise<CustomerGroupDto> {
  await db.transaction(async (tx) => {
    const current = await customersRepository.lockGroup(tx, id);
    if (!current) throw notFound("Customer group");
    if (current.isActive === isActive) return;
    await customersRepository.updateGroup(tx, id, {
      isActive,
      updatedAt: new Date(),
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "customer_group.status_changed",
      entityType: "customer_group",
      entityId: id,
      branchId: null,
      before: { isActive: current.isActive },
      after: { isActive },
    });
  });
  return groupDto(id);
}

/** The group must exist and be active, and stays so until the transaction commits. */
async function useActiveGroup(tx: Tx, groupId: string): Promise<void> {
  const group = await customersRepository.shareGroup(tx, groupId);
  if (!group) throw fieldError("groupId", "This customer group does not exist");
  if (!group.isActive) throw fieldError("groupId", "This customer group is deactivated");
}

// ---------------------------------------------------------------------------------------------
// Customers (CUS-01)

function addressDto(row: CustomerAddressRow): CustomerAddressDto {
  return {
    id: row.id,
    label: row.label,
    line: row.line,
    area: row.area,
    lat: row.lat === null ? null : Number(row.lat),
    lng: row.lng === null ? null : Number(row.lng),
    upazila: row.upazila,
    district: row.district,
    division: row.division,
    postcode: row.postcode,
    landmark: row.landmark,
    isDefault: row.isDefault,
  };
}

/** Full name, phone, contact details and purchase history (AUTH-14). */
export function canSeeDetails(context: AuthedContext): boolean {
  return context.actor.permissions.has("customer.view_details");
}

/** What a counter sees of a customer (AUTH-14): enough to confirm the person, and the points. */
function maskCustomer(dto: CustomerDto): CustomerDto {
  return {
    ...dto,
    // A customer without a name already shows a masked number (D-276).
    name: dto.givenName === null ? dto.name : maskName(dto.name),
    givenName: dto.givenName === null ? null : maskName(dto.givenName),
    phone: dto.phone === null ? null : maskPhone(dto.phone),
    email: null,
    notes: null,
    birthDate: null,
    addresses: [],
    masked: true,
  };
}

async function customerDtos(
  context: AuthedContext,
  rows: readonly CustomerRow[],
  database: DbOrTx = db,
): Promise<CustomerDto[]> {
  const ids = rows.map((row) => row.id);
  const [facts, addresses, loyal] = await Promise.all([
    customersRepository.customerFacts(database, ids),
    customersRepository.addressesOf(database, ids),
    loyaltyMembers(database, ids),
  ]);
  const masked = !canSeeDetails(context);
  const showCredit = !masked && context.actor.permissions.has("credit.view");
  const today = businessDateOf(new Date());
  return rows.map((row) => {
    const fact = facts.find((candidate) => candidate.id === row.id);
    const dto: CustomerDto = {
      id: row.id,
      code: row.code,
      name: row.name,
      givenName: row.nameGiven ? row.name : null,
      phone: row.phone,
      email: row.email,
      group:
        row.groupId === null || !fact?.groupName
          ? null
          : { id: row.groupId, name: fact.groupName, discountBp: fact.groupDiscountBp ?? null },
      tier:
        fact?.tierId &&
        fact.tierName &&
        fact.tierActive &&
        fact.tierValidUntil &&
        fact.tierValidUntil >= today
          ? { id: fact.tierId, name: fact.tierName, validUntil: fact.tierValidUntil }
          : null,
      marketingConsent: row.marketingConsent,
      loyaltyConsent: loyal.has(row.id),
      notes: row.notes,
      birthDate: row.birthDate,
      homeBranch:
        row.homeBranchId === null || !fact?.branchCode
          ? null
          : { id: row.homeBranchId, code: fact.branchCode, name: fact.branchName ?? "" },
      isActive: row.isActive,
      pointsBalance: fact?.pointsBalance ?? 0,
      addresses: addresses.filter((address) => address.customerId === row.id).map(addressDto),
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
    if (masked) return maskCustomer(dto);
    if (!showCredit) return dto;
    return {
      ...dto,
      credit:
        fact?.creditStatus == null
          ? null
          : {
              status: fact.creditStatus,
              limitPaisa: fact.creditLimitPaisa ?? 0,
              balancePaisa: fact.creditBalancePaisa ?? 0,
              overdueSince: fact.creditOverdueSince ?? null,
            },
    };
  });
}

async function customerDto(context: AuthedContext, id: string): Promise<CustomerDto> {
  const row = await customersRepository.findCustomer(db, id);
  if (!row) throw notFound("Customer");
  const [dto] = await customerDtos(context, [row]);
  if (!dto) throw notFound("Customer");
  return dto;
}

export async function list(
  context: AuthedContext,
  query: Parameters<typeof customersRepository.listCustomers>[1] &
    Parameters<typeof customersRepository.listCustomers>[2],
): Promise<{ rows: CustomerDto[]; total: number }> {
  const result = await customersRepository.listCustomers(db, query, query);
  if (query.q) {
    // Searches by name or number are audited (AUTH-15); the phone in the term is masked.
    const term = query.q.replace(/\d{7,}/gu, (digits) => maskPhone(digits));
    await db.transaction((tx) =>
      audit.record(tx, context, {
        action: "customer.searched",
        entityType: "customer",
        entityId: null,
        after: { q: term, total: result.total },
      }),
    );
  }
  return { rows: await customerDtos(context, result.rows), total: result.total };
}

export function get(context: AuthedContext, id: string): Promise<CustomerDto> {
  return customerDto(context, id);
}

/** POS lookup by phone or code: active customers only. */
export async function lookup(
  context: AuthedContext,
  query: { readonly phone?: string | undefined; readonly code?: string | undefined },
): Promise<CustomerDto> {
  const row = query.phone
    ? await customersRepository.findByPhone(db, query.phone)
    : query.code
      ? await customersRepository.findByCode(db, query.code)
      : undefined;
  const found = row?.isActive ? row : undefined;
  // Every lookup is audited, misses too, so probing numbers shows up (AUTH-15).
  await db.transaction((tx) =>
    audit.record(tx, context, {
      action: "customer.looked_up",
      entityType: "customer",
      entityId: found?.id ?? null,
      after: {
        by: query.phone ? "phone" : "code",
        ...(query.phone ? { phone: maskPhone(query.phone) } : { code: query.code }),
        found: found !== undefined,
      },
    }),
  );
  if (!found) throw notFound("Customer");
  return customerDto(context, found.id);
}

function phoneTaken(existing: CustomerRow): AppError {
  return conflictError(
    CONFLICT_REASONS.DUPLICATE,
    `This phone number belongs to ${existing.code}`,
    {
      field: "phone",
      customerId: existing.id,
    },
  );
}

/** An audit change set with its mobile number masked (CUS-12, D-244). */
function maskedPhoneIn(values: Record<string, unknown>): Record<string, unknown> {
  const { phone } = values;
  return typeof phone === "string" ? { ...values, phone: maskPhone(phone) } : values;
}

function mapCustomerViolation(error: unknown): never {
  if (
    isPgError(error, PG_ERROR.UNIQUE_VIOLATION, "customers_phone_uq") ||
    isPgError(error, PG_ERROR.UNIQUE_VIOLATION, "customers_phone_hash_uq")
  ) {
    throw conflictError(
      CONFLICT_REASONS.DUPLICATE,
      "This phone number belongs to another customer",
      {
        field: "phone",
      },
    );
  }
  throw error;
}

async function insertAddressRow(
  tx: Tx,
  customerId: string,
  address: CustomerAddressBody & { readonly isDefault: boolean },
  now: Date,
): Promise<CustomerAddressRow> {
  if (address.isDefault) await customersRepository.clearDefaultAddress(tx, customerId);
  return customersRepository.insertAddress(tx, {
    id: address.id,
    customerId,
    label: address.label,
    line: address.line,
    area: address.area ?? null,
    lat: address.lat == null ? null : address.lat.toFixed(6),
    lng: address.lng == null ? null : address.lng.toFixed(6),
    upazila: address.upazila ?? null,
    district: address.district ?? null,
    division: address.division ?? null,
    postcode: address.postcode ?? null,
    landmark: address.landmark ?? null,
    isDefault: address.isDefault,
    createdAt: now,
    updatedAt: now,
  });
}

export async function create(
  context: AuthedContext,
  body: {
    readonly id: string;
    /** `null`: a retail customer who gave only a mobile number (D-276). */
    readonly name: string | null;
    readonly phone: string | null;
    readonly email: string | null;
    readonly groupId: string | null;
    readonly marketingConsent: boolean;
    readonly loyaltyConsent?: boolean;
    readonly guardian?: Guardian | null;
    readonly notes: string | null;
    readonly birthDate?: string | null;
    readonly addresses: readonly (CustomerAddressBody & { readonly isDefault: boolean })[];
  },
): Promise<{ customer: CustomerDto; created: boolean }> {
  const existing = await customersRepository.findCustomer(db, body.id);
  if (existing) {
    if (
      (existing.nameGiven ? existing.name : null) !== body.name ||
      existing.phone !== body.phone
    ) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different customer has this id");
    }
    return { customer: await customerDto(context, body.id), created: false };
  }
  if (body.phone !== null) {
    const owner = await customersRepository.findByPhone(db, body.phone);
    if (owner) throw phoneTaken(owner);
  }
  const named = namedAs(body.name, body.phone);
  try {
    await db.transaction(async (tx) => {
      if (body.groupId !== null) await useActiveGroup(tx, body.groupId);
      const now = new Date();
      const code = await customersRepository.nextCode(tx);
      const row = await customersRepository.insertCustomer(tx, {
        id: body.id,
        code,
        ...named,
        phone: body.phone,
        email: body.email,
        groupId: body.groupId,
        marketingConsent: body.marketingConsent,
        notes: body.notes,
        birthDate: body.birthDate ?? null,
        homeBranchId: context.branchId,
        createdAt: now,
        updatedAt: now,
        createdBy: context.actor.id,
        updatedBy: context.actor.id,
      });
      for (const address of body.addresses) await insertAddressRow(tx, row.id, address, now);
      // CUS-07 (D-166): the tick on the form is a consent record of its own.
      if (body.marketingConsent) {
        await recordConsentIn(tx, context, {
          customerId: row.id,
          purpose: "marketing",
          channel: null,
          action: "grant",
          source: "staff",
          guardian: body.guardian ?? null,
        });
      }
      // CUS-07 (D-197): joining the loyalty programme at the counter.
      if (body.loyaltyConsent) {
        await recordConsentIn(tx, context, {
          customerId: row.id,
          purpose: "loyalty",
          channel: null,
          action: "grant",
          source: "counter",
          guardian: body.guardian ?? null,
        });
      }
      await audit.record(tx, context, {
        action: "customer.created",
        entityType: "customer",
        entityId: row.id,
        branchId: context.branchId,
        after: {
          code,
          name: row.name,
          // CUS-12 (D-244): the number is sealed on the customer; the audit keeps it masked.
          phone: row.phone === null ? null : maskPhone(row.phone),
          groupId: row.groupId,
          marketingConsent: row.marketingConsent,
          addresses: body.addresses.length,
        },
      });
    });
  } catch (error) {
    mapCustomerViolation(error);
  }
  return { customer: await customerDto(context, body.id), created: true };
}

type Field = "phone" | "email" | "groupId" | "marketingConsent" | "notes" | "birthDate";

async function lockForChange(tx: Tx, id: string, ifUnmodifiedSince?: string) {
  const row = await customersRepository.lockCustomer(tx, id);
  if (!row) throw notFound("Customer");
  if (ifUnmodifiedSince && row.updatedAt.getTime() > Date.parse(ifUnmodifiedSince)) {
    throw staleError("customer");
  }
  return row;
}

export async function update(
  context: AuthedContext,
  id: string,
  body: {
    /** `null` clears the name; the customer is then shown by their masked number (D-276). */
    readonly name?: string | null | undefined;
    readonly phone?: string | null | undefined;
    readonly email?: string | null | undefined;
    readonly groupId?: string | null | undefined;
    readonly marketingConsent?: boolean | undefined;
    readonly loyaltyConsent?: boolean | undefined;
    readonly guardian?: Guardian | null | undefined;
    readonly notes?: string | null | undefined;
    readonly birthDate?: string | null | undefined;
    readonly ifUnmodifiedSince?: string | undefined;
  },
): Promise<CustomerDto> {
  if (body.phone) {
    const owner = await customersRepository.findByPhone(db, body.phone, id);
    if (owner) throw phoneTaken(owner);
  }
  try {
    await db.transaction(async (tx) => {
      const current = await lockForChange(tx, id, body.ifUnmodifiedSince);
      const fields = [
        "phone",
        "email",
        "groupId",
        "marketingConsent",
        "notes",
        "birthDate",
      ] as const;
      const changed: string[] = fields.filter(
        (key) => body[key] !== undefined && body[key] !== current[key],
      );
      // D-276: the name as given, or the masked number that stands for it.
      const givenBefore = current.nameGiven ? current.name : null;
      const givenAfter = body.name === undefined ? givenBefore : body.name;
      const phoneAfter = body.phone === undefined ? current.phone : body.phone;
      const named = namedAs(givenAfter, phoneAfter);
      const nameChanged = named.name !== current.name || named.nameGiven !== current.nameGiven;
      if (nameChanged) changed.unshift("name");
      const guardian = body.guardian ?? null;
      if (changed.length > 0) {
        if (changed.includes("groupId") && body.groupId) await useActiveGroup(tx, body.groupId);
        const values: Record<string, unknown> = Object.fromEntries(
          fields.filter((key) => changed.includes(key)).map((key) => [key, body[key]]),
        );
        if (nameChanged) Object.assign(values, named);
        await customersRepository.updateCustomer(tx, id, {
          ...values,
          updatedAt: new Date(),
          updatedBy: context.actor.id,
        });
        await audit.record(tx, context, {
          action: "customer.updated",
          entityType: "customer",
          entityId: id,
          branchId: context.branchId,
          before: maskedPhoneIn(
            Object.fromEntries(
              changed.map((key) => [key, key === "name" ? current.name : current[key as Field]]),
            ),
          ),
          after: maskedPhoneIn(values),
        });
      }
      // Consents after the change, so a new birth date counts for the guardian rule (CUS-13).
      if (changed.includes("marketingConsent")) {
        await recordConsentIn(tx, context, {
          customerId: id,
          purpose: "marketing",
          channel: null,
          action: body.marketingConsent ? "grant" : "withdraw",
          source: "staff",
          guardian,
        });
      }
      // CUS-07 (D-197): the loyalty tick is only a consent record.
      if (body.loyaltyConsent !== undefined) {
        const member = (await loyaltyMembers(tx, [id])).has(id);
        if (member !== body.loyaltyConsent) {
          await recordConsentIn(tx, context, {
            customerId: id,
            purpose: "loyalty",
            channel: null,
            action: body.loyaltyConsent ? "grant" : "withdraw",
            source: "staff",
            guardian,
          });
        }
      }
    });
  } catch (error) {
    mapCustomerViolation(error);
  }
  return customerDto(context, id);
}

/**
 * CUS-07 / CUS-13 (D-201): enrols an existing customer in the loyalty programme at the counter,
 * with their consent (a minor's is given by the guardian). Retried with the same id: no change.
 */
export async function enrolLoyalty(
  context: AuthedContext,
  id: string,
  body: { readonly id: string; readonly guardian: Guardian | null },
): Promise<{ customer: CustomerDto; created: boolean }> {
  const existing = await findConsent(db, body.id);
  if (existing) {
    if (existing.customerId !== id || existing.purpose !== "loyalty") {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different consent record has this id");
    }
    return { customer: await customerDto(context, id), created: false };
  }
  const created = await db.transaction(async (tx) => {
    const current = await customersRepository.lockCustomer(tx, id);
    if (!current) throw notFound("Customer");
    if (!current.isActive) {
      throw ruleError(BUSINESS_RULES.CUSTOMER_INACTIVE, "This customer is deactivated");
    }
    if ((await loyaltyMembers(tx, [id])).has(id)) return false;
    await recordConsentIn(tx, context, {
      id: body.id,
      customerId: id,
      purpose: "loyalty",
      channel: null,
      action: "grant",
      source: "counter",
      guardian: body.guardian,
    });
    return true;
  });
  return { customer: await customerDto(context, id), created };
}

export async function setActive(
  context: AuthedContext,
  id: string,
  isActive: boolean,
): Promise<CustomerDto> {
  await db.transaction(async (tx) => {
    const current = await lockForChange(tx, id);
    if (current.isActive === isActive) return;
    if (isActive && current.phone) {
      const owner = await customersRepository.findByPhone(tx, current.phone, id);
      if (owner) throw phoneTaken(owner);
    }
    await customersRepository.updateCustomer(tx, id, {
      isActive,
      updatedAt: new Date(),
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "customer.status_changed",
      entityType: "customer",
      entityId: id,
      branchId: context.branchId,
      before: { isActive: current.isActive },
      after: { isActive },
    });
  });
  return customerDto(context, id);
}

// ---------------------------------------------------------------------------------------------
// Addresses

export async function addAddress(
  context: AuthedContext,
  customerId: string,
  body: CustomerAddressBody & { readonly isDefault: boolean },
): Promise<CustomerDto> {
  await db.transaction(async (tx) => {
    await lockForChange(tx, customerId);
    const existing = await customersRepository.findAddress(tx, customerId, body.id);
    if (existing) return;
    if ((await customersRepository.addressCount(tx, customerId)) >= MAX_CUSTOMER_ADDRESSES) {
      throw fieldError("id", `A customer has at most ${MAX_CUSTOMER_ADDRESSES} addresses`);
    }
    const now = new Date();
    const row = await insertAddressRow(tx, customerId, body, now);
    await customersRepository.updateCustomer(tx, customerId, {
      updatedAt: now,
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "customer.address_added",
      entityType: "customer",
      entityId: customerId,
      branchId: context.branchId,
      after: addressDto(row),
    });
  });
  return customerDto(context, customerId);
}

export async function updateAddress(
  context: AuthedContext,
  customerId: string,
  addressId: string,
  body: {
    readonly label?: string | undefined;
    readonly line?: string | undefined;
    readonly area?: string | null | undefined;
    readonly lat?: number | null | undefined;
    readonly lng?: number | null | undefined;
    readonly upazila?: string | null | undefined;
    readonly district?: string | null | undefined;
    readonly division?: string | null | undefined;
    readonly postcode?: string | null | undefined;
    readonly landmark?: string | null | undefined;
    readonly isDefault?: boolean | undefined;
  },
): Promise<CustomerDto> {
  await db.transaction(async (tx) => {
    await lockForChange(tx, customerId);
    const current = await customersRepository.findAddress(tx, customerId, addressId);
    if (!current) throw notFound("Address");
    const lat =
      body.lat === undefined ? current.lat : body.lat === null ? null : body.lat.toFixed(6);
    const lng =
      body.lng === undefined ? current.lng : body.lng === null ? null : body.lng.toFixed(6);
    if ((lat === null) !== (lng === null)) {
      throw fieldError("lng", "Give both latitude and longitude, or neither");
    }
    const now = new Date();
    if (body.isDefault) await customersRepository.clearDefaultAddress(tx, customerId, addressId);
    const updated = await customersRepository.updateAddress(tx, addressId, {
      label: body.label ?? current.label,
      line: body.line ?? current.line,
      area: body.area === undefined ? current.area : body.area,
      lat,
      lng,
      upazila: body.upazila === undefined ? current.upazila : body.upazila,
      district: body.district === undefined ? current.district : body.district,
      division: body.division === undefined ? current.division : body.division,
      postcode: body.postcode === undefined ? current.postcode : body.postcode,
      landmark: body.landmark === undefined ? current.landmark : body.landmark,
      isDefault: body.isDefault ?? current.isDefault,
      updatedAt: now,
    });
    await customersRepository.updateCustomer(tx, customerId, {
      updatedAt: now,
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "customer.address_updated",
      entityType: "customer",
      entityId: customerId,
      branchId: context.branchId,
      before: addressDto(current),
      after: addressDto(updated),
    });
  });
  return customerDto(context, customerId);
}

export async function removeAddress(
  context: AuthedContext,
  customerId: string,
  addressId: string,
): Promise<CustomerDto> {
  await db.transaction(async (tx) => {
    await lockForChange(tx, customerId);
    const current = await customersRepository.findAddress(tx, customerId, addressId);
    if (!current) throw notFound("Address");
    try {
      await customersRepository.deleteAddress(tx, addressId);
    } catch (error) {
      if (isPgError(error, PG_ERROR.FOREIGN_KEY_VIOLATION)) {
        throw conflictError(
          CONFLICT_REASONS.INVALID_STATE,
          "This address is used by an order and is kept",
        );
      }
      throw error;
    }
    await customersRepository.updateCustomer(tx, customerId, {
      updatedAt: new Date(),
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "customer.address_removed",
      entityType: "customer",
      entityId: customerId,
      branchId: context.branchId,
      before: addressDto(current),
    });
  });
  return customerDto(context, customerId);
}

// ---------------------------------------------------------------------------------------------
// Points (CUS-03)

export async function pointsSummary(
  _context: AuthedContext,
  customerId: string,
): Promise<PointsSummaryDto> {
  if (!(await customersRepository.findCustomer(db, customerId))) throw notFound("Customer");
  const [balance, soon] = await Promise.all([
    pointsRepository.balanceOf(db, customerId),
    pointsService.expiringSoon(customerId),
  ]);
  return { balance, expiringSoon: Math.min(balance, soon.points), nextExpiryOn: soon.nextExpiryOn };
}

type EntryRow = Awaited<ReturnType<typeof pointsRepository.listEntries>>["rows"][number];

function entryDto(row: EntryRow): PointsEntryDto {
  const { entry } = row;
  return {
    id: entry.id,
    type: entry.type,
    points: entry.points,
    balanceAfter: entry.balanceAfter,
    businessDate: entry.businessDate,
    expiresOn: entry.expiresOn,
    ref:
      entry.refType !== null && entry.refId !== null
        ? { type: entry.refType, id: entry.refId }
        : null,
    branch:
      entry.branchId === null || row.branchCode === null
        ? null
        : { id: entry.branchId, code: row.branchCode, name: row.branchName ?? "" },
    note: entry.note,
    createdBy: entry.createdBy === null ? null : { id: entry.createdBy, name: row.userName ?? "" },
    createdAt: entry.createdAt.toISOString(),
  };
}

export async function pointsLedger(
  _context: AuthedContext,
  customerId: string,
  query: Parameters<typeof pointsRepository.listEntries>[2] &
    Parameters<typeof pointsRepository.listEntries>[3],
): Promise<{ rows: PointsEntryDto[]; total: number }> {
  if (!(await customersRepository.findCustomer(db, customerId))) throw notFound("Customer");
  const result = await pointsRepository.listEntries(db, customerId, query, query);
  return { rows: result.rows.map(entryDto), total: result.total };
}

/** A hand adjustment with a reason (`points.adjust`), idempotent on the entry id. */
export async function adjustPoints(
  context: AuthedContext,
  customerId: string,
  body: { readonly id: string; readonly points: number; readonly reason: string },
): Promise<{ summary: PointsSummaryDto; created: boolean }> {
  const existing = await pointsRepository.findEntry(db, body.id);
  if (existing) {
    if (existing.customerId !== customerId || existing.points !== body.points) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different points entry has this id");
    }
    return { summary: await pointsSummary(context, customerId), created: false };
  }
  await db.transaction(async (tx) => {
    const customer = await lockForChange(tx, customerId);
    if (!customer.isActive && body.points > 0) {
      throw ruleError(
        BUSINESS_RULES.CUSTOMER_INACTIVE,
        "A deactivated customer cannot be given points",
      );
    }
    const posted = await pointsService.post(tx, {
      id: body.id,
      customerId,
      branchId: context.branchId,
      type: "adjust",
      points: body.points,
      businessDate: businessDateOf(new Date()),
      refType: "points_adjustment",
      refId: body.id,
      note: body.reason,
      createdBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "points.adjusted",
      entityType: "customer",
      entityId: customerId,
      branchId: context.branchId,
      after: { points: posted.points, balanceAfter: posted.balanceAfter },
      reason: body.reason,
    });
  });
  return { summary: await pointsSummary(context, customerId), created: true };
}

// ---------------------------------------------------------------------------------------------
// Purchase history (CUS-02)

export async function purchaseHistory(
  context: AuthedContext,
  customerId: string,
  query: {
    readonly from?: string | undefined;
    readonly to?: string | undefined;
    readonly branchId?: string | undefined;
    readonly page: number;
    readonly pageSize: number;
    readonly sort: { readonly direction: "asc" | "desc" };
  },
): Promise<{ rows: CustomerSaleDto[]; total: number; summary: CustomerSalesSummaryDto }> {
  if (!(await customersRepository.findCustomer(db, customerId))) throw notFound("Customer");
  const scope = context.actor.branchIds;
  const result = await customersRepository.salesOf(
    db,
    customerId,
    { ...query, branchIds: scope === "all" ? "all" : [...scope] },
    query,
  );
  const instant = (value: Date | string | null | undefined) =>
    value === null || value === undefined ? null : new Date(value).toISOString();
  return {
    rows: result.rows.map(({ sale, branchCode, branchName, itemCount }) => ({
      id: sale.id,
      invoiceNo: sale.invoiceNo,
      soldAt: sale.soldAt.toISOString(),
      businessDate: sale.businessDate,
      branch: { id: sale.branchId, code: branchCode, name: branchName },
      status: sale.status,
      totalPaisa: sale.totalPaisa,
      creditPaisa: sale.creditPaisa,
      pointsEarned: sale.pointsEarned,
      pointsRedeemed: sale.pointsRedeemed,
      itemCount,
    })),
    total: result.summary?.total ?? 0,
    summary: {
      saleCount: result.summary?.completed ?? 0,
      totalPaisa: Number(result.summary?.totalPaisa ?? 0),
      firstSaleAt: instant(result.summary?.first),
      lastSaleAt: instant(result.summary?.last),
    },
  };
}
