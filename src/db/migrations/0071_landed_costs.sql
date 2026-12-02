ALTER TABLE "landed_cost_lines" DROP CONSTRAINT "landed_cost_lines_amount_ck";--> statement-breakpoint
ALTER TABLE "landed_cost_lines" ADD COLUMN "qty_milli" bigint NOT NULL;--> statement-breakpoint
ALTER TABLE "landed_cost_lines" ADD COLUMN "capitalised_paisa" bigint NOT NULL;--> statement-breakpoint
ALTER TABLE "landed_costs" ADD COLUMN "business_date" date NOT NULL;--> statement-breakpoint
ALTER TABLE "landed_cost_lines" ADD CONSTRAINT "landed_cost_lines_amount_ck" CHECK ("landed_cost_lines"."amount_paisa" >= 0 and "landed_cost_lines"."capitalised_paisa" >= 0 and "landed_cost_lines"."capitalised_paisa" <= "landed_cost_lines"."amount_paisa");