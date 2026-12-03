CREATE TYPE "public"."supplier_compliance_request_status" AS ENUM('submitted', 'approved', 'rejected', 'withdrawn');--> statement-breakpoint
ALTER TYPE "public"."supplier_document_type" ADD VALUE 'bfsa_certificate';--> statement-breakpoint
ALTER TYPE "public"."supplier_document_type" ADD VALUE 'psr_certificate';--> statement-breakpoint
CREATE TABLE "supplier_compliance_requests" (
	"id" uuid PRIMARY KEY NOT NULL,
	"supplier_id" uuid NOT NULL,
	"changes" jsonb NOT NULL,
	"document_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"note" text,
	"status" "supplier_compliance_request_status" DEFAULT 'submitted' NOT NULL,
	"decision_note" text,
	"decided_at" timestamp with time zone,
	"decided_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "suppliers" ADD COLUMN "trade_licence_expires_on" date;--> statement-breakpoint
ALTER TABLE "suppliers" ADD COLUMN "bfsa_reg_no" text;--> statement-breakpoint
ALTER TABLE "suppliers" ADD COLUMN "bfsa_expires_on" date;--> statement-breakpoint
ALTER TABLE "suppliers" ADD COLUMN "bsti_licence_no" text;--> statement-breakpoint
ALTER TABLE "suppliers" ADD COLUMN "bsti_expires_on" date;--> statement-breakpoint
ALTER TABLE "supplier_compliance_requests" ADD CONSTRAINT "supplier_compliance_requests_supplier_id_suppliers_id_fk" FOREIGN KEY ("supplier_id") REFERENCES "public"."suppliers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "supplier_compliance_requests" ADD CONSTRAINT "supplier_compliance_requests_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "supplier_compliance_requests" ADD CONSTRAINT "supplier_compliance_requests_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE UNIQUE INDEX "supplier_compliance_requests_pending_uq" ON "supplier_compliance_requests" USING btree ("supplier_id") WHERE "supplier_compliance_requests"."status" = 'submitted';--> statement-breakpoint
CREATE INDEX "supplier_compliance_requests_status_idx" ON "supplier_compliance_requests" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "supplier_compliance_requests_decided_by_idx" ON "supplier_compliance_requests" USING btree ("decided_by");--> statement-breakpoint
CREATE INDEX "supplier_compliance_requests_created_by_idx" ON "supplier_compliance_requests" USING btree ("created_by");--> statement-breakpoint
-- SUP-09/10/14 (D-152): what the supplier portal reads under RLS — its withholdings
-- (certificates), debit notes, claims, rebate/fee accruals with the term's name and type, and its
-- compliance requests.
GRANT SELECT ON withholdings, debit_notes, supplier_claims, rebate_accruals, supplier_compliance_requests TO supershop_supplier_portal;--> statement-breakpoint
GRANT SELECT (id, supplier_id, type, name) ON supplier_terms TO supershop_supplier_portal;--> statement-breakpoint
ALTER TABLE withholdings ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY withholdings_portal ON withholdings FOR SELECT TO supershop_supplier_portal
  USING (supplier_id = portal_supplier_id());--> statement-breakpoint
ALTER TABLE debit_notes ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY debit_notes_portal ON debit_notes FOR SELECT TO supershop_supplier_portal
  USING (supplier_id = portal_supplier_id());--> statement-breakpoint
ALTER TABLE supplier_claims ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY supplier_claims_portal ON supplier_claims FOR SELECT TO supershop_supplier_portal
  USING (supplier_id = portal_supplier_id());--> statement-breakpoint
ALTER TABLE rebate_accruals ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY rebate_accruals_portal ON rebate_accruals FOR SELECT TO supershop_supplier_portal
  USING (supplier_id = portal_supplier_id());--> statement-breakpoint
ALTER TABLE supplier_terms ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY supplier_terms_portal ON supplier_terms FOR SELECT TO supershop_supplier_portal
  USING (supplier_id = portal_supplier_id());--> statement-breakpoint
ALTER TABLE supplier_compliance_requests ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY supplier_compliance_requests_portal ON supplier_compliance_requests FOR SELECT TO supershop_supplier_portal
  USING (supplier_id = portal_supplier_id());
