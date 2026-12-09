ALTER TABLE "customer_addresses" ALTER COLUMN "line" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "credit_transfer_claims" ALTER COLUMN "bank_name" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "credit_transfer_claims" ALTER COLUMN "reference" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "customer_addresses" ADD COLUMN "line_enc" text;--> statement-breakpoint
ALTER TABLE "customer_addresses" ADD COLUMN "area_enc" text;--> statement-breakpoint
ALTER TABLE "customer_addresses" ADD COLUMN "area_hash" text;--> statement-breakpoint
ALTER TABLE "customer_addresses" ADD COLUMN "location_enc" text;--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN "phone_enc" text;--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN "phone_hash" text;--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN "phone_tail" text;--> statement-breakpoint
ALTER TABLE "credit_transfer_claims" ADD COLUMN "bank_name_enc" text;--> statement-breakpoint
ALTER TABLE "credit_transfer_claims" ADD COLUMN "reference_enc" text;--> statement-breakpoint
ALTER TABLE "credit_transfer_claims" ADD COLUMN "reference_hash" text;--> statement-breakpoint
CREATE UNIQUE INDEX "customers_phone_hash_uq" ON "customers" USING btree ("phone_hash") WHERE "customers"."phone_hash" is not null;--> statement-breakpoint
CREATE INDEX "customers_phone_tail_idx" ON "customers" USING btree ("phone_tail") WHERE "customers"."phone_tail" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "credit_transfer_claims_reference_hash_uq" ON "credit_transfer_claims" USING btree ("reference_hash") WHERE "credit_transfer_claims"."status" <> 'rejected';--> statement-breakpoint
ALTER TABLE "customer_addresses" ADD CONSTRAINT "customer_addresses_sealed_ck" CHECK (num_nonnulls("customer_addresses"."line", "customer_addresses"."line_enc") = 1 and ("customer_addresses"."area" is null or "customer_addresses"."area_enc" is null) and ("customer_addresses"."area_enc" is null) = ("customer_addresses"."area_hash" is null) and ("customer_addresses"."lat" is null or "customer_addresses"."location_enc" is null));--> statement-breakpoint
ALTER TABLE "customers" ADD CONSTRAINT "customers_phone_sealed_ck" CHECK (num_nulls("customers"."phone_enc", "customers"."phone_hash", "customers"."phone_tail") in (0, 3) and ("customers"."phone" is null or "customers"."phone_enc" is null));--> statement-breakpoint
ALTER TABLE "credit_transfer_claims" ADD CONSTRAINT "credit_transfer_claims_sealed_ck" CHECK (num_nonnulls("credit_transfer_claims"."bank_name", "credit_transfer_claims"."bank_name_enc") = 1 and num_nonnulls("credit_transfer_claims"."reference", "credit_transfer_claims"."reference_enc") = 1 and ("credit_transfer_claims"."reference_enc" is null) = ("credit_transfer_claims"."reference_hash" is null));