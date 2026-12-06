CREATE TYPE "public"."drug_class" AS ENUM('otc', 'prescription', 'controlled');--> statement-breakpoint
CREATE TYPE "public"."dispense_kind" AS ENUM('sale', 'return');--> statement-breakpoint
CREATE TABLE "dispense_entries" (
	"id" uuid PRIMARY KEY NOT NULL,
	"kind" "dispense_kind" NOT NULL,
	"branch_id" uuid NOT NULL,
	"variant_id" uuid NOT NULL,
	"drug_class" "drug_class" NOT NULL,
	"qty_milli" bigint NOT NULL,
	"prescription_id" uuid,
	"sale_id" uuid NOT NULL,
	"sale_return_id" uuid,
	"business_date" date NOT NULL,
	"dispensed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"dispensed_by" uuid NOT NULL,
	CONSTRAINT "dispense_entries_sign_ck" CHECK (("dispense_entries"."kind" = 'sale' and "dispense_entries"."qty_milli" > 0 and "dispense_entries"."sale_return_id" is null) or ("dispense_entries"."kind" = 'return' and "dispense_entries"."qty_milli" < 0 and "dispense_entries"."sale_return_id" is not null))
);
--> statement-breakpoint
CREATE TABLE "prescription_items" (
	"id" uuid PRIMARY KEY NOT NULL,
	"prescription_id" uuid NOT NULL,
	"line_no" integer NOT NULL,
	"variant_id" uuid NOT NULL,
	"qty_milli" bigint NOT NULL,
	CONSTRAINT "prescription_items_variant_uq" UNIQUE("prescription_id","variant_id"),
	CONSTRAINT "prescription_items_qty_ck" CHECK ("prescription_items"."qty_milli" > 0)
);
--> statement-breakpoint
CREATE TABLE "prescriptions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"branch_id" uuid NOT NULL,
	"customer_id" uuid,
	"patient_name" text NOT NULL,
	"patient_age" integer,
	"prescriber_name" text NOT NULL,
	"prescriber_reg_no" text NOT NULL,
	"issued_on" date NOT NULL,
	"valid_until" date NOT NULL,
	"file_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"note" text,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"recorded_by" uuid NOT NULL,
	"cancelled_at" timestamp with time zone,
	"cancelled_by" uuid,
	"cancel_reason" text,
	CONSTRAINT "prescriptions_age_ck" CHECK ("prescriptions"."patient_age" between 0 and 130),
	CONSTRAINT "prescriptions_valid_ck" CHECK ("prescriptions"."valid_until" >= "prescriptions"."issued_on"),
	CONSTRAINT "prescriptions_cancel_ck" CHECK (("prescriptions"."cancelled_at" is null) = ("prescriptions"."cancelled_by" is null) and ("prescriptions"."cancelled_at" is null) = ("prescriptions"."cancel_reason" is null))
);
--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "drug_class" "drug_class";--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "generic_name" text;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "drug_strength" text;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "dosage_form" text;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "dgda_reg_no" text;--> statement-breakpoint
ALTER TABLE "suppliers" ADD COLUMN "drug_licence_no" text;--> statement-breakpoint
ALTER TABLE "suppliers" ADD COLUMN "drug_licence_expires_on" date;--> statement-breakpoint
ALTER TABLE "dispense_entries" ADD CONSTRAINT "dispense_entries_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "dispense_entries" ADD CONSTRAINT "dispense_entries_variant_id_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "public"."variants"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "dispense_entries" ADD CONSTRAINT "dispense_entries_prescription_id_prescriptions_id_fk" FOREIGN KEY ("prescription_id") REFERENCES "public"."prescriptions"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "dispense_entries" ADD CONSTRAINT "dispense_entries_dispensed_by_users_id_fk" FOREIGN KEY ("dispensed_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "prescription_items" ADD CONSTRAINT "prescription_items_prescription_id_prescriptions_id_fk" FOREIGN KEY ("prescription_id") REFERENCES "public"."prescriptions"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "prescription_items" ADD CONSTRAINT "prescription_items_variant_id_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "public"."variants"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "prescriptions" ADD CONSTRAINT "prescriptions_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "prescriptions" ADD CONSTRAINT "prescriptions_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "prescriptions" ADD CONSTRAINT "prescriptions_recorded_by_users_id_fk" FOREIGN KEY ("recorded_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "prescriptions" ADD CONSTRAINT "prescriptions_cancelled_by_users_id_fk" FOREIGN KEY ("cancelled_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "dispense_entries_branch_at_idx" ON "dispense_entries" USING btree ("branch_id","dispensed_at");--> statement-breakpoint
CREATE INDEX "dispense_entries_variant_id_idx" ON "dispense_entries" USING btree ("variant_id");--> statement-breakpoint
CREATE INDEX "dispense_entries_prescription_id_idx" ON "dispense_entries" USING btree ("prescription_id");--> statement-breakpoint
CREATE INDEX "dispense_entries_sale_id_idx" ON "dispense_entries" USING btree ("sale_id");--> statement-breakpoint
CREATE INDEX "dispense_entries_dispensed_by_idx" ON "dispense_entries" USING btree ("dispensed_by");--> statement-breakpoint
CREATE INDEX "prescription_items_variant_id_idx" ON "prescription_items" USING btree ("variant_id");--> statement-breakpoint
CREATE INDEX "prescriptions_branch_recorded_idx" ON "prescriptions" USING btree ("branch_id","recorded_at");--> statement-breakpoint
CREATE INDEX "prescriptions_customer_id_idx" ON "prescriptions" USING btree ("customer_id");--> statement-breakpoint
CREATE INDEX "prescriptions_recorded_by_idx" ON "prescriptions" USING btree ("recorded_by");--> statement-breakpoint
CREATE INDEX "prescriptions_cancelled_by_idx" ON "prescriptions" USING btree ("cancelled_by");--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_drug_ck" CHECK (("products"."drug_class" is null) = ("products"."generic_name" is null) and ("products"."drug_class" is null or "products"."track_expiry"));--> statement-breakpoint
CREATE TRIGGER dispense_entries_append_only BEFORE UPDATE OR DELETE ON dispense_entries FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();
