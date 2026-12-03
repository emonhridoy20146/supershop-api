ALTER TABLE "sale_promotions" ADD COLUMN "buy_qty_milli" bigint;--> statement-breakpoint
ALTER TABLE "sale_promotions" ADD COLUMN "get_qty_milli" bigint;--> statement-breakpoint
ALTER TABLE "sale_returns" ADD COLUMN "reward_deduction_paisa" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "sale_returns" ADD COLUMN "reward_deductions" jsonb DEFAULT '[]'::jsonb NOT NULL;