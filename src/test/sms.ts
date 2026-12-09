import { devOutbox } from "../modules/sms/provider";

// The 6-digit code inside an SMS, e.g. "Your SuperShop code is 482913".
// https://regex101.com/?regex=%5Cb(%5Cd%7B6%7D)%5Cb&testString=code+482913
const SIX_DIGITS = /\b(\d{6})\b/;

/** Tests: the latest sign-in code the development SMS outbox sent to a number. */
export function lastCodeTo(phone: string): string {
  const sent = [...devOutbox()].reverse().find((message) => message.to === phone);
  const code = sent ? SIX_DIGITS.exec(sent.text)?.[1] : undefined;
  if (!code) throw new Error(`no code was sent to ${phone}`);
  return code;
}
