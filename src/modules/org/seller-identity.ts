/**
 * ORG-13 (D-146): who sells in a branch — the legal entity the branch belongs to. The main
 * (default) entity's identity is the business profile; any other entity carries its own name,
 * BIN, TIN and VAT registration. Receipts, VAT invoices, challans, statements, certificates and
 * payslips print this identity.
 */
import { eq, inArray } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";
import { branches, business, legalEntities } from "../../db/schema";

export interface SellerIdentity {
  readonly legalEntityId: string;
  readonly isDefault: boolean;
  readonly name: string;
  readonly legalName: string | null;
  readonly bin: string | null;
  readonly tin: string | null;
  readonly tradeLicenceNo: string | null;
  readonly address: string | null;
  readonly phone: string | null;
  readonly vatRegistered: boolean;
}

type EntityRow = typeof legalEntities.$inferSelect;
type BusinessRow = typeof business.$inferSelect;

export function identityOf(entity: EntityRow, profile: BusinessRow | undefined): SellerIdentity {
  if (entity.isDefault) {
    return {
      legalEntityId: entity.id,
      isDefault: true,
      name: profile?.name ?? entity.name,
      legalName: profile?.legalName ?? null,
      bin: profile?.bin ?? null,
      tin: profile?.tin ?? null,
      tradeLicenceNo: profile?.tradeLicenceNo ?? null,
      address: profile?.address ?? null,
      phone: profile?.phone ?? null,
      vatRegistered: profile?.vatRegistered ?? false,
    };
  }
  return {
    legalEntityId: entity.id,
    isDefault: false,
    name: entity.name,
    legalName: entity.legalName,
    bin: entity.bin,
    tin: entity.tin,
    tradeLicenceNo: entity.tradeLicenceNo,
    address: entity.address,
    phone: entity.phone,
    vatRegistered: entity.vatRegistered,
  };
}

/** The seller identity of each branch. */
export async function sellerIdentities(
  database: DbOrTx,
  branchIds: readonly string[],
): Promise<Map<string, SellerIdentity>> {
  if (branchIds.length === 0) return new Map();
  const [rows, [profile]] = await Promise.all([
    database
      .select({ branchId: branches.id, entity: legalEntities })
      .from(branches)
      .innerJoin(legalEntities, eq(legalEntities.id, branches.legalEntityId))
      .where(inArray(branches.id, [...new Set(branchIds)])),
    database.select().from(business).limit(1),
  ]);
  return new Map(rows.map((row) => [row.branchId, identityOf(row.entity, profile)]));
}

export async function sellerIdentity(database: DbOrTx, branchId: string): Promise<SellerIdentity> {
  const identity = (await sellerIdentities(database, [branchId])).get(branchId);
  if (!identity) throw new Error(`branch ${branchId} has no legal entity`);
  return identity;
}

/** The identity of an entity by id (for an entity-wide document such as a VAT return). */
export async function entityIdentity(
  database: DbOrTx,
  legalEntityId: string,
): Promise<SellerIdentity | null> {
  const [[entity], [profile]] = await Promise.all([
    database.select().from(legalEntities).where(eq(legalEntities.id, legalEntityId)),
    database.select().from(business).limit(1),
  ]);
  return entity ? identityOf(entity, profile) : null;
}
