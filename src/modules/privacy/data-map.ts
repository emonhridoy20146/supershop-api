/**
 * CUS-11 (task 8.E1, D-243): every column that holds personal data, tagged with its class and
 * whose data it is. The tag drives three things:
 *
 * - erasure (CUS-10): `onErase` says what happens to the column when a customer is erased;
 *   `keep` columns stay because a law or a posted document needs them (`keepReason`);
 * - the subject access export (CUS-09): every customer column is exported;
 * - access: `sensitive` and `financial` columns are listed with the permission that reads them.
 *
 * The data-map test fails when a column that looks personal is in neither this list nor
 * `NOT_PERSONAL`, so a new column cannot skip the question.
 */
import type { DataSubjectKind, PersonalDataClass, PersonalDataProtection } from "@supershop/shared";
import { CUSTOMER_SEAL_PURPOSES } from "../customers/sealed";

export type EraseAction = "blank" | "null" | "replace" | "keep";

export interface PersonalDataField {
  readonly table: string;
  readonly column: string;
  readonly label: string;
  readonly dataClass: PersonalDataClass;
  readonly subject: DataSubjectKind;
  /** How the customer is found from the row. */
  readonly customerKey: string | null;
  readonly onErase: EraseAction;
  readonly keepReason?: string;
  /** The permission that reads the column, when it is narrower than the record's own. */
  readonly readPermission?: string;
  /** For `replace`: the text written in place of the data (default "Erased"). */
  readonly placeholder?: string;
  /** A jsonb address: `replace` writes `{"line": placeholder}`. */
  readonly json?: boolean;
  /** The column is unique: `replace` appends the row id to the placeholder. */
  readonly unique?: boolean;
  /**
   * CUS-12 (D-244): the column holds a value sealed under this purpose. The subject export opens
   * it; `replace` writes the placeholder sealed.
   */
  readonly sealedWith?: string;
  /** A blind index of a sealed value: erased with it, never exported (it cannot be read). */
  readonly searchIndex?: boolean;
}

/** How the column is kept at rest (CUS-12). */
export function protectionOf(field: PersonalDataField): PersonalDataProtection {
  if (field.searchIndex) return "search_index";
  return field.sealedWith ? "sealed" : "plain";
}

const VAT_RECORD = "Tax invoice details are kept 12 years (VAT-08)";
const CONSENT_EVIDENCE = "Proof of a guardian's consent is kept with the consent record";
const CASE_RECORD = "A consumer-protection case file is a legal record";
const STAFF_RECORD = "Staff records follow the employment retention rules";
const B2B_RECORD = "Business buyers are contacts of a company under contract";

const customer = (
  table: string,
  column: string,
  label: string,
  dataClass: PersonalDataClass,
  onErase: EraseAction,
  extra: Partial<PersonalDataField> = {},
): PersonalDataField => ({
  table,
  column,
  label,
  dataClass,
  subject: "customer",
  customerKey: table === "customers" ? "id" : "customer_id",
  onErase,
  ...extra,
});

