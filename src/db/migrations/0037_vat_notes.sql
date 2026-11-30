CREATE TYPE "public"."vat_note_kind" AS ENUM('credit', 'debit');--> statement-breakpoint
CREATE TYPE "public"."vat_note_source" AS ENUM('sale_return', 'purchase_return');--> statement-breakpoint
ALTER TYPE "public"."document_type" ADD VALUE 'vat_credit_note';--> statement-breakpoint
ALTER TYPE "public"."document_type" ADD VALUE 'vat_debit_note';--> statement-breakpoint
CREATE TABLE "vat_notes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"number" text NOT NULL,
	"kind" "vat_note_kind" NOT NULL,
	"source_type" "vat_note_source" NOT NULL,
	"source_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"business_date" date NOT NULL,
	"party_name" text,
	"party_bin" text,
	"original_document_no" text,
	"original_document_date" date,
	"reason" text NOT NULL,
	"lines" jsonb NOT NULL,
	"taxable_paisa" bigint NOT NULL,
	"vat_paisa" bigint NOT NULL,
	"total_paisa" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	CONSTRAINT "vat_notes_number_uq" UNIQUE("number"),
	CONSTRAINT "vat_notes_source_uq" UNIQUE("source_type","source_id"),
	CONSTRAINT "vat_notes_amounts_ck" CHECK ("vat_notes"."vat_paisa" > 0 and "vat_notes"."taxable_paisa" >= 0 and "vat_notes"."total_paisa" = "vat_notes"."taxable_paisa" + "vat_notes"."vat_paisa")
);
--> statement-breakpoint
ALTER TABLE "purchase_return_items" ADD COLUMN "vat_paisa" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "purchase_returns" ADD COLUMN "vat_paisa" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "vat_notes" ADD CONSTRAINT "vat_notes_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "vat_notes" ADD CONSTRAINT "vat_notes_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "vat_notes_branch_date_idx" ON "vat_notes" USING btree ("branch_id","business_date");--> statement-breakpoint
CREATE INDEX "vat_notes_created_by_idx" ON "vat_notes" USING btree ("created_by");--> statement-breakpoint
ALTER TABLE "purchase_return_items" ADD CONSTRAINT "purchase_return_items_vat_ck" CHECK ("purchase_return_items"."vat_paisa" >= 0 and "purchase_return_items"."vat_paisa" <= "purchase_return_items"."line_total_paisa");--> statement-breakpoint
-- VAT-05: a note is issued once and never changed or removed (SS003/SS002).
CREATE TRIGGER vat_notes_immutable BEFORE UPDATE ON vat_notes
  FOR EACH ROW EXECUTE FUNCTION reject_immutable_update();
--> statement-breakpoint
CREATE TRIGGER vat_notes_no_delete BEFORE DELETE ON vat_notes
  FOR EACH ROW EXECUTE FUNCTION reject_posted_delete();
