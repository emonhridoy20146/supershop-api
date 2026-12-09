import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/** One request the stub received. */
export interface S3StubRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: IncomingMessage["headers"];
}

export interface S3Stub {
  readonly endpoint: string;
  readonly objects: Map<string, Buffer>;
  readonly received: S3StubRequest[];
  close(): Promise<void>;
}

const NOT_FOUND_BODY =
  '<?xml version="1.0"?><Error><Code>NoSuchKey</Code><Message>missing</Message></Error>';

async function bodyOf(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

/**
 * A stand-in S3-compatible service for tests (D-245): path-style objects kept in memory, any
 * credentials accepted. `host` 0.0.0.0 lets a container on the host network reach it.
 */
export async function startS3Stub(host = "127.0.0.1"): Promise<S3Stub> {
  const objects = new Map<string, Buffer>();
  const received: S3StubRequest[] = [];
  const server: Server = createServer((request, response) => {
    const path = (request.url ?? "").split("?")[0] ?? "";
    received.push({ method: request.method ?? "", path, headers: request.headers });
    void bodyOf(request).then((data) => {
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
        response.writeHead(404, { "content-type": "application/xml" }).end(NOT_FOUND_BODY);
        return;
      }
      response.writeHead(200, { "content-length": String(stored.length) }).end(stored);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  const { port } = server.address() as AddressInfo;
  return {
    endpoint: `http://127.0.0.1:${String(port)}`,
    objects,
    received,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
