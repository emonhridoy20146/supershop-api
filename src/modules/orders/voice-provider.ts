/**
 * ONL-29 (D-210): the click-to-call voice bridge. The provider rings the staff member's phone,
 * then the customer's, showing the shop's virtual number on both. `log` keeps the requests in
 * memory (development and tests); `none` offers no masked calls.
 */
import { env } from "../../config/env";
import { logger } from "../../lib/logger";

const TIMEOUT_MS = 15_000;
// One slash at the end of the base URL, e.g. "https://voice.example/api/":
// https://regex101.com/?regex=%5C%2F%24&testString=https%3A%2F%2Fvoice.example%2Fapi%2F
const TRAILING_SLASH = /\/$/u;

export interface VoiceBridgeRequest {
  /** Our call id; the provider sends it back with every status. */
  readonly reference: string;
  readonly from: string;
  readonly to: string;
  readonly callerId: string;
  readonly maxSeconds: number;
}

export interface VoiceProvider {
  readonly name: "log" | "http";
  bridge(request: VoiceBridgeRequest): Promise<{ readonly providerRef: string }>;
}

export class VoiceUnavailableError extends Error {}

const outbox: VoiceBridgeRequest[] = [];

/** What the log provider was asked to do (development and tests). */
export function devVoiceCalls(): readonly VoiceBridgeRequest[] {
  return outbox;
}

const logProvider: VoiceProvider = {
  name: "log",
  async bridge(request) {
    outbox.push(request);
    logger.info({ reference: request.reference }, "voice bridge (log provider)");
    return { providerRef: `log-${request.reference}` };
  },
};

function httpProvider(url: string, token: string): VoiceProvider {
  return {
    name: "http",
    async bridge(request) {
      const response = await fetch(`${url.replace(TRAILING_SLASH, "")}/calls`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify(request),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      }).catch((error: unknown) => {
        throw new VoiceUnavailableError(error instanceof Error ? error.message : "no answer");
      });
      if (!response.ok) throw new VoiceUnavailableError(`the provider answered ${response.status}`);
      const body = (await response.json().catch(() => ({}))) as { id?: unknown };
      return { providerRef: typeof body.id === "string" ? body.id : request.reference };
    },
  };
}

let override: VoiceProvider | null | undefined;

export function setVoiceProviderForTests(provider: VoiceProvider | null | undefined): void {
  override = provider;
}

export const logVoiceProvider = logProvider;

/** The configured provider, or null when masked calls are not offered. */
export function voiceProvider(): VoiceProvider | null {
  if (override !== undefined) return override;
  if (env.VOICE_PROVIDER === "log") return logProvider;
  if (env.VOICE_PROVIDER === "http" && env.VOICE_API_URL && env.VOICE_API_TOKEN) {
    return httpProvider(env.VOICE_API_URL, env.VOICE_API_TOKEN);
  }
  return null;
}
