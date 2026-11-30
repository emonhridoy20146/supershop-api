ALTER TABLE "customer_payments" ADD COLUMN "verified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "customer_payments" ADD COLUMN "verified_by" uuid;--> statement-breakpoint
ALTER TABLE "customer_payments" ADD CONSTRAINT "customer_payments_verified_by_users_id_fk" FOREIGN KEY ("verified_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "customer_payments_verified_by_idx" ON "customer_payments" USING btree ("verified_by");--> statement-breakpoint
-- PAY-05: a posted customer payment may only be marked verified.
DROP TRIGGER customer_payments_immutable ON customer_payments;
--> statement-breakpoint
CREATE TRIGGER customer_payments_immutable BEFORE UPDATE ON customer_payments
  FOR EACH ROW EXECUTE FUNCTION reject_immutable_update('verified_at', 'verified_by');
