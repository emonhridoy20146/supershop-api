/**
 * OPS-02 (D-233): the correlation id of the work in progress, an HTTP request or a job run, so
 * every log line, job run and error report it causes carries the same id.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

const storage = new AsyncLocalStorage<{ readonly correlationId: string }>();

/**
 * An id a proxy or client sends in `X-Request-Id` is kept when it looks like one: 8–128 letters,
 * digits and `.:_-`, e.g. `3f2a9c1e-7b4d-4e0f-9a51-2c6d8e7f1a0b` or nginx's 32 hex characters.
 * https://regex101.com/r/6Xq0Qe/1
 */
const INBOUND_ID = /^[A-Za-z0-9._:-]{8,128}$/;

export function acceptedCorrelationId(inbound: string | undefined): string {
  return inbound !== undefined && INBOUND_ID.test(inbound) ? inbound : randomUUID();
}

export function withCorrelation<T>(correlationId: string, work: () => T): T {
  return storage.run({ correlationId }, work);
}

export function currentCorrelationId(): string | undefined {
  return storage.getStore()?.correlationId;
}
