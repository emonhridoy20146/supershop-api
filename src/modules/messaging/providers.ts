/**
 * INT-04 (D-166): e-mail, push and WhatsApp behind one small interface each, like the SMS gateway
 * (`../sms/provider.ts`). `log` providers keep what they would have sent (development and tests;
 * production refuses them, `config/env.ts`); `none` means the channel is not set up. Keys and
 * tokens never appear in logs or errors.
 */
import { createSign } from "node:crypto";
import nodemailer from "nodemailer";
import type { MessageChannel } from "@supershop/shared";
import { env } from "../../config/env";
import { logger } from "../../lib/logger";

/** A file sent with an e-mail (a scheduled analytics spreadsheet, BIZ-02). */
export interface MessageAttachment {
  readonly filename: string;
  readonly contentType: string;
  readonly content: Buffer;
}

export interface ChannelSendRequest {
  readonly messageId: string;
  /** E-mail address, push token, or a phone in national form (WhatsApp). */
  readonly to: string;
  readonly subject: string | null;
  readonly text: string;
  readonly template: string;
  /** WhatsApp: the approved template and its body parameters; null sends plain text. */
  readonly whatsapp: {
    readonly name: string;
    readonly language: string;
    readonly params: readonly string[];
  } | null;
  /** E-mail only; other channels ignore it. */
  readonly attachments?: readonly MessageAttachment[];
  /**
   * Push only (10.7): extra data for the app (e.g. `orderId` for the order's screen) and the
   * Android notification channel it shows in.
   */
  readonly push?: {
    readonly data: Readonly<Record<string, string>>;
    readonly androidChannel: string | null;
  };
}

export type ChannelSendResult =
  | { readonly ok: true; readonly providerRef: string | null }
  | {
      readonly ok: false;
      readonly error: string;
      /** Push: the token no longer exists; the device is signed out. */
      readonly gone?: boolean;
    };

export interface ChannelProvider {
  readonly name: string;
  send(request: ChannelSendRequest): Promise<ChannelSendResult>;
}

const TIMEOUT_MS = 10_000;
const OUTBOX_LIMIT = 200;
const outbox: { channel: MessageChannel; request: ChannelSendRequest }[] = [];

/** Development and tests: what the log providers would have sent. */
export function devChannelOutbox(): readonly {
  channel: MessageChannel;
  request: ChannelSendRequest;
}[] {
  return outbox;
}

function logProvider(channel: Exclude<MessageChannel, "sms">): ChannelProvider {
  return {
    name: "log",
    send(request) {
      if (env.NODE_ENV !== "production") {
        outbox.push({ channel, request });
        if (outbox.length > OUTBOX_LIMIT) outbox.shift();
      }
      logger.debug({ channel, template: request.template }, "message recorded (log provider)");
      return Promise.resolve({ ok: true, providerRef: `log-${request.messageId}` });
    },
  };
}

function failure(error: unknown, what: string): ChannelSendResult {
  const reason = error instanceof Error ? error.name : "error";
  return { ok: false, error: `${what} unreachable (${reason})` };
}

// E-mail -----------------------------------------------------------------------------------------

export function smtpProvider(config: {
  readonly url: string;
  readonly from: string;
}): ChannelProvider {
  const transport = nodemailer.createTransport(config.url);
  return {
    name: "smtp",
    async send(request) {
      try {
        const info = await transport.sendMail({
          from: config.from,
          to: request.to,
          subject: request.subject ?? "",
          text: request.text,
          headers: { "X-Message-Id": request.messageId },
          ...(request.attachments
            ? {
                attachments: request.attachments.map((file) => ({
                  filename: file.filename,
                  contentType: file.contentType,
                  content: file.content,
                })),
              }
            : {}),
        });
        return { ok: true, providerRef: info.messageId };
      } catch (error) {
        const code =
          typeof error === "object" && error !== null && "responseCode" in error
            ? String(error.responseCode)
            : null;
        return code
          ? { ok: false, error: `mail server refused (${code})` }
          : failure(error, "mail server");
      }
    },
  };
}

// Push (Firebase Cloud Messaging HTTP v1) --------------------------------------------------------

const FCM_SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const TOKEN_LIFETIME_S = 3600;
const TOKEN_MARGIN_MS = 60_000;

function base64url(value: string | Buffer): string {
  return Buffer.from(value).toString("base64url");
}

