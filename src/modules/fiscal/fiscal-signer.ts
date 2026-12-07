/**
 * Server-side fiscal signing (D-187): the `pki` path signs the canonical document with the
 * device's registered private key (RSA, EC or Ed25519, SHA-256), and the `simulator` signs with
 * an HMAC key derived from the server secret. The approval code is the first 80 bits of
 * SHA-256(signature) in Crockford base32, grouped by four — short enough to print and type.
 */
import {
  createHash,
  createHmac,
  createPrivateKey,
  hkdfSync,
  sign,
  type KeyObject,
} from "node:crypto";
import { env } from "../../config/env";

const SIMULATOR_KEY_BYTES = 32;
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const BITS_PER_CHAR = 5;
const CODE_CHARS = 16;
const GROUP = 4;
const BYTE_BITS = 8;
const BINARY = 2;

export const KEY_PURPOSE = "fiscal-device-key";

export class FiscalKeyError extends Error {}

/** Reads a PEM private key; throws `FiscalKeyError` when it is not a usable unencrypted key. */
export function readPrivateKey(pem: string): KeyObject {
  try {
    const key = createPrivateKey({ key: pem, format: "pem" });
    if (key.type !== "private") throw new FiscalKeyError("Not a private key");
    return key;
  } catch (error) {
    if (error instanceof FiscalKeyError) throw error;
    throw new FiscalKeyError("The key cannot be read (it must be an unencrypted PEM private key)");
  }
}

/** Ed25519/Ed448 sign the message itself; RSA and EC sign its SHA-256. */
function digestFor(key: KeyObject): "sha256" | null {
  const type = key.asymmetricKeyType;
  return type === "ed25519" || type === "ed448" ? null : "sha256";
}

export function signWithKey(pem: string, message: string): Buffer {
  const key = readPrivateKey(pem);
  return sign(digestFor(key), Buffer.from(message, "utf8"), key);
}

export function signWithSimulator(deviceId: string, message: string): Buffer {
  const key = Buffer.from(
    hkdfSync(
      "sha256",
      env.SESSION_SECRET,
      "supershop",
      `fiscal-simulator:${deviceId}`,
      SIMULATOR_KEY_BYTES,
    ),
  );
  return createHmac("sha256", key).update(message, "utf8").digest();
}

/** Crockford base32 of the leading bits of SHA-256(signature): `XXXX-XXXX-XXXX-XXXX`. */
export function approvalCodeOf(signature: Buffer): string {
  const digest = createHash("sha256").update(signature).digest();
  const bits = [...digest]
    .map((byte) => byte.toString(BINARY).padStart(BYTE_BITS, "0"))
    .join("")
    .slice(0, CODE_CHARS * BITS_PER_CHAR);
  const chars = Array.from({ length: CODE_CHARS }, (_, index) =>
    CROCKFORD.charAt(
      Number.parseInt(bits.slice(index * BITS_PER_CHAR, (index + 1) * BITS_PER_CHAR), BINARY),
    ),
  );
  return Array.from({ length: CODE_CHARS / GROUP }, (_, group) =>
    chars.slice(group * GROUP, (group + 1) * GROUP).join(""),
  ).join("-");
}
