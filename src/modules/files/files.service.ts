import type { FileRefDto } from "@supershop/shared";
import { db, type DbOrTx } from "../../db/client";
import { AppError } from "../../lib/errors";
import * as filesRepository from "./files.repository";
import type { FileRow } from "./files.repository";

/** Public files are served without authentication under /api/v1/media (D-036). */
export function fileUrl(file: Pick<FileRow, "id" | "storageKey" | "visibility">): string {
  return file.visibility === "public"
    ? `/api/v1/media/${file.storageKey}`
    : `/api/v1/files/${file.id}/content`;
}

export async function fileRef(
  id: string | null,
  database: DbOrTx = db,
): Promise<FileRefDto | null> {
  if (!id) return null;
  const file = await filesRepository.findFile(database, id);
  return file ? { id: file.id, url: fileUrl(file) } : null;
}

/** A previously uploaded file of the given purpose, for linking it to an entity. */
export async function requireFileFor(
  id: string,
  purpose: FileRow["purpose"],
  field: string,
  database: DbOrTx = db,
): Promise<FileRow> {
  const file = await filesRepository.findFile(database, id);
  if (!file || file.purpose !== purpose) {
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
      { path: field, message: "Upload the file first" },
    ]);
  }
  return file;
}
