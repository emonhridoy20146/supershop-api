ALTER TABLE "supplier_payments" ADD COLUMN "voided_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "supplier_payments" ADD COLUMN "voided_by" uuid;--> statement-breakpoint
ALTER TABLE "supplier_payments" ADD COLUMN "void_reason" text;--> statement-breakpoint
ALTER TABLE "supplier_payments" ADD CONSTRAINT "supplier_payments_voided_by_users_id_fk" FOREIGN KEY ("voided_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "supplier_payments_voided_by_idx" ON "supplier_payments" USING btree ("voided_by");--> statement-breakpoint
ALTER TABLE "supplier_payments" ADD CONSTRAINT "supplier_payments_void_ck" CHECK (num_nulls("supplier_payments"."voided_at", "supplier_payments"."voided_by", "supplier_payments"."void_reason") in (0, 3));--> statement-breakpoint
-- A posted payment changes only its unallocated amount and, once, its void fields (SS003).
DROP TRIGGER supplier_payments_immutable ON supplier_payments;
--> statement-breakpoint
CREATE TRIGGER supplier_payments_immutable BEFORE UPDATE ON supplier_payments
  FOR EACH ROW EXECUTE FUNCTION reject_immutable_update('unallocated_paisa', 'voided_at', 'voided_by', 'void_reason');
