CREATE TABLE "inbound_sms" (
	"id" uuid PRIMARY KEY NOT NULL,
	"provider_ref" text NOT NULL,
	"phone" text NOT NULL,
	"body" text NOT NULL,
	"outcome" text NOT NULL,
	"customer_id" uuid,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "customer_consents" ADD COLUMN "guardian_name" text;--> statement-breakpoint
ALTER TABLE "customer_consents" ADD COLUMN "guardian_phone" text;--> statement-breakpoint
ALTER TABLE "customer_consents" ADD COLUMN "guardian_relationship" text;--> statement-breakpoint
ALTER TABLE "inbound_sms" ADD CONSTRAINT "inbound_sms_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE UNIQUE INDEX "inbound_sms_provider_ref_uq" ON "inbound_sms" USING btree ("provider_ref");--> statement-breakpoint
CREATE INDEX "inbound_sms_customer_id_idx" ON "inbound_sms" USING btree ("customer_id");--> statement-breakpoint
ALTER TABLE "customer_consents" ADD CONSTRAINT "customer_consents_guardian_ck" CHECK (("customer_consents"."guardian_name" is null) = ("customer_consents"."guardian_phone" is null) and ("customer_consents"."guardian_name" is null) = ("customer_consents"."guardian_relationship" is null));
--> statement-breakpoint
CREATE TRIGGER "inbound_sms_append_only" BEFORE UPDATE OR DELETE ON "inbound_sms" FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();
