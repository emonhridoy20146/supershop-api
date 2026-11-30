CREATE TYPE "public"."vat_adjustment_kind" AS ENUM('increasing', 'decreasing');--> statement-breakpoint
CREATE TYPE "public"."vat_adjustment_reason" AS ENUM('bank_payment_missing', 'late_claim');--> statement-breakpoint
ALTER TYPE "public"."document_type" ADD VALUE 'vat_adjustment';--> statement-breakpoint
CREATE TABLE "vat_adjustments" (
	"id" uuid PRIMARY KEY NOT NULL,
	"number" text NOT NULL,
	"kind" "vat_adjustment_kind" NOT NULL,
	"reason" "vat_adjustment_reason" NOT NULL,
	"branch_id" uuid NOT NULL,
	"business_date" date NOT NULL,
	"goods_receipt_id" uuid NOT NULL,
	"vat_paisa" bigint NOT NULL,
	"mushak_no" text,
	"mushak_date" date,
	"note" text NOT NULL,
	"journal_entry_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	CONSTRAINT "vat_adjustments_number_uq" UNIQUE("number"),
	CONSTRAINT "vat_adjustments_receipt_reason_uq" UNIQUE("goods_receipt_id","reason"),
	CONSTRAINT "vat_adjustments_vat_ck" CHECK ("vat_adjustments"."vat_paisa" > 0),
	CONSTRAINT "vat_adjustments_kind_ck" CHECK (("vat_adjustments"."reason" = 'late_claim') = ("vat_adjustments"."kind" = 'decreasing')
        and ("vat_adjustments"."reason" = 'late_claim') = ("vat_adjustments"."mushak_no" is not null and "vat_adjustments"."mushak_date" is not null))
);
--> statement-breakpoint
ALTER TABLE "vat_adjustments" ADD CONSTRAINT "vat_adjustments_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "vat_adjustments" ADD CONSTRAINT "vat_adjustments_goods_receipt_id_goods_receipts_id_fk" FOREIGN KEY ("goods_receipt_id") REFERENCES "public"."goods_receipts"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "vat_adjustments" ADD CONSTRAINT "vat_adjustments_journal_entry_id_journal_entries_id_fk" FOREIGN KEY ("journal_entry_id") REFERENCES "public"."journal_entries"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "vat_adjustments" ADD CONSTRAINT "vat_adjustments_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "vat_adjustments_branch_date_idx" ON "vat_adjustments" USING btree ("branch_id","business_date");--> statement-breakpoint
CREATE INDEX "vat_adjustments_journal_entry_idx" ON "vat_adjustments" USING btree ("journal_entry_id");--> statement-breakpoint
CREATE INDEX "vat_adjustments_created_by_idx" ON "vat_adjustments" USING btree ("created_by");--> statement-breakpoint
-- VAT-15/16: an adjustment is posted once and never changed or removed.
CREATE TRIGGER vat_adjustments_immutable BEFORE UPDATE ON vat_adjustments
  FOR EACH ROW EXECUTE FUNCTION reject_immutable_update();--> statement-breakpoint
CREATE TRIGGER vat_adjustments_no_delete BEFORE DELETE ON vat_adjustments
  FOR EACH ROW EXECUTE FUNCTION reject_posted_delete();
