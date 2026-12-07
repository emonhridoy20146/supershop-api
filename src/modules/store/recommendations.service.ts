/**
 * Storefront recommendations (ONL-16, D-172): "frequently bought together" from the nightly
 * product affinities, and the home page sections — buy again and picked for you for a signed-in
 * customer, the branch's best sellers and the featured products for everyone. Only products sold
 * online at the branch are shown (the product cards filter them).
 */
import { isEnabled } from "../platform/feature-flags.service";
import {
  STORE_HOME_SECTION_TITLES,
  type StoreHomeDto,
  type StoreHomeSectionDto,
  type StoreHomeSectionKey,
  type StoreProductCardDto,
} from "@supershop/shared";
import { db } from "../../db/client";
import type { AuthedContext } from "../../lib/request-context";
import { getSetting } from "../org/settings.service";
import { assertOnlineBranch, productCards } from "./catalog.service";
import { customerOf } from "./checkout.service";
import * as repository from "./recommendations.repository";
import { storeFeatured } from "./storefront.service";

const MS_PER_DAY = 86_400_000;
/** Cards per section; more ids are read so hidden products leave no gap. */
const SECTION_SIZE = 12;
const OVERSAMPLE = 3;
const READ_SIZE = SECTION_SIZE * OVERSAMPLE;

async function sinceDays(now: Date): Promise<Date> {
  const days = await getSetting("online.recommendationDays");
  return new Date(now.getTime() - days * MS_PER_DAY);
}

const top = (cards: readonly StoreProductCardDto[]) => cards.slice(0, SECTION_SIZE);

/** "Frequently bought together" for one product. */
export async function boughtTogether(
  branchId: string,
  productId: string,
): Promise<StoreProductCardDto[]> {
  await assertOnlineBranch(branchId);
  if (!(await isEnabled("store.recommendations", branchId))) return [];
  return top(await productCards(branchId, await repository.relatedTo(db, [productId], READ_SIZE)));
}

function section(key: StoreHomeSectionKey, products: StoreProductCardDto[]): StoreHomeSectionDto[] {
  return products.length > 0
    ? [{ key, title: STORE_HOME_SECTION_TITLES[key], products: top(products) }]
    : [];
}

async function popular(branchId: string, now: Date) {
  return productCards(
    branchId,
    await repository.popularAt(db, branchId, await sinceDays(now), READ_SIZE),
  );
}

/** The public home: best sellers and featured products. */
export async function home(branchId: string, now = new Date()): Promise<StoreHomeDto> {
  await assertOnlineBranch(branchId);
  return {
    branchId,
    personalised: false,
    sections: [
      ...section("popular", await popular(branchId, now)),
      ...section("featured", await storeFeatured(branchId)),
    ],
  };
}

/** The signed-in home: what they buy again, what goes with it, then the public sections. */
export async function homeFor(
  context: AuthedContext,
  branchId: string,
  now = new Date(),
): Promise<StoreHomeDto> {
  await assertOnlineBranch(branchId);
  // OPS-05: with recommendations off the signed-in home is the public one.
  if (!(await isEnabled("store.recommendations", branchId))) return home(branchId, now);
  const customerId = await customerOf(context);
  const bought = await repository.boughtBy(db, customerId, await sinceDays(now), READ_SIZE);
  const [again, forYou, best, featured] = await Promise.all([
    productCards(branchId, bought),
    repository.relatedTo(db, bought, READ_SIZE).then((ids) => productCards(branchId, ids)),
    popular(branchId, now),
    storeFeatured(branchId),
  ]);
  const shown = new Set([...again, ...forYou].map((card) => card.productId));
  return {
    branchId,
    personalised: bought.length > 0,
    sections: [
      ...section("buy_again", again),
      ...section("for_you", forYou),
      ...section(
        "popular",
        best.filter((card) => !shown.has(card.productId)),
      ),
      ...section("featured", featured),
    ],
  };
}

/** The nightly job: rebuilds the product affinities from recent sales. */
export async function rebuildAffinities(now = new Date()): Promise<{ pairs: number }> {
  const since = await sinceDays(now);
  // Derived figures, rebuilt whole in one transaction (readers see the old set until it commits).
  const pairs = await db.transaction((tx) => repository.rebuildAffinities(tx, since, now));
  return { pairs };
}