/** A signed service-account assertion (RFC 7523) for Google's token endpoint. */
export function serviceAccountAssertion(
  clientEmail: string,
  privateKey: string,
  nowSeconds: number,
): string {
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = base64url(
    JSON.stringify({
      iss: clientEmail,
      scope: FCM_SCOPE,
      aud: GOOGLE_TOKEN_URL,
      iat: nowSeconds,
      exp: nowSeconds + TOKEN_LIFETIME_S,
    }),
  );
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${claims}`);
  return `${header}.${claims}.${signer.sign(privateKey).toString("base64url")}`;
}

export function fcmProvider(config: {
  readonly projectId: string;
  readonly clientEmail: string;
  readonly privateKey: string;
}): ChannelProvider {
  let cached: { token: string; expiresAt: number } | null = null;
  async function accessToken(): Promise<string> {
    if (cached && cached.expiresAt > Date.now() + TOKEN_MARGIN_MS) return cached.token;
    const assertion = serviceAccountAssertion(
      config.clientEmail,
      config.privateKey,
      Math.floor(Date.now() / 1000),
    );
    const response = await fetch(GOOGLE_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion,
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const body = (await response.json().catch(() => ({}))) as {
      access_token?: string;
      expires_in?: number;
    };
    if (!response.ok || !body.access_token) {
      throw new Error(`token refused (${String(response.status)})`);
    }
    cached = {
      token: body.access_token,
      expiresAt: Date.now() + (body.expires_in ?? TOKEN_LIFETIME_S) * 1000,
    };
    return cached.token;
  }
  return {
    name: "fcm",
    async send(request) {
      try {
        const token = await accessToken();
        const response = await fetch(
          `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(config.projectId)}/messages:send`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
            body: JSON.stringify({
              message: {
                token: request.to,
                notification: { title: request.subject ?? "", body: request.text },
                data: {
                  ...request.push?.data,
                  template: request.template,
                  messageId: request.messageId,
                },
                ...(request.push?.androidChannel
                  ? { android: { notification: { channel_id: request.push.androidChannel } } }
                  : {}),
              },
            }),
            signal: AbortSignal.timeout(TIMEOUT_MS),
          },
        );
        const body = (await response.json().catch(() => ({}))) as {
          name?: string;
          error?: { status?: string; details?: { errorCode?: string }[] };
        };
        if (response.ok) return { ok: true, providerRef: body.name ?? null };
        const code =
          body.error?.details?.[0]?.errorCode ?? body.error?.status ?? String(response.status);
        return {
          ok: false,
          error: `push refused (${code})`,
          gone: response.status === 404 || code === "UNREGISTERED",
        };
      } catch (error) {
        return failure(error, "push service");
      }
    },
  };
}

// WhatsApp (Meta Cloud API) ----------------------------------------------------------------------

export function whatsappCloudProvider(config: {
  readonly url: string;
  readonly phoneNumberId: string;
  readonly token: string;
}): ChannelProvider {
  return {
    name: "whatsapp_cloud",
    async send(request) {
      const message = request.whatsapp
        ? {
            type: "template",
            template: {
              name: request.whatsapp.name,
              language: { code: request.whatsapp.language },
              components: [
                {
                  type: "body",
                  parameters: request.whatsapp.params.map((text) => ({ type: "text", text })),
                },
              ],
            },
          }
        : { type: "text", text: { body: request.text } };
      try {
        const response = await fetch(
          `${config.url}/${encodeURIComponent(config.phoneNumberId)}/messages`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${config.token}`,
            },
            body: JSON.stringify({
              messaging_product: "whatsapp",
              to: `88${request.to}`,
              ...message,
            }),
            signal: AbortSignal.timeout(TIMEOUT_MS),
          },
        );
        const body = (await response.json().catch(() => ({}))) as {
          messages?: { id?: string }[];
          error?: { code?: number; message?: string };
        };
        const ref = body.messages?.[0]?.id;
        if (response.ok && ref) return { ok: true, providerRef: ref };
        return {
          ok: false,
          error:
            `WhatsApp refused (${String(body.error?.code ?? response.status)}): ${body.error?.message ?? "unknown"}`.slice(
              0,
              300,
            ),
        };
      } catch (error) {
        return failure(error, "WhatsApp");
      }
    },
  };
}

// Choice -----------------------------------------------------------------------------------------

