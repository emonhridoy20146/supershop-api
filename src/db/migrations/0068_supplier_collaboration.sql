ALTER TYPE "public"."file_purpose" ADD VALUE 'supplier_document';--> statement-breakpoint
ALTER TYPE "public"."document_type" ADD VALUE 'asn';--> statement-breakpoint
ALTER TABLE "purchase_orders" ADD COLUMN "supplier_proposal" jsonb;--> statement-breakpoint
ALTER TABLE "asn_items" ADD COLUMN "purchase_order_item_id" uuid;--> statement-breakpoint
ALTER TABLE "asn_items" ADD CONSTRAINT "asn_items_purchase_order_item_id_purchase_order_items_id_fk" FOREIGN KEY ("purchase_order_item_id") REFERENCES "public"."purchase_order_items"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "asn_items_purchase_order_item_id_idx" ON "asn_items" USING btree ("purchase_order_item_id");--> statement-breakpoint
-- SRM-07/10 (D-136): the portal reads its own ASNs and documents under RLS, like the rest of
-- the portal (D-124). Writes go through the API as the application role, scoped by the
-- signed-in supplier.
GRANT SELECT ON asns, asn_items, supplier_documents TO supershop_supplier_portal;--> statement-breakpoint
GRANT SELECT (id, purpose, mime, size, original_name, owner_type, owner_id) ON files TO supershop_supplier_portal;--> statement-breakpoint
ALTER TABLE asns ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY asns_portal ON asns FOR SELECT TO supershop_supplier_portal
  USING (supplier_id = portal_supplier_id());--> statement-breakpoint
ALTER TABLE asn_items ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY asn_items_portal ON asn_items FOR SELECT TO supershop_supplier_portal
  USING (EXISTS (SELECT 1 FROM asns a WHERE a.id = asn_id));--> statement-breakpoint
ALTER TABLE supplier_documents ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY supplier_documents_portal ON supplier_documents FOR SELECT TO supershop_supplier_portal
  USING (supplier_id = portal_supplier_id());
