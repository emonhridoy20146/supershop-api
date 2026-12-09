/**
 * Secrets the system must read back (webhook signing secrets, D-183): AES-256-GCM with a key
 * derived from `SESSION_SECRET` per purpose (HKDF-SHA256), stored as `iv.tag.ciphertext`
 * (base64url). Passwords, PINs and API keys are hashed instead and never come back. Sealed
 * personal data (D-232, D-244) uses the same box.
 */
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from "node:crypto";
import { env } from "../config/env";

const ALGORITHM = "aes-256-gcm";
const KEY_BYTES = 32;
const IV_BYTES = 12;
const PARTS = 3;

const keys = new Map<string, Buffer>();

function keyFor(purpose: string): Buffer {
  const known = keys.get(purpose);
  if (known) return known;
  const key = Buffer.from(hkdfSync("sha256", env.SESSION_SECRET, "supershop", purpose, KEY_BYTES));
  keys.set(purpose, key);
  return key;
}

/**
 * A blind index (CUS-12, D-244): a keyed hash of a value, so a sealed column can still be found
 * by an exact value without the database ever seeing it. Hex, 64 characters.
 */
export function blindIndex(purpose: string, value: string): string {
  return createHmac("sha256", keyFor(`index:${purpose}`))
    .update(value, "utf8")
    .digest("hex");
}

export function seal(purpose: string, plain: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, keyFor(purpose), iv);
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), body].map((part) => part.toString("base64url")).join(".");
}

export function unseal(purpose: string, sealed: string): string {
  const parts = sealed.split(".");
  if (parts.length !== PARTS) throw new Error("Malformed sealed secret");
  const [iv, tag, body] = parts.map((part) => Buffer.from(part, "base64url"));
  if (!iv || !tag || !body) throw new Error("Malformed sealed secret");
  const decipher = createDecipheriv(ALGORITHM, keyFor(purpose), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
}
