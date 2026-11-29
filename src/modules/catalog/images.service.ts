import { BUSINESS_RULES, MAX_PRODUCT_IMAGES, type ProductImageDto } from "@supershop/shared";
import { db, type DbOrTx } from "../../db/client";
import { notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { attachToOwner, detachFromOwner, requireFreeFileFor } from "../files/files.service";
import { fieldError } from "./common";
import * as productsRepository from "./products.repository";
import { imageDto, lockProduct } from "./products.service";

/**
 * Product images (CAT-07). A photo is uploaded first (`POST /files`, purpose `catalog_image`:
 * images only, re-encoded to WebP, public) and then linked here. A product has at most
 * `MAX_PRODUCT_IMAGES` images, in a chosen order; the first is its cover.
 */

const OWNER_TYPE = "product";

async function imagesOf(productId: string, database: DbOrTx = db): Promise<ProductImageDto[]> {
  return (await productsRepository.imagesOf(database, [productId])).map(imageDto);
}

/** Links an uploaded image to the product. Linking the same file again changes nothing. */
export async function add(
  context: AuthedContext,
  productId: string,
  fileId: string,
): Promise<{ images: ProductImageDto[]; created: boolean }> {
  const created = await db.transaction(async (tx) => {
    await lockProduct(tx, productId);
    const linked = await productsRepository.findImageByFile(tx, fileId);
    if (linked?.productId === productId) return false;
    const file = await requireFreeFileFor(
      fileId,
      "catalog_image",
      "fileId",
      { type: OWNER_TYPE, id: productId },
      tx,
    );
    if (linked) throw fieldError("fileId", "This file is already used elsewhere; upload it again");
    const current = await productsRepository.imagesOf(tx, [productId]);
    if (current.length >= MAX_PRODUCT_IMAGES) {
      throw ruleError(
        BUSINESS_RULES.MAX_IMAGES,
        `A product has at most ${MAX_PRODUCT_IMAGES} images; remove one first`,
        { max: MAX_PRODUCT_IMAGES },
      );
    }
    const imageId = newId();
    const sortOrder = Math.max(-1, ...current.map((image) => image.sortOrder)) + 1;
    await productsRepository.insertImage(tx, {
      id: imageId,
      productId,
      fileId,
      sortOrder,
      createdBy: context.actor.id,
    });
    await attachToOwner(tx, fileId, OWNER_TYPE, productId);
    await audit.record(tx, context, {
      action: "product.image_added",
      entityType: "product",
      entityId: productId,
      branchId: null,
      after: { imageId, fileId, sha256: file.sha256, sortOrder },
    });
    return true;
  });
  return { images: await imagesOf(productId), created };
}

/** Unlinks an image; the others close the gap and keep their order. */
export async function remove(
  context: AuthedContext,
  productId: string,
  imageId: string,
): Promise<ProductImageDto[]> {
  await db.transaction(async (tx) => {
    await lockProduct(tx, productId);
    const current = await productsRepository.imagesOf(tx, [productId]);
    const image = current.find((row) => row.id === imageId);
    if (!image) throw notFound("Image");
    await productsRepository.deleteImage(tx, imageId);
    await detachFromOwner(tx, image.fileId, OWNER_TYPE, productId);
    const rest = current.filter((row) => row.id !== imageId);
    for (const [index, row] of rest.entries()) {
      if (row.sortOrder !== index) await productsRepository.setImageOrder(tx, row.id, index);
    }
    await audit.record(tx, context, {
      action: "product.image_removed",
      entityType: "product",
      entityId: productId,
      branchId: null,
      before: { imageId, fileId: image.fileId, sortOrder: image.sortOrder },
    });
  });
  return imagesOf(productId);
}

/** Puts the images in the given order; the list must name every image of the product once. */
export async function reorder(
  context: AuthedContext,
  productId: string,
  imageIds: readonly string[],
): Promise<ProductImageDto[]> {
  await db.transaction(async (tx) => {
    await lockProduct(tx, productId);
    const current = await productsRepository.imagesOf(tx, [productId]);
    const known = new Set(current.map((row) => row.id));
    if (imageIds.length !== current.length || imageIds.some((id) => !known.has(id))) {
      throw fieldError("imageIds", "List every image of the product exactly once");
    }
    const before = current.map((row) => row.id);
    if (before.every((id, index) => id === imageIds[index])) return;
    for (const [index, id] of imageIds.entries()) {
      await productsRepository.setImageOrder(tx, id, index);
    }
    await audit.record(tx, context, {
      action: "product.images_reordered",
      entityType: "product",
      entityId: productId,
      branchId: null,
      before: { imageIds: before },
      after: { imageIds: [...imageIds] },
    });
  });
  return imagesOf(productId);
}
