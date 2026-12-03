ALTER TABLE "suppliers" ADD COLUMN "consignment_shrinkage_bearer" text DEFAULT 'store' NOT NULL;--> statement-breakpoint
ALTER TABLE "suppliers" ADD COLUMN "consignment_supplier_share_bp" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "consignment_settlement_items" ADD COLUMN "lost_milli" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "consignment_settlement_items" ADD COLUMN "supplier_borne_paisa" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "consignment_settlements" ADD COLUMN "supplier_borne_paisa" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "consignment_settlements" ADD COLUMN "mushak_no" text;--> statement-breakpoint
ALTER TABLE "consignment_settlements" ADD COLUMN "mushak_date" date;--> statement-breakpoint
ALTER TABLE "consignment_settlements" ADD COLUMN "mushak_bin" text;--> statement-breakpoint
ALTER TABLE "consignment_settlements" ADD COLUMN "vat_paisa" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "consignment_settlements" ADD COLUMN "vat_claimable" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "suppliers" ADD CONSTRAINT "suppliers_consignment_shrinkage_ck" CHECK ("consignment_shrinkage_bearer" in ('store', 'supplier', 'shared') and "consignment_supplier_share_bp" between 0 and 10000);
