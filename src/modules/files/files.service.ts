import { createHash } from "node:crypto";
import {
  BUSINESS_RULES,
  canAny,
  FILE_PURPOSE_LIMITS,
  type FileDto,
  type FilePurpose,
  type FileRefDto,
} from "@supershop/shared";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { AppError, forbidden, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { logger } from "../../lib/logger";
import type { Actor, AuthedContext } from "../../lib/request-context";
import {
  newStorageKey,
  storage,
  STORAGE_KEY_PATTERN,
  type StorageExtension,
} from "../../lib/storage";
import * as audit from "../audit/audit.service";
import * as filesRepository from "./files.repository";
import type { FileRow } from "./files.repository";
import { detectType, processFile } from "./inspect";
import { FILE_PURPOSE_RULES, PRIVATE_OWNER_READ_PERMISSIONS } from "./purposes";

/** Public files are served without authentication under /api/v1/media (D-037). */
export function fileUrl(file: Pick<FileRow, "id" | "storageKey" | "visibility">): string {
  return file.visibility === "public"
    ? `/api/v1/media/${file.storageKey}`
    : `/api/v1/files/${file.id}/content`;
}

function toDto(file: FileRow): FileDto {
  return {
    id: file.id,
    url: fileUrl(file),
    purpose: file.purpose,
    mime: file.mime,
    size: file.size,
    width: file.width,
    height: file.height,
    originalName: file.originalName,
    createdAt: file.createdAt.toISOString(),
  };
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

/** Links an uploaded file to the entity that uses it (inside that entity's transaction). */
/** The files attached to an entity, with their names and links. */
export async function filesOwnedBy(
  ownerType: string,
  ownerId: string,
  database: DbOrTx = db,
): Promise<{ id: string; name: string; url: string }[]> {
  const rows = await filesRepository.ownedBy(database, ownerType, ownerId);
  return rows.map((file) => ({
    id: file.id,
    name: file.originalName ?? "File",
    url: fileUrl(file),
  }));
}

export function attachToOwner(
  tx: Tx,
  fileId: string,
  ownerType: string,
  ownerId: string,
): Promise<void> {
  return filesRepository.setOwner(tx, fileId, ownerType, ownerId);
}

/** Unlinks a file from the entity that used it (inside that entity's transaction). */
export function detachFromOwner(
  tx: Tx,
  fileId: string,
  ownerType: string,
  ownerId: string,
): Promise<void> {
  return filesRepository.clearOwner(tx, fileId, ownerType, ownerId);
}

/**
 * An uploaded file of the given purpose that is free to be linked to `owner`: not yet attached,
 * or already attached to this same owner. A file used elsewhere is refused.
 */
export async function requireFreeFileFor(
  id: string,
  purpose: FileRow["purpose"],
  field: string,
  owner: { readonly type: string; readonly id: string },
  database: DbOrTx = db,
): Promise<FileRow> {
  const file = await requireFileFor(id, purpose, field, database);
  if (file.ownerType !== null && (file.ownerType !== owner.type || file.ownerId !== owner.id)) {
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
      { path: field, message: "This file is already used elsewhere; upload it again" },
    ]);
  }
  return file;
}

/** Keeps only a safe display name: no path, no control characters, at most 200 characters. */
function safeName(name: string | undefined): string | null {
  if (!name) return null;
  const base = name.split(/[\\/]/).pop() ?? "";
  const cleaned = [...base]
    .filter((character) => {
      const code = character.charCodeAt(0);
      return code >= 0x20 && code !== 0x7f && character !== '"';
    })
    .join("")
    .trim()
    .slice(0, 200);
  return cleaned.length > 0 ? cleaned : null;
}

function describe(purpose: FilePurpose): string {
  return FILE_PURPOSE_LIMITS[purpose].accept
    .map(
      (mime) =>
        ({
          "application/pdf": "PDF",
          "image/jpeg": "JPEG",
          "image/png": "PNG",
          "image/webp": "WebP",
        })[mime] ?? mime,
    )
    .join(", ");
}

/**
 * Stores an upload (docs/06-security.md §7): permission for the purpose, size limit, type from
 * the content's signature, images re-encoded, random key, SHA-256 of what is stored.
 */
export async function upload(
  context: AuthedContext,
  purpose: FilePurpose,
  file: { buffer: Buffer; originalname?: string },
): Promise<FileDto> {
  const rule = FILE_PURPOSE_RULES[purpose];
  if (!context.actor.isOwner && !canAny(context.actor.permissions, ...rule.uploadAnyOf)) {
    throw forbidden("You do not have permission to upload this kind of file");
  }
  if (file.buffer.length > rule.maxBytes) {
    throw ruleError(
      BUSINESS_RULES.FILE_REJECTED,
      `The file is larger than ${rule.maxBytes / (1024 * 1024)} MB`,
    );
  }
  const type = detectType(file.buffer);
  if (!type || !rule.accepts.includes(type)) {
    throw ruleError(BUSINESS_RULES.FILE_REJECTED, `Upload a ${describe(purpose)} file`);
  }
  let processed;
  try {
    processed = await processFile(file.buffer, type, rule.image);
  } catch {
    throw ruleError(BUSINESS_RULES.FILE_REJECTED, "The file is damaged or is not a readable image");
  }

  const key = newStorageKey(processed.extension);
  const object = { key, visibility: rule.visibility } as const;
  await storage.write(object, processed.bytes);
  try {
    const row = await db.transaction(async (tx) => {
      const inserted = await filesRepository.insertFile(tx, {
        id: newId(),
        storageKey: key,
        purpose,
        visibility: rule.visibility,
        mime: processed.mime,
        size: processed.bytes.length,
        sha256: createHash("sha256").update(processed.bytes).digest("hex"),
        width: processed.width,
        height: processed.height,
        originalName: safeName(file.originalname),
        uploadedBy: context.actor.id,
      });
      await audit.record(tx, context, {
        action: "file.uploaded",
        entityType: "file",
        entityId: inserted.id,
        after: { purpose, mime: inserted.mime, size: inserted.size, sha256: inserted.sha256 },
      });
      return inserted;
    });
    return toDto(row);
  } catch (error) {
    await storage.remove(object).catch((cleanupError: unknown) => {
      logger.error({ err: cleanupError, key }, "could not remove an orphaned upload");
    });
    throw error;
  }
}

