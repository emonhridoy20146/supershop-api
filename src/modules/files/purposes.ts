import { FILE_PURPOSE_LIMITS, type FilePurpose, type Permission } from "@supershop/shared";
import type { DetectedType } from "./inspect";

/**
 * Server-side rules per upload purpose: the shared limits (size, visibility) plus who may upload
 * and how images are re-encoded. Every image is decoded and re-encoded to WebP, which strips
 * metadata such as GPS positions (docs/06-security.md §7).
 */
export interface FilePurposeRule {
  readonly maxBytes: number;
  readonly visibility: "public" | "private";
  readonly accepts: readonly DetectedType[];
  /** Any one of these permissions allows the upload. */
  readonly uploadAnyOf: readonly Permission[];
  readonly image: {
    readonly maxWidth: number;
    readonly maxHeight: number;
    /** Re-encode without loss (QR codes must stay scannable). */
    readonly lossless?: boolean;
  };
}

export const FILE_PURPOSE_RULES: Readonly<Record<FilePurpose, FilePurposeRule>> = {
  business_logo: {
    maxBytes: FILE_PURPOSE_LIMITS.business_logo.maxBytes,
    visibility: FILE_PURPOSE_LIMITS.business_logo.visibility,
    accepts: ["jpeg", "png", "webp"],
    uploadAnyOf: ["business.update"],
    image: { maxWidth: 1024, maxHeight: 1024 },
  },
  document_attachment: {
    maxBytes: FILE_PURPOSE_LIMITS.document_attachment.maxBytes,
    visibility: FILE_PURPOSE_LIMITS.document_attachment.visibility,
    accepts: ["pdf", "jpeg", "png"],
    // Staff who create documents that take attachments (supplier invoices, expense bills …).
    uploadAnyOf: [
      "grn.create",
      "purchase_return.create",
      "expense.create",
      "stock.adjust",
      "destruction.create",
      "supplier.manage",
    ],
    image: { maxWidth: 2400, maxHeight: 2400 },
  },
  // ONL-15 (D-172): the rider's photo of the handover, private; re-encoding drops GPS metadata.
  delivery_proof: {
    maxBytes: FILE_PURPOSE_LIMITS.delivery_proof.maxBytes,
    visibility: FILE_PURPOSE_LIMITS.delivery_proof.visibility,
    accepts: ["jpeg", "png", "webp"],
    uploadAnyOf: ["order.deliver"],
    image: { maxWidth: 1600, maxHeight: 1600 },
  },
  // CRD-19 (D-201): a customer's bank transfer receipt, sent from the app with a claim.
  transfer_slip: {
    maxBytes: FILE_PURPOSE_LIMITS.transfer_slip.maxBytes,
    visibility: FILE_PURPOSE_LIMITS.transfer_slip.visibility,
    accepts: ["pdf", "jpeg", "png", "webp"],
    uploadAnyOf: ["store.account"],
    image: { maxWidth: 2400, maxHeight: 2400 },
  },
  // ONL-24 (D-207): a customer's photo of a problem with a delivered order, from the app.
  order_problem_photo: {
    maxBytes: FILE_PURPOSE_LIMITS.order_problem_photo.maxBytes,
    visibility: FILE_PURPOSE_LIMITS.order_problem_photo.visibility,
    accepts: ["jpeg", "png", "webp"],
    uploadAnyOf: ["store.order"],
    image: { maxWidth: 1600, maxHeight: 1600 },
  },
  // ONL-26 (D-208): kept by the system from WhatsApp (files.storeReceived); never uploaded.
  whatsapp_media: {
    maxBytes: FILE_PURPOSE_LIMITS.whatsapp_media.maxBytes,
    visibility: FILE_PURPOSE_LIMITS.whatsapp_media.visibility,
    accepts: [],
    uploadAnyOf: [],
    image: { maxWidth: 1600, maxHeight: 1600 },
  },
  // PAY-11 (D-203): what accounts send the acquirer to answer a payment dispute.
  dispute_evidence: {
    maxBytes: FILE_PURPOSE_LIMITS.dispute_evidence.maxBytes,
    visibility: FILE_PURPOSE_LIMITS.dispute_evidence.visibility,
    accepts: ["pdf", "jpeg", "png", "webp"],
    uploadAnyOf: ["payment_gateway.dispute"],
    image: { maxWidth: 2400, maxHeight: 2400 },
  },
  // Product photos and category pictures (CAT-07).
  catalog_image: {
    maxBytes: FILE_PURPOSE_LIMITS.catalog_image.maxBytes,
    visibility: FILE_PURPOSE_LIMITS.catalog_image.visibility,
    accepts: ["jpeg", "png", "webp"],
    uploadAnyOf: ["product.create", "product.update", "category.manage"],
    image: { maxWidth: 1600, maxHeight: 1600 },
  },
  // Customer-display logo and idle pictures (CFD-02), set up with the branch's settings.
  display_image: {
    maxBytes: FILE_PURPOSE_LIMITS.display_image.maxBytes,
    visibility: FILE_PURPOSE_LIMITS.display_image.visibility,
    accepts: ["jpeg", "png", "webp"],
    uploadAnyOf: ["settings.update"],
    image: { maxWidth: 1920, maxHeight: 1920 },
  },
  // Static merchant QR codes per payment method (CFD-04).
  payment_qr: {
    maxBytes: FILE_PURPOSE_LIMITS.payment_qr.maxBytes,
    visibility: FILE_PURPOSE_LIMITS.payment_qr.visibility,
    accepts: ["png", "webp", "jpeg"],
    uploadAnyOf: ["settings.update"],
    image: { maxWidth: 1200, maxHeight: 1200, lossless: true },
  },
  // Storefront and customer-display banners (ONL-13).
  banner_image: {
    maxBytes: FILE_PURPOSE_LIMITS.banner_image.maxBytes,
    visibility: FILE_PURPOSE_LIMITS.banner_image.visibility,
    accepts: ["jpeg", "png", "webp"],
    uploadAnyOf: ["storefront.manage"],
    image: { maxWidth: 2400, maxHeight: 1200 },
  },
  // SRM-10: supplier licences, certificates and agreements — by the supplier in the portal, or
  // by staff who manage suppliers.
  supplier_document: {
    maxBytes: FILE_PURPOSE_LIMITS.supplier_document.maxBytes,
    visibility: FILE_PURPOSE_LIMITS.supplier_document.visibility,
    accepts: ["pdf", "jpeg", "png"],
    uploadAnyOf: ["supplier_portal.documents", "supplier.manage"],
    image: { maxWidth: 2400, maxHeight: 2400 },
  },
  // HRM-01: an employee's appointment letter, NID copy, certificates — personal data.
  employee_document: {
    maxBytes: FILE_PURPOSE_LIMITS.employee_document.maxBytes,
    visibility: FILE_PURPOSE_LIMITS.employee_document.visibility,
    accepts: ["pdf", "jpeg", "png"],
    uploadAnyOf: ["employee.manage"],
    image: { maxWidth: 2400, maxHeight: 2400 },
  },
};

/**
 * Who may read a private file once it is attached to an entity, by owner type. Each module
 * adds its document types when it starts taking attachments (e.g. `goods_receipt: "grn.view"`).
 * Unattached private files are readable by their uploader and owners only.
 */
export const PRIVATE_OWNER_READ_PERMISSIONS: Readonly<Partial<Record<string, Permission>>> = {
  business: "business.view",
  goods_receipt: "grn.view",
  adjustment: "stock.view",
  destruction: "stock.view",
  supplier_document: "supplier.view",
  employee_document: "employee.view",
  prescription: "pharmacy.view",
  // ONL-15 (D-172): proof-of-delivery photos, for staff who see orders.
  order: "order.view",
  // CRD-19 (D-201): transfer receipts, for staff who verify the claims.
  credit_transfer_claim: "credit.transfer.verify",
  // PAY-11 (D-203): dispute evidence, for staff who see online payments.
  payment_dispute: "payment_gateway.view",
  // ONL-24 (D-207): problem photos, for staff who see orders.
  order_problem: "order.view",
  // ONL-26 (D-208): what customers sent on WhatsApp, for agents who take orders.
  whatsapp_conversation: "order.create",
};
