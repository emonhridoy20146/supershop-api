/**
 * APP-03 (D-260): the signed-in customer's own saved delivery addresses — the same rows staff
 * see on the customer's page (`customer_addresses`, line, area, map pin and landmark sealed),
 * in the storefront's address shape.
 */
import type {
  StoreAddress,
  StoreSavedAddressDto,
  storeSavedAddressBodySchema,
  updateStoreSavedAddressBodySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { db } from "../../db/client";
import { notFound } from "../../lib/errors";
import type { AuthedContext } from "../../lib/request-context";
import type { CustomerAddressRow } from "../customers/sealed";
import * as customersRepository from "../customers/customers.repository";
import * as customers from "../customers/customers.service";
import { customerOf } from "./checkout.service";

type Body = z.output<typeof storeSavedAddressBodySchema>;
type Patch = z.output<typeof updateStoreSavedAddressBodySchema>;

function toStoreAddress(row: CustomerAddressRow): StoreAddress {
  return {
    line: row.line,
    area: row.area ?? "",
    ...(row.upazila ? { upazila: row.upazila } : {}),
    ...(row.district ? { district: row.district } : {}),
    ...(row.division ? { division: row.division } : {}),
    ...(row.postcode ? { postcode: row.postcode } : {}),
    ...(row.landmark ? { landmark: row.landmark } : {}),
    ...(row.lat !== null && row.lng !== null
      ? { location: { lat: Number(row.lat), lng: Number(row.lng) } }
      : {}),
  } as StoreAddress;
}

function toDto(row: CustomerAddressRow): StoreSavedAddressDto {
  return { id: row.id, label: row.label, isDefault: row.isDefault, address: toStoreAddress(row) };
}

/** The customer address body of a storefront address (every part, missing ones cleared). */
function parts(address: StoreAddress) {
  return {
    line: address.line,
    area: address.area,
    upazila: address.upazila ?? null,
    district: address.district ?? null,
    division: address.division ?? null,
    postcode: address.postcode ?? null,
    landmark: address.landmark ?? null,
    lat: address.location?.lat ?? null,
    lng: address.location?.lng ?? null,
  };
}

export async function list(context: AuthedContext): Promise<StoreSavedAddressDto[]> {
  const customerId = await customerOf(context);
  return (await customersRepository.addressesOf(db, [customerId])).map(toDto);
}

async function one(customerId: string, id: string): Promise<StoreSavedAddressDto> {
  const row = await customersRepository.findAddress(db, customerId, id);
  if (!row) throw notFound("Address");
  return toDto(row);
}

/** Saves an address; a retry with the same id answers the saved one (APP-09 idempotency). */
export async function add(
  context: AuthedContext,
  body: Body,
): Promise<{ address: StoreSavedAddressDto; created: boolean }> {
  const customerId = await customerOf(context);
  const existed = await customersRepository.findAddress(db, customerId, body.id);
  if (!existed) {
    await customers.addAddress(context, customerId, {
      id: body.id,
      label: body.label,
      isDefault: body.isDefault,
      ...parts(body.address),
    });
  }
  return { address: await one(customerId, body.id), created: !existed };
}

export async function update(
  context: AuthedContext,
  id: string,
  body: Patch,
): Promise<StoreSavedAddressDto> {
  const customerId = await customerOf(context);
  await customers.updateAddress(context, customerId, id, {
    ...(body.label !== undefined ? { label: body.label } : {}),
    ...(body.isDefault !== undefined ? { isDefault: body.isDefault } : {}),
    ...(body.address ? parts(body.address) : {}),
  });
  return one(customerId, id);
}

export async function remove(context: AuthedContext, id: string): Promise<void> {
  const customerId = await customerOf(context);
  await customers.removeAddress(context, customerId, id);
}

/** Checkout with `addressId`: the saved address, as if it had been typed. */
export async function resolve(context: AuthedContext, id: string): Promise<StoreAddress> {
  return (await one(await customerOf(context), id)).address;
}

/** Checkout bodies: a saved address (`addressId`) becomes the address it names. */
export async function withSavedAddress<T extends { addressId?: string | undefined }>(
  context: AuthedContext,
  body: T,
): Promise<Omit<T, "addressId"> & { address?: StoreAddress }> {
  const { addressId, ...rest } = body;
  if (addressId === undefined) return rest;
  return { ...rest, address: await resolve(context, addressId) };
}
