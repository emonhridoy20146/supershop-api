import { pino } from "pino";
import { env } from "../config/env";
import { currentCorrelationId } from "./correlation";

interface LoggedError {
  type: string;
  message: string;
  stack: string;
  code?: string;
  cause?: LoggedError;
}

/**
 * Error serializer for logs. Drizzle's query errors carry the bound SQL parameters (in `params`
 * and in the message after "params:"): password hashes, token hashes, phone numbers. Only the
 * name, the message up to the parameters, the stack frames, the code and the cause are logged,
 * so they never reach the logs (docs/06-security.md §9).
 */
export function serializeError(error: unknown, depth = 0): unknown {
  if (!(error instanceof Error)) return error;
  const logged: LoggedError = {
    type: error.name,
    message: error.message.split("\nparams:")[0] ?? "",
    stack: (error.stack ?? "")
      .split("\n")
      .filter((line) => line.trimStart().startsWith("at "))
      .join("\n"),
  };
  if ("code" in error && typeof error.code === "string") logged.code = error.code;
  if (error.cause instanceof Error && depth < 5) {
    logged.cause = serializeError(error.cause, depth + 1) as LoggedError;
  }
  return logged;
}

export const logger = pino({
  level: env.LOG_LEVEL,
  serializers: { err: (error: unknown) => serializeError(error) },
  // OPS-02 (D-233): every line inside a request or a job names its correlation id.
  mixin: () => {
    const correlationId = currentCorrelationId();
    return correlationId === undefined ? {} : { correlationId };
  },
  // Never log credentials or session material.
  redact: [
    "req.headers.authorization",
    "req.headers.cookie",
    'res.headers["set-cookie"]',
    "*.password",
    "*.currentPassword",
    "*.newPassword",
    "*.pin",
    "*.otp",
    "*.token",
  ],
});
