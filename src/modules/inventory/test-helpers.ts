/** Catalog rows for inventory tests, inserted directly so the tests need no other module. */
import type { DbOrTx } from "../../db/client";
import { categories, products, units, variants } from "../../db/schema";
import { newId } from "../../lib/ids";

let sequence = 0;

export async function insertTestVariant(
  database: DbOrTx,
  options: {
    trackExpiry?: boolean;
    saleType?: "piece" | "weight" | "volume";
    name?: string;
    pricePaisa?: number;
  } = {},
): Promise<{ variantId: string; productId: string; categoryId: string; sku: string }> {
  sequence += 1;
  const suffix = newId().slice(-8).toUpperCase();
  const letters = [...suffix.toLowerCase()]
    .map((c) => "abcdefghijklmnop"[parseInt(c, 16)])
    .join("");
  const unitId = newId();
  await database
    .insert(units)
    .values({ id: unitId, code: letters, name: "Test unit", allowsFraction: true });
  const categoryId = newId();
  await database.insert(categories).values({
    id: categoryId,
    name: `Category ${suffix}`,
    slug: `category-${suffix.toLowerCase()}`,
    depth: 1,
  });
  const productId = newId();
  await database.insert(products).values({
    id: productId,
    name: options.name ?? `Product ${suffix}`,
    slug: `product-${suffix.toLowerCase()}`,
    categoryId,
    baseUnitId: unitId,
    saleType: options.saleType ?? "piece",
    vatRateBp: 0,
    trackExpiry: options.trackExpiry ?? false,
  });
  const variantId = newId();
  const sku = `T${sequence}-${suffix}`;
  await database.insert(variants).values({
    id: variantId,
    productId,
    sku,
    name: "Standard",
    pricePaisa: options.pricePaisa ?? 9000,
    isDefault: true,
  });
  return { variantId, productId, categoryId, sku };
}
