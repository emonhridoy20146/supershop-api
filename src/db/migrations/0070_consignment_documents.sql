ALTER TABLE "goods_receipts" ADD COLUMN "consignment" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "purchase_returns" ADD COLUMN "consignment" boolean DEFAULT false NOT NULL;