type OtherChannel = Exclude<MessageChannel, "sms">;
const overrides = new Map<OtherChannel, ChannelProvider | null>();
const configured = new Map<OtherChannel, ChannelProvider | null>();

/** Tests: replace a channel's provider (`undefined` restores the configured one). */
export function setChannelProviderForTests(
  channel: OtherChannel,
  provider: ChannelProvider | null | undefined,
): void {
  if (provider === undefined) overrides.delete(channel);
  else overrides.set(channel, provider);
}

function fromEnv(channel: OtherChannel): ChannelProvider | null {
  switch (channel) {
    case "email":
      if (env.EMAIL_PROVIDER === "log") return logProvider("email");
      return env.EMAIL_PROVIDER === "smtp" && env.SMTP_URL && env.EMAIL_FROM
        ? smtpProvider({ url: env.SMTP_URL, from: env.EMAIL_FROM })
        : null;
    case "push":
      if (env.PUSH_PROVIDER === "log") return logProvider("push");
      return env.PUSH_PROVIDER === "fcm" &&
        env.FCM_PROJECT_ID &&
        env.FCM_CLIENT_EMAIL &&
        env.FCM_PRIVATE_KEY
        ? fcmProvider({
            projectId: env.FCM_PROJECT_ID,
            clientEmail: env.FCM_CLIENT_EMAIL,
            privateKey: env.FCM_PRIVATE_KEY.replace(/\\n/g, "\n"),
          })
        : null;
    case "whatsapp":
      if (env.WHATSAPP_PROVIDER === "log") return logProvider("whatsapp");
      return env.WHATSAPP_PROVIDER === "cloud" && env.WHATSAPP_PHONE_NUMBER_ID && env.WHATSAPP_TOKEN
        ? whatsappCloudProvider({
            url: env.WHATSAPP_API_URL,
            phoneNumberId: env.WHATSAPP_PHONE_NUMBER_ID,
            token: env.WHATSAPP_TOKEN,
          })
        : null;
  }
}

/** The channel's provider, or null when it is not set up. */
export function channelProvider(channel: OtherChannel): ChannelProvider | null {
  if (overrides.has(channel)) return overrides.get(channel) ?? null;
  if (!configured.has(channel)) configured.set(channel, fromEnv(channel));
  return configured.get(channel) ?? null;
}

/** For tests of the log providers. */
export function logChannelProvider(channel: OtherChannel): ChannelProvider {
  return logProvider(channel);
}

// WhatsApp media (ONL-26, D-208) ----------------------------------------------------------------

export interface WhatsappMediaContent {
  readonly mime: string;
  readonly bytes: Buffer;
}

const devMedia = new Map<string, WhatsappMediaContent>();

/** Development and tests: media the log provider hands out for an id. */
export function putDevWhatsappMedia(mediaId: string, media: WhatsappMediaContent): void {
  devMedia.set(mediaId, media);
}

/**
 * A photo, voice note or document a customer sent: the Cloud API gives a short-lived URL for the
 * media id, fetched with the same token. Null when the channel is not set up, the media is gone
 * (WhatsApp keeps it about 30 days) or it is larger than `maxBytes`.
 */
export async function fetchWhatsappMedia(
  mediaId: string,
  maxBytes: number,
): Promise<WhatsappMediaContent | null> {
  const provider = channelProvider("whatsapp");
  if (!provider) return null;
  if (provider.name === "log") {
    const media = devMedia.get(mediaId);
    return media && media.bytes.length <= maxBytes ? media : null;
  }
  const token = env.WHATSAPP_TOKEN;
  if (!token) return null;
  const headers = { Authorization: `Bearer ${token}` };
  try {
    const meta = await fetch(`${env.WHATSAPP_API_URL}/${encodeURIComponent(mediaId)}`, {
      headers,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const info = (await meta.json().catch(() => ({}))) as {
      url?: string;
      mime_type?: string;
      file_size?: number;
    };
    if (!meta.ok || !info.url || (info.file_size ?? 0) > maxBytes) return null;
    const download = await fetch(info.url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!download.ok) return null;
    const bytes = Buffer.from(await download.arrayBuffer());
    if (bytes.length > maxBytes) return null;
    return { mime: info.mime_type ?? "application/octet-stream", bytes };
  } catch (error) {
    logger.warn(
      { reason: error instanceof Error ? error.name : "error" },
      "WhatsApp media fetch failed",
    );
    return null;
  }
}
