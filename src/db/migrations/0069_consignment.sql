ALTER TYPE "public"."document_type" ADD VALUE 'consignment_settlement';--> statement-breakpoint
ALTER TYPE "public"."supplier_ledger_type" ADD VALUE 'consignment';--> statement-breakpoint
CREATE TABLE "consignment_settlement_movements" (
	"id" uuid PRIMARY KEY NOT NULL,
	"settlement_id" uuid NOT NULL,
	"movement_id" uuid NOT NULL,
	"movement_created_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "consignment_settlement_movements_movement_uq" UNIQUE("movement_id")
);
--> statement-breakpoint
ALTER TABLE "consignment_settlements" ADD COLUMN "note" text;--> statement-breakpoint
ALTER TABLE "consignment_settlement_movements" ADD CONSTRAINT "consignment_settlement_movements_settlement_id_consignment_settlements_id_fk" FOREIGN KEY ("settlement_id") REFERENCES "public"."consignment_settlements"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "consignment_settlement_movements_settlement_idx" ON "consignment_settlement_movements" USING btree ("settlement_id");--> statement-breakpoint
-- SRM-09 (D-137): the settled-movement log is append-only, like the settlements themselves.
CREATE TRIGGER consignment_settlement_movements_immutable BEFORE UPDATE OR DELETE ON consignment_settlement_movements
  FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();--> statement-breakpoint
-- The portal reads its own consignment settlements under RLS (D-124).
GRANT SELECT ON consignment_settlements, consignment_settlement_items TO supershop_supplier_portal;--> statement-breakpoint
ALTER TABLE consignment_settlements ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY consignment_settlements_portal ON consignment_settlements FOR SELECT TO supershop_supplier_portal
  USING (supplier_id = portal_supplier_id());--> statement-breakpoint
ALTER TABLE consignment_settlement_items ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY consignment_settlement_items_portal ON consignment_settlement_items FOR SELECT TO supershop_supplier_portal
  USING (EXISTS (SELECT 1 FROM consignment_settlements s WHERE s.id = settlement_id));
