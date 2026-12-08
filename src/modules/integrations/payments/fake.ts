/**
 * Development and tests only (D-170; production refuses it, `config/env.ts`): a gateway that
 * "pays" when the customer comes back with `status=success` and never moves money. Tests can
 * make the next refund fail, or leave a refund processing, to exercise the retry paths.
 */
import { formatTakaPlain, paisa, type PaymentGateway } from "@supershop/shared";
import type { AgreementProvider, GatewayProvider, PaymentCheck, RefundResult } from "./types";

interface FakeState {
  chargeFailures: number;
  readonly cancelledAgreements: string[];
  refundFailures: number;
  refundProcessing: boolean;
  readonly refunds: { gateway: PaymentGateway; refundId: string; amountPaisa: number }[];
}

/** How much of our refund id the fake refund reference keeps. */
const REF_TAIL = 8;

const state: FakeState = {
  chargeFailures: 0,
  cancelledAgreements: [],
  refundFailures: 0,
  refundProcessing: false,
  refunds: [],
};

/** Tests: the next `count` refunds fail as if the gateway refused them. */
export function failNextFakeRefunds(count: number): void {
  state.refundFailures = count;
}

/** Tests: refunds answer `processing` until switched off (then `refundStatus` says succeeded). */
export function holdFakeRefunds(hold: boolean): void {
  state.refundProcessing = hold;
}

/** Tests: the next `count` agreement charges fail (as with too little in the wallet). */
export function failNextFakeCharges(count: number): void {
  state.chargeFailures = count;
}

/** Tests: agreements cancelled at the fake gateway. */
export function fakeCancelledAgreements(): readonly string[] {
  return state.cancelledAgreements;
}

/** The agreement id the fake gateway gives a confirmed set-up. */
export function fakeAgreementId(reference: string): string {
  return `FA${reference}`;
}

/** The paying wallet the fake gateway reports. */
const FAKE_PAYER = "01700000001";

function fakeAgreements(name: PaymentGateway, publicApiUrl: string): AgreementProvider {
  return {
    createAgreement(request) {
      return Promise.resolve({
        providerPaymentId: `fake-agreement-${request.reference}`,
        redirectUrl: `${publicApiUrl}/api/v1/public/auto-debit/${name}/fake-agree?ref=${request.reference}`,
      });
    },
    completeAgreement(input) {
      const status = input.params.status ?? "";
      const raw = { status, reference: input.reference };
      if (status === "success") {
        return Promise.resolve({
          status: "active",
          agreementId: fakeAgreementId(input.reference),
          payer: FAKE_PAYER,
          raw,
        });
      }
      if (status === "failure" || status === "cancel") {
        return Promise.resolve({ status: "failed", reason: `Customer ${status}`, raw });
      }
      return Promise.resolve({ status: "pending", raw });
    },
    charge(request) {
      const raw = { agreementId: request.agreementId, reference: request.reference };
      if (state.chargeFailures > 0) {
        state.chargeFailures -= 1;
        return Promise.resolve({
          providerPaymentId: null,
          check: { status: "failed", reason: "Insufficient balance", raw },
        });
      }
      return Promise.resolve({
        providerPaymentId: `fake-charge-${request.reference}`,
        check: {
          status: "paid",
          transactionId: fakeTransactionId(request.reference),
          amountPaisa: request.amountPaisa,
          raw,
        },
      });
    },
    cancelAgreement(agreementId) {
      state.cancelledAgreements.push(agreementId);
      return Promise.resolve();
    },
  };
}

/** Tests: refunds the fake gateway accepted. */
export function fakeRefunds(): readonly {
  gateway: PaymentGateway;
  refundId: string;
  amountPaisa: number;
}[] {
  return state.refunds;
}

/** The transaction id the fake gateway gives a paid reference. */
export function fakeTransactionId(reference: string): string {
  return `FK${reference}`;
}

export function fakeGateway(name: PaymentGateway, publicApiUrl: string): GatewayProvider {
  return {
    name,
    mode: "fake",
    ...(name === "bkash" ? { agreements: fakeAgreements(name, publicApiUrl) } : {}),
    createCheckout(request) {
      return Promise.resolve({
        providerPaymentId: `fake-${request.reference}`,
        redirectUrl: `${publicApiUrl}/api/v1/public/payments/${name}/fake-pay?ref=${request.reference}&amount=${formatTakaPlain(paisa(request.amountPaisa))}`,
      });
    },
    complete(input): Promise<PaymentCheck> {
      const status = input.params.status ?? "";
      const amount = Number(input.params.amountPaisa ?? "");
      const raw = { status, reference: input.reference };
      if (status === "success" && Number.isSafeInteger(amount) && amount > 0) {
        return Promise.resolve({
          status: "paid",
          transactionId: fakeTransactionId(input.reference),
          amountPaisa: amount,
          raw,
        });
      }
      if (status === "failure" || status === "cancel") {
        return Promise.resolve({ status: "failed", reason: `Customer ${status}`, raw });
      }
      return Promise.resolve({ status: "pending", raw });
    },
    refund(input): Promise<RefundResult> {
      if (state.refundFailures > 0) {
        state.refundFailures -= 1;
        return Promise.resolve({ status: "failed", error: "The gateway refused the refund" });
      }
      state.refunds.push({
        gateway: name,
        refundId: input.refundId,
        amountPaisa: input.amountPaisa,
      });
      const providerRef = `FKR${input.refundId.slice(-REF_TAIL).toUpperCase()}`;
      return Promise.resolve(
        state.refundProcessing
          ? { status: "processing", providerRef }
          : { status: "succeeded", providerRef },
      );
    },
    refundStatus(input): Promise<RefundResult> {
      return Promise.resolve(
        state.refundProcessing
          ? { status: "processing", providerRef: input.providerRef }
          : { status: "succeeded", providerRef: input.providerRef },
      );
    },
  };
}
