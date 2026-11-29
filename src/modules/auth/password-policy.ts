import { BUSINESS_RULES } from "@supershop/shared";
import { ruleError } from "../../lib/errors";

/**
 * The part of the password policy that needs the account (the rest is `passwordSchema` in
 * `@supershop/shared`): a password must not contain the user's name, username or phone number.
 */
export function assertPasswordFitsAccount(
  password: string,
  account: { name: string; username: string | null; phone: string | null },
  field = "newPassword",
): void {
  const lowered = password.toLowerCase();
  const personal = [account.username, account.phone, ...account.name.split(/\s+/)]
    .filter((part): part is string => typeof part === "string" && part.length >= 4)
    .map((part) => part.toLowerCase());
  if (personal.some((part) => lowered.includes(part))) {
    throw ruleError(
      BUSINESS_RULES.PASSWORD_POLICY,
      "Do not use your name, username or phone number in the password",
      { field },
    );
  }
}
