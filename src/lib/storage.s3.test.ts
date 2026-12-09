import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { newStorageKey, S3Storage } from "./storage";

/** A stand-in S3-compatible service: path-style objects kept in memory. */
interface Received {
  readonly method: string;
  readonly path: string;
  readonly headers: IncomingMessage["headers"];
}

const objects = new Map<string, Buffer>();
const received: Received[] = [];
let server: Server;
let endpoint = "";

async function body(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

beforeAll(async () => {
  server = createServer((request, response) => {
    const path = (request.url ?? "").split("?")[0] ?? "";
    received.push({ method: request.method ?? "", path, headers: request.headers });
    void body(request).then((data) => {
      if (request.method === "PUT") {
        objects.set(path, data);
        response.writeHead(200, { etag: '"stub"' }).end();
        return;
      }
      if (request.method === "DELETE") {
        objects.delete(path);
        response.writeHead(204).end();
        return;
      }
      const stored = objects.get(path);
      if (!stored) {
        response
          .writeHead(404, { "content-type": "application/xml" })
          .end(
            '<?xml version="1.0"?><Error><Code>NoSuchKey</Code><Message>missing</Message></Error>',
          );
        return;
      }
      response.writeHead(200, { "content-length": String(stored.length) }).end(stored);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function storageWith(serverSideEncryption: "AES256" | "none"): S3Storage {
  return new S3Storage({
    endpoint,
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
    const put = received.find((entry) => entry.method === "PUT");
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

    received.length = 0;
    await storage.write(object, Buffer.from("RIFF"));
    expect(received[0]?.path).toBe(`/supershop-files/public/${object.key}`);
    expect(received[0]?.headers["x-amz-server-side-encryption"]).toBeUndefined();
    expect(received[0]?.headers["content-type"]).toBe("image/webp");
  });

  it("refuses a key that is not a storage key before calling the service", async () => {
    const storage = storageWith("AES256");
    received.length = 0;
    await expect(
      storage.write({ key: "../etc/passwd", visibility: "private" }, Buffer.from("x")),
    ).rejects.toThrow("invalid storage key");
    expect(received).toEqual([]);
  });
});
