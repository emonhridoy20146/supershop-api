import {
  DeleteObjectCommand,
  GetObjectCommand,
  NoSuchKey,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
} from "@aws-sdk/client-s3";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { env } from "../config/env";

/**
 * File storage outside the database (docs/02-architecture.md §7.7). Keys are random and flat
 * (`<32 hex>.<ext>`); original file names are never used as paths (docs/06-security.md §7).
 * The local driver serves development and tests; production uses an S3-compatible bucket
 * (D-037, D-245), kept private: the API serves every file itself.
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

const CONTENT_TYPES: Readonly<Record<StorageExtension, string>> = {
  webp: "image/webp",
  pdf: "application/pdf",
  jpg: "image/jpeg",
  png: "image/png",
  ogg: "audio/ogg",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  aac: "audio/aac",
  mp4: "video/mp4",
  "3gp": "video/3gpp",
};
const NOT_FOUND = 404;

export interface S3Settings {
  readonly endpoint: string | undefined;
  readonly region: string;
  readonly bucket: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly forcePathStyle: boolean;
  readonly serverSideEncryption: "AES256" | "none";
}

/** D-245: an S3-compatible bucket; objects are `<visibility>/<key>`. */
export class S3Storage implements FileStorage {
  private readonly client: S3Client;

  constructor(private readonly settings: S3Settings) {
    this.client = new S3Client({
      ...(settings.endpoint ? { endpoint: settings.endpoint } : {}),
      region: settings.region,
      forcePathStyle: settings.forcePathStyle,
      // S3-compatible services do not all accept the newer default checksum headers.
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
      credentials: {
        accessKeyId: settings.accessKeyId,
        secretAccessKey: settings.secretAccessKey,
      },
    });
  }

  private objectKey(object: StoredObject): string {
    if (!STORAGE_KEY_PATTERN.test(object.key))
      throw new Error(`invalid storage key: ${object.key}`);
    return `${object.visibility}/${object.key}`;
  }

  async write(object: StoredObject, data: Buffer): Promise<void> {
    const key = this.objectKey(object);
    const extension = key.slice(key.lastIndexOf(".") + 1) as StorageExtension;
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.settings.bucket,
        Key: key,
        Body: data,
        ContentType: CONTENT_TYPES[extension],
        ...(this.settings.serverSideEncryption === "none"
          ? {}
          : { ServerSideEncryption: this.settings.serverSideEncryption }),
      }),
    );
  }

  async read(object: StoredObject): Promise<Buffer | null> {
    try {
      const answer = await this.client.send(
        new GetObjectCommand({ Bucket: this.settings.bucket, Key: this.objectKey(object) }),
      );
      if (!answer.Body) return null;
      return Buffer.from(await answer.Body.transformToByteArray());
    } catch (error) {
      if (error instanceof NoSuchKey) return null;
      if (error instanceof S3ServiceException && error.$metadata.httpStatusCode === NOT_FOUND) {
        return null;
      }
      throw error;
    }
  }

  async remove(object: StoredObject): Promise<void> {
    await this.client.send(
      new DeleteObjectCommand({ Bucket: this.settings.bucket, Key: this.objectKey(object) }),
    );
  }
}

function configuredStorage(): FileStorage {
  if (env.STORAGE_DRIVER === "local") return new LocalStorage(path.resolve(env.STORAGE_DIR));
  const { S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY } = env;
  // The environment check requires all three for `s3`; this keeps the types honest.
  if (!S3_BUCKET || !S3_ACCESS_KEY_ID || !S3_SECRET_ACCESS_KEY) {
    throw new Error("S3_BUCKET, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY are required for s3");
  }
  return new S3Storage({
    endpoint: env.S3_ENDPOINT,
    region: env.S3_REGION,
    bucket: S3_BUCKET,
    accessKeyId: S3_ACCESS_KEY_ID,
    secretAccessKey: S3_SECRET_ACCESS_KEY,
    forcePathStyle: env.S3_FORCE_PATH_STYLE,
    serverSideEncryption: env.S3_SERVER_SIDE_ENCRYPTION,
  });
}

export const storage: FileStorage = configuredStorage();
