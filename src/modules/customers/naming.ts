import { customerLabel } from "@supershop/shared";
import { AppError } from "../../lib/errors";

/**
 * D-276: the stored name of a customer. Without a given name it is the masked mobile number, the
 * label every screen, receipt and report shows (`customerLabel`). A customer with neither a name
 * nor a number could not be told apart, so that is refused.
 */
export function namedAs(
  given: string | null,
  phone: string | null,
): { name: string; nameGiven: boolean } {
  if (given !== null && given.trim() !== "") return { name: given, nameGiven: true };
  if (phone === null) {
    throw new AppError("VALIDATION_FAILED", "Enter a name or a mobile number", [
      { path: "name", message: "Required when the customer has no mobile number" },
    ]);
  }
  return { name: customerLabel(null, phone), nameGiven: false };
}