/** The stored extension of a file kept as received (ONL-26). */
const RECEIVED_EXTENSIONS: Readonly<Record<string, StorageExtension>> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "application/pdf": "pdf",
  "audio/ogg": "ogg",
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
  "audio/aac": "aac",
  "video/mp4": "mp4",
  "video/3gpp": "3gp",
};

/**
 * ONL-26 (D-208): keeps a file the system received (a customer's WhatsApp media), as received,
 * attached to its owner. Only the purpose's types and size; null when the file is refused.
 * Recorded as kept by the user who caused it to be fetched.
 */
export async function storeReceived(
  context: AuthedContext,
  input: {
    readonly purpose: FilePurpose;
    readonly mime: string;
    readonly bytes: Buffer;
    readonly originalName: string | null;
    readonly owner: { readonly type: string; readonly id: string };
  },
): Promise<FileRow | null> {
  const limits = FILE_PURPOSE_LIMITS[input.purpose];
  const mime = input.mime.split(";")[0]?.trim().toLowerCase() ?? "";
  const extension = RECEIVED_EXTENSIONS[mime];
  if (!extension || !limits.accept.includes(mime) || input.bytes.length > limits.maxBytes) {
    return null;
  }
  const key = newStorageKey(extension);
  const object = { key, visibility: limits.visibility } as const;
  await storage.write(object, input.bytes);
  try {
    return await db.transaction(async (tx) => {
      const row = await filesRepository.insertFile(tx, {
        id: newId(),
        storageKey: key,
        purpose: input.purpose,
        visibility: limits.visibility,
        mime,
        size: input.bytes.length,
        sha256: createHash("sha256").update(input.bytes).digest("hex"),
        width: null,
        height: null,
        originalName: safeName(input.originalName ?? undefined),
        ownerType: input.owner.type,
        ownerId: input.owner.id,
        uploadedBy: context.actor.id,
      });
      await audit.record(tx, context, {
        action: "file.uploaded",
        entityType: "file",
        entityId: row.id,
        after: { purpose: input.purpose, mime, size: row.size, sha256: row.sha256 },
      });
      return row;
    });
  } catch (error) {
    await storage.remove(object).catch((cleanupError: unknown) => {
      logger.error({ err: cleanupError, key }, "could not remove an orphaned file");
    });
    throw error;
  }
}

/** The bytes of a stored file, for a caller that has checked access to its owner. */
export async function readStored(file: FileRow): Promise<Buffer> {
  const bytes = await storage.read({ key: file.storageKey, visibility: file.visibility });
  if (!bytes) throw notFound("File");
  return bytes;
}

function canRead(actor: Actor, file: FileRow): boolean {
  if (file.visibility === "public" || actor.isOwner || file.uploadedBy === actor.id) return true;
  const permission = file.ownerType ? PRIVATE_OWNER_READ_PERMISSIONS[file.ownerType] : undefined;
  return permission !== undefined && actor.permissions.has(permission);
}

async function loadReadable(context: AuthedContext, id: string): Promise<FileRow> {
  const file = await filesRepository.findFile(db, id);
  // Someone who may not read a private file is not told that it exists.
  if (!file || !canRead(context.actor, file)) throw notFound("File");
  return file;
}

export async function getMeta(context: AuthedContext, id: string): Promise<FileDto> {
  return toDto(await loadReadable(context, id));
}

export async function readContent(
  context: AuthedContext,
  id: string,
): Promise<{ file: FileRow; bytes: Buffer }> {
  const file = await loadReadable(context, id);
  const bytes = await storage.read({ key: file.storageKey, visibility: file.visibility });
  if (!bytes) throw notFound("File");
  return { file, bytes };
}

/** Public media by storage key; private files are never served here. */
export async function readPublic(key: string): Promise<{ file: FileRow; bytes: Buffer } | null> {
  if (!STORAGE_KEY_PATTERN.test(key)) return null;
  const file = await filesRepository.findPublicByKey(db, key);
  if (!file) return null;
  const bytes = await storage.read({ key, visibility: "public" });
  return bytes ? { file, bytes } : null;
}

/**
 * The bytes of a private file attached to an owner the caller has already checked access to
 * (supplier documents read in the portal). Anything else is not found.
 */
export async function readAttached(
  fileId: string,
  owner: { readonly type: string; readonly id: string },
): Promise<{ file: FileRow; bytes: Buffer }> {
  const file = await filesRepository.findFile(db, fileId);
  if (!file || file.ownerType !== owner.type || file.ownerId !== owner.id) throw notFound("File");
  const bytes = await storage.read({ key: file.storageKey, visibility: file.visibility });
  if (!bytes) throw notFound("File");
  return { file, bytes };
}
