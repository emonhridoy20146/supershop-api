CREATE TYPE "public"."supplier_bin_status" AS ENUM('valid', 'missing', 'mismatch');--> statement-breakpoint
ALTER TABLE "goods_receipts" ADD COLUMN "mushak_no" text;--> statement-breakpoint
ALTER TABLE "goods_receipts" ADD COLUMN "mushak_date" date;--> statement-breakpoint
ALTER TABLE "goods_receipts" ADD COLUMN "mushak_vat_paisa" bigint;--> statement-breakpoint
ALTER TABLE "goods_receipts" ADD COLUMN "mushak_bin" text;--> statement-breakpoint
ALTER TABLE "goods_receipts" ADD COLUMN "supplier_bin" text;--> statement-breakpoint
ALTER TABLE "goods_receipts" ADD COLUMN "supplier_bin_status" "supplier_bin_status";--> statement-breakpoint
ALTER TABLE "goods_receipts" ADD COLUMN "vat_claimable" boolean;--> statement-breakpoint
-- Receipts posted before PUR-11: the supplier's BIN on record, and no VAT claim recorded.
UPDATE "goods_receipts" AS g SET "supplier_bin" = s."bin", "supplier_bin_status" = CASE WHEN s."bin" IS NULL THEN 'missing'::"supplier_bin_status" ELSE 'valid'::"supplier_bin_status" END, "vat_claimable" = false FROM "suppliers" AS s WHERE s."id" = g."supplier_id" AND g."status" = 'posted';--> statement-breakpoint
ALTER TABLE "goods_receipts" ADD CONSTRAINT "goods_receipts_mushak_vat_ck" CHECK ("goods_receipts"."mushak_vat_paisa" >= 0);--> statement-breakpoint
ALTER TABLE "goods_receipts" ADD CONSTRAINT "goods_receipts_posted_vat_ck" CHECK (("goods_receipts"."status" = 'posted') = ("goods_receipts"."vat_claimable" is not null and "goods_receipts"."supplier_bin_status" is not null));