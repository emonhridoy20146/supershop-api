import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { env } from "../config/env";

/**
 * File storage outside the database (docs/02-architecture.md §7.7). Keys are random and flat
 * (`<32 hex>.<ext>`); original file names are never used as paths (docs/06-security.md §7).
 * The local driver serves development and tests; the production S3-compatible driver is added
 * with the hosting choice in task 8.6 (D-037).
 */
export type Visibility = "public" | "private";

export interface StoredObject {
  readonly key: string;
  readonly visibility: Visibility;
}

export interface FileStorage {
  write(object: StoredObject, data: Buffer): Promise<void>;
  /** The bytes, or null when no such object exists. */
  read(object: StoredObject): Promise<Buffer | null>;
  remove(object: StoredObject): Promise<void>;
}

/** What stored files may end in: uploads are re-encoded to webp or kept as pdf; ONL-26 media is kept as received. */
export const STORAGE_EXTENSIONS = [
  "webp",
  "pdf",
  "jpg",
  "png",
  "ogg",
  "mp3",
  "m4a",
  "aac",
  "mp4",
  "3gp",
] as const;
export type StorageExtension = (typeof STORAGE_EXTENSIONS)[number];

// 32 hex characters and a known extension, e.g. "0123456789abcdef0123456789abcdef.webp"; rejects
// any path such as "../x.webp": https://regex101.com/?regex=%5E%5B0-9a-f%5D%7B32%7D%5C.(webp%7Cpdf%7Cjpg%7Cpng%7Cogg%7Cmp3%7Cm4a%7Caac%7Cmp4%7C3gp)%24
export const STORAGE_KEY_PATTERN = new RegExp(`^[0-9a-f]{32}\\.(${STORAGE_EXTENSIONS.join("|")})$`);

export function newStorageKey(extension: StorageExtension): string {
  return `${randomBytes(16).toString("hex")}.${extension}`;
}

class LocalStorage implements FileStorage {
  constructor(private readonly root: string) {}

  private pathOf(object: StoredObject): string {
    if (!STORAGE_KEY_PATTERN.test(object.key))
      throw new Error(`invalid storage key: ${object.key}`);
    const { key } = object;
    // Two levels of fan-out keep directories small with hundreds of thousands of files.
    return path.join(this.root, object.visibility, key.slice(0, 2), key.slice(2, 4), key);
  }

  async write(object: StoredObject, data: Buffer): Promise<void> {
    const target = this.pathOf(object);
    await mkdir(path.dirname(target), { recursive: true });
    const temporary = `${target}.${randomBytes(6).toString("hex")}.tmp`;
    await writeFile(temporary, data, { flag: "wx" });
    await rename(temporary, target);
  }

  async read(object: StoredObject): Promise<Buffer | null> {
    try {
      return await readFile(this.pathOf(object));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  async remove(object: StoredObject): Promise<void> {
    await rm(this.pathOf(object), { force: true });
  }
}

export const storage: FileStorage = new LocalStorage(path.resolve(env.STORAGE_DIR));