export const PERSONAL_DATA_FIELDS: readonly PersonalDataField[] = [
  customer("customers", "name", "Name", "identity", "replace", {
    placeholder: "Erased customer",
  }),
  customer("customers", "phone", "Mobile number (plain, before CUS-12)", "contact", "null"),
  customer("customers", "phone_enc", "Mobile number", "contact", "null", {
    sealedWith: CUSTOMER_SEAL_PURPOSES.phone,
  }),
  customer("customers", "phone_hash", "Mobile number search index", "contact", "null", {
    searchIndex: true,
  }),
  customer("customers", "phone_tail", "Mobile number end search index", "contact", "null", {
    searchIndex: true,
  }),
  customer("customers", "email", "Email", "contact", "null"),
  customer("customers", "birth_date", "Date of birth", "identity", "null"),
  customer("customers", "notes", "Staff notes", "behavioural", "null"),
  customer("customer_addresses", "line", "Address (plain, before CUS-12)", "location", "null"),
  customer("customer_addresses", "line_enc", "Address", "location", "replace", {
    sealedWith: CUSTOMER_SEAL_PURPOSES.addressLine,
  }),
  customer("customer_addresses", "area", "Area (plain, before CUS-12)", "location", "null"),
  customer("customer_addresses", "area_enc", "Area", "location", "null", {
    sealedWith: CUSTOMER_SEAL_PURPOSES.addressArea,
  }),
  customer("customer_addresses", "area_hash", "Area search index", "location", "null", {
    searchIndex: true,
  }),
  customer(
    "customer_addresses",
    "lat",
    "Map position (latitude, before CUS-12)",
    "location",
    "null",
  ),
  customer(
    "customer_addresses",
    "lng",
    "Map position (longitude, before CUS-12)",
    "location",
    "null",
  ),
  customer("customer_addresses", "location_enc", "Map position", "location", "null", {
    sealedWith: CUSTOMER_SEAL_PURPOSES.addressLocation,
  }),
  customer("customer_consents", "guardian_name", "Guardian name", "identity", "keep", {
    keepReason: CONSENT_EVIDENCE,
  }),
  customer("customer_consents", "guardian_phone", "Guardian mobile", "contact", "keep", {
    keepReason: CONSENT_EVIDENCE,
  }),
  customer("orders", "contact_name", "Delivery contact name", "identity", "replace"),
  customer("orders", "contact_phone", "Delivery contact mobile", "contact", "replace"),
  customer("orders", "address", "Delivery address", "location", "replace", { json: true }),
  customer("order_schedules", "name", "Repeat order contact name", "identity", "replace"),
  customer("order_schedules", "address", "Repeat order address", "location", "replace", {
    json: true,
  }),
  customer("sales", "buyer_address", "Buyer address on the tax invoice", "location", "keep", {
    keepReason: VAT_RECORD,
  }),
  customer("sms_messages", "to_phone", "Text message number", "contact", "blank"),
  customer("inbound_sms", "phone", "Incoming text number", "contact", "blank"),
  customer("channel_messages", "to_address", "Message address", "contact", "blank"),
  customer("whatsapp_conversations", "phone", "WhatsApp number", "contact", "replace", {
    unique: true,
  }),
  customer("tickets", "contact_name", "Ticket contact name", "identity", "replace"),
  customer("tickets", "contact_phone", "Ticket contact mobile", "contact", "null"),
  customer("feedback", "comment", "Feedback comment", "behavioural", "null"),
  customer("consumer_cases", "complainant_phone", "Complainant mobile", "contact", "keep", {
    keepReason: CASE_RECORD,
  }),
  customer("prescriptions", "patient_name", "Patient name", "sensitive", "keep", {
    keepReason: "Prescription records are kept under the Drugs and Cosmetics Act",
    readPermission: "pharmacy.view",
  }),
  customer("prescriptions", "patient_age", "Patient age", "sensitive", "keep", {
    keepReason: "Prescription records are kept under the Drugs and Cosmetics Act",
    readPermission: "pharmacy.view",
  }),
  customer("prescriptions", "note", "Prescription note", "sensitive", "keep", {
    keepReason: "Prescription records are kept under the Drugs and Cosmetics Act",
    readPermission: "pharmacy.view",
  }),
  customer("credit_mandates", "payer_masked", "Masked wallet or card", "financial", "keep", {
    keepReason: "Proof of a payment authority the customer gave",
    readPermission: "credit.view",
  }),
  customer(
    "credit_transfer_claims",
    "bank_name",
    "Bank of a transfer (plain, before CUS-12)",
    "financial",
    "keep",
    {
      keepReason: "Proof of a credit repayment",
      readPermission: "credit.view",
    },
  ),
  customer("credit_transfer_claims", "bank_name_enc", "Bank of a transfer", "financial", "keep", {
    keepReason: "Proof of a credit repayment",
    readPermission: "credit.view",
    sealedWith: CUSTOMER_SEAL_PURPOSES.bankName,
  }),
  customer(
    "credit_transfer_claims",
    "reference",
    "Transfer reference (plain, before CUS-12)",
    "financial",
    "keep",
    {
      keepReason: "Proof of a credit repayment",
      readPermission: "credit.view",
    },
  ),
  customer("credit_transfer_claims", "reference_enc", "Transfer reference", "financial", "keep", {
    keepReason: "Proof of a credit repayment",
    readPermission: "credit.view",
    sealedWith: CUSTOMER_SEAL_PURPOSES.transferReference,
  }),
  customer(
    "credit_transfer_claims",
    "reference_hash",
    "Transfer reference search index",
    "financial",
    "keep",
    {
      keepReason: "Stops one receipt being claimed twice",
      readPermission: "credit.view",
      searchIndex: true,
    },
  ),
  {
    table: "business_buyers",
    column: "name",
    label: "Buyer name",
    dataClass: "identity",
    subject: "business_buyer",
    customerKey: null,
    onErase: "keep",
    keepReason: B2B_RECORD,
  },
  {
    table: "business_buyers",
    column: "phone",
    label: "Buyer mobile",
    dataClass: "contact",
    subject: "business_buyer",
    customerKey: null,
    onErase: "keep",
    keepReason: B2B_RECORD,
  },
  {
    table: "business_buyers",
    column: "email",
    label: "Buyer email",
    dataClass: "contact",
    subject: "business_buyer",
    customerKey: null,
    onErase: "keep",
    keepReason: B2B_RECORD,
  },
  {
    table: "business_addresses",
    column: "contact_name",
    label: "Delivery contact",
    dataClass: "identity",
    subject: "business_buyer",
    customerKey: null,
    onErase: "keep",
    keepReason: B2B_RECORD,
  },
  {
    table: "business_addresses",
    column: "contact_phone",
    label: "Delivery contact mobile",
    dataClass: "contact",
    subject: "business_buyer",
    customerKey: null,
    onErase: "keep",
    keepReason: B2B_RECORD,
  },
  {
    table: "users",
    column: "name",
    label: "Staff name",
    dataClass: "identity",
    subject: "staff",
    customerKey: null,
    onErase: "keep",
    keepReason: STAFF_RECORD,
  },
  {
    table: "users",
    column: "phone",
    label: "Staff mobile",
    dataClass: "contact",
    subject: "staff",
    customerKey: null,
    onErase: "keep",
    keepReason: STAFF_RECORD,
  },
  {
    table: "users",
    column: "email",
    label: "Staff email",
    dataClass: "contact",
    subject: "staff",
    customerKey: null,
    onErase: "keep",
    keepReason: STAFF_RECORD,
  },
];

/** Columns that look personal by name but are not, with why. */
export const NOT_PERSONAL: Readonly<Record<string, string>> = {
  "customers.marketing_consent": "A consent flag; the consent log holds the evidence",
  "customer_consents.guardian_relationship": "Relationship kind only",
  "business_addresses.address": "A company's delivery address",
  "business_customers.tin": "A company's tax number",
  "challans.driver_phone": "The courier driver's work number",
  "challans.address_id": "A reference to an address row",
  "quotes.address_id": "A reference to an address row",
  "sales_orders.address_id": "A reference to an address row",
  "feedback.rating": "A score",
};

/** The customer-erasable fields grouped by table. */
export function erasableByTable(): ReadonlyMap<string, readonly PersonalDataField[]> {
  return PERSONAL_DATA_FIELDS.filter(
    (field) => field.subject === "customer" && field.onErase !== "keep",
  ).reduce((map, field) => {
    map.set(field.table, [...(map.get(field.table) ?? []), field]);
    return map;
  }, new Map<string, PersonalDataField[]>());
}
