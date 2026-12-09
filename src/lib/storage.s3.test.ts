import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startS3Stub, type S3Stub } from "../test/s3-stub";
import { newStorageKey, S3Storage } from "./storage";

let stub: S3Stub;

beforeAll(async () => {
  stub = await startS3Stub();
});

afterAll(async () => {
  await stub.close();
});

function storageWith(serverSideEncryption: "AES256" | "none"): S3Storage {
  return new S3Storage({
    endpoint: stub.endpoint,
    region: "us-east-1",
    bucket: "supershop-files",
    accessKeyId: "test-key",
    secretAccessKey: "test-secret",
    forcePathStyle: true,
    serverSideEncryption,
  });
}

describe("S3 file storage (D-245)", () => {
  it("writes, reads and removes objects under <visibility>/<key> in the bucket", async () => {
    const storage = storageWith("AES256");
    const object = { key: newStorageKey("pdf"), visibility: "private" as const };
    const data = Buffer.from("%PDF-1.7 invoice");

    await storage.write(object, data);
    const put = stub.received.find((entry) => entry.method === "PUT");
    expect(put?.path).toBe(`/supershop-files/private/${object.key}`);
    expect(put?.headers["content-type"]).toBe("application/pdf");
    expect(put?.headers["x-amz-server-side-encryption"]).toBe("AES256");
    expect(put?.headers.authorization).toContain("AWS4-HMAC-SHA256");

    expect((await storage.read(object))?.equals(data)).toBe(true);
    await storage.remove(object);
    expect(await storage.read(object)).toBeNull();
  });

  it("reads a missing object as null and leaves encryption to the service when set to none", async () => {
    const storage = storageWith("none");
    const object = { key: newStorageKey("webp"), visibility: "public" as const };
    expect(await storage.read(object)).toBeNull();

    stub.received.length = 0;
    await storage.write(object, Buffer.from("RIFF"));
    expect(stub.received[0]?.path).toBe(`/supershop-files/public/${object.key}`);
    expect(stub.received[0]?.headers["x-amz-server-side-encryption"]).toBeUndefined();
    expect(stub.received[0]?.headers["content-type"]).toBe("image/webp");
  });

  it("refuses a key that is not a storage key before calling the service", async () => {
    const storage = storageWith("AES256");
    stub.received.length = 0;
    await expect(
      storage.write({ key: "../etc/passwd", visibility: "private" }, Buffer.from("x")),
    ).rejects.toThrow("invalid storage key");
    expect(stub.received).toEqual([]);
  });
});
