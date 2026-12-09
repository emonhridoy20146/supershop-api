/**
 * OPS-02 (D-233): unexpected errors (HTTP 5xx, failed jobs, crashes) go to Sentry when
 * `SENTRY_DSN` is set; without it nothing is sent anywhere. Only the error, its stack, the
 * correlation id and a few tags leave the process: no request body, headers, cookies, user,
 * IP address or breadcrumbs (06 §9), and database messages lose their bound parameters.
 */
import {
  captureException,
  dedupeIntegration,
  type ErrorEvent,
  flush,
  initWithoutDefaultIntegrations,
  isInitialized,
  linkedErrorsIntegration,
  nodeContextIntegration,
  onUncaughtExceptionIntegration,
  onUnhandledRejectionIntegration,
  withScope,
} from "@sentry/node";
import { env } from "../config/env";
import { currentCorrelationId } from "./correlation";

const PARAMS_MARKER = "\nparams:";
const FLUSH_TIMEOUT_MS = 2000;
/** Event fields that may carry request data, the user, or what happened before the error. */
const DROPPED_FIELDS: ReadonlySet<string> = new Set(["request", "user", "breadcrumbs", "extra"]);

/** Keeps the error and the tags, drops everything that may carry personal data or secrets. */
export function scrubEvent(event: ErrorEvent): ErrorEvent {
  const kept = Object.fromEntries(
    Object.entries(event).filter(([key]) => !DROPPED_FIELDS.has(key)),
  ) as ErrorEvent;
  const values = kept.exception?.values?.map((value) => ({
    ...value,
    ...(value.value === undefined ? {} : { value: value.value.split(PARAMS_MARKER)[0] ?? "" }),
  }));
  return {
    ...kept,
    ...(values === undefined ? {} : { exception: { ...kept.exception, values } }),
  };
}

/** Starts error tracking for this process (`api` or `worker`); true when it is on. */
export function initErrorTracking(processName: "api" | "worker"): boolean {
  if (!env.SENTRY_DSN || isInitialized()) return isInitialized();
  initWithoutDefaultIntegrations({
    dsn: env.SENTRY_DSN,
    environment: env.SENTRY_ENVIRONMENT ?? env.NODE_ENV,
    release: env.APP_VERSION,
    serverName: processName,
    // Collect nothing beyond the error itself (06 §9); `scrubEvent` removes it again regardless.
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
      databaseQueryData: false,
      stackFrameVariables: false,
    },
    tracesSampleRate: 0,
    maxBreadcrumbs: 0,
    integrations: [
      dedupeIntegration(),
      linkedErrorsIntegration(),
      nodeContextIntegration(),
      onUncaughtExceptionIntegration(),
      onUnhandledRejectionIntegration(),
    ],
    beforeSend: scrubEvent,
  });
  return true;
}

/** Reports one unexpected error with the current correlation id and the given tags. */
export function reportError(error: unknown, tags: Readonly<Record<string, string>> = {}): void {
  if (!isInitialized()) return;
  withScope((scope) => {
    const correlationId = currentCorrelationId();
    if (correlationId !== undefined) scope.setTag("correlation_id", correlationId);
    scope.setTags(tags);
    captureException(error);
  });
}

/** Sends what is queued before the process exits. */
export async function flushErrorTracking(): Promise<void> {
  if (isInitialized()) await flush(FLUSH_TIMEOUT_MS);
}
