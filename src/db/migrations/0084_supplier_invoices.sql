CREATE TYPE "public"."supplier_invoice_source" AS ENUM('portal', 'staff');--> statement-breakpoint
CREATE TYPE "public"."supplier_invoice_status" AS ENUM('submitted', 'accepted', 'disputed', 'withdrawn');--> statement-breakpoint
CREATE TABLE "supplier_invoices" (
	"id" uuid PRIMARY KEY NOT NULL,
	"supplier_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"goods_receipt_id" uuid NOT NULL,
	"invoice_no" text NOT NULL,
	"invoice_date" date NOT NULL,
	"subtotal_paisa" bigint NOT NULL,
	"vat_paisa" bigint NOT NULL,
	"total_paisa" bigint NOT NULL,
	"mushak_no" text,
	"file_id" uuid,
	"note" text,
	"source" "supplier_invoice_source" NOT NULL,
	"status" "supplier_invoice_status" DEFAULT 'submitted' NOT NULL,
	"decision_note" text,
	"decided_at" timestamp with time zone,
	"decided_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "supplier_invoices_amounts_ck" CHECK ("supplier_invoices"."subtotal_paisa" >= 0 and "supplier_invoices"."vat_paisa" >= 0 and "supplier_invoices"."total_paisa" = "supplier_invoices"."subtotal_paisa" + "supplier_invoices"."vat_paisa")
);
--> statement-breakpoint
ALTER TABLE "supplier_invoices" ADD CONSTRAINT "supplier_invoices_supplier_id_suppliers_id_fk" FOREIGN KEY ("supplier_id") REFERENCES "public"."suppliers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "supplier_invoices" ADD CONSTRAINT "supplier_invoices_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "supplier_invoices" ADD CONSTRAINT "supplier_invoices_goods_receipt_id_goods_receipts_id_fk" FOREIGN KEY ("goods_receipt_id") REFERENCES "public"."goods_receipts"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "supplier_invoices" ADD CONSTRAINT "supplier_invoices_file_id_files_id_fk" FOREIGN KEY ("file_id") REFERENCES "public"."files"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "supplier_invoices" ADD CONSTRAINT "supplier_invoices_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "supplier_invoices" ADD CONSTRAINT "supplier_invoices_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE UNIQUE INDEX "supplier_invoices_number_uq" ON "supplier_invoices" USING btree ("supplier_id",lower("invoice_no")) WHERE "supplier_invoices"."status" <> 'withdrawn';--> statement-breakpoint
CREATE UNIQUE INDEX "supplier_invoices_live_uq" ON "supplier_invoices" USING btree ("goods_receipt_id") WHERE "supplier_invoices"."status" <> 'withdrawn';--> statement-breakpoint
CREATE INDEX "supplier_invoices_supplier_idx" ON "supplier_invoices" USING btree ("supplier_id","status");--> statement-breakpoint
CREATE INDEX "supplier_invoices_branch_id_idx" ON "supplier_invoices" USING btree ("branch_id");--> statement-breakpoint
CREATE INDEX "supplier_invoices_file_id_idx" ON "supplier_invoices" USING btree ("file_id");--> statement-breakpoint
CREATE INDEX "supplier_invoices_decided_by_idx" ON "supplier_invoices" USING btree ("decided_by");--> statement-breakpoint
CREATE INDEX "supplier_invoices_created_by_idx" ON "supplier_invoices" USING btree ("created_by");--> statement-breakpoint
-- SUP-07/08/17 (D-152): what the supplier portal reads under RLS. Invoices: the supplier's own.
-- Receiving outcome: quality and label checks of its own receipts. Expected payment: the lines of
-- approved/exported payment batches that pay it (no bank details: column grants).
GRANT SELECT ON supplier_invoices, quality_checks, goods_receipt_label_checks TO supershop_supplier_portal;--> statement-breakpoint
GRANT SELECT (id, batch_id, supplier_id, status, goods_receipt_ids) ON payment_batch_lines TO supershop_supplier_portal;--> statement-breakpoint
GRANT SELECT (id, number, value_date, status) ON payment_batches TO supershop_supplier_portal;--> statement-breakpoint
ALTER TABLE supplier_invoices ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY supplier_invoices_portal ON supplier_invoices FOR SELECT TO supershop_supplier_portal
  USING (supplier_id = portal_supplier_id());--> statement-breakpoint
ALTER TABLE quality_checks ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY quality_checks_portal ON quality_checks FOR SELECT TO supershop_supplier_portal
  USING (EXISTS (SELECT 1 FROM goods_receipt_items i WHERE i.id = goods_receipt_item_id));--> statement-breakpoint
ALTER TABLE goods_receipt_label_checks ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY goods_receipt_label_checks_portal ON goods_receipt_label_checks FOR SELECT TO supershop_supplier_portal
  USING (EXISTS (SELECT 1 FROM goods_receipt_items i WHERE i.id = goods_receipt_item_id));--> statement-breakpoint
ALTER TABLE payment_batch_lines ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY payment_batch_lines_portal ON payment_batch_lines FOR SELECT TO supershop_supplier_portal
  USING (supplier_id = portal_supplier_id());--> statement-breakpoint
ALTER TABLE payment_batches ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY payment_batches_portal ON payment_batches FOR SELECT TO supershop_supplier_portal
  USING (EXISTS (SELECT 1 FROM payment_batch_lines l WHERE l.batch_id = payment_batches.id));
