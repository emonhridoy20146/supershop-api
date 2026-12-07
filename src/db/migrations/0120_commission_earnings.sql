CREATE TYPE "public"."commission_basis" AS ENUM('net_sales', 'gross_margin', 'quantity');--> statement-breakpoint
ALTER TABLE "commission_earnings" ADD COLUMN "branch_id" uuid NOT NULL;--> statement-breakpoint
ALTER TABLE "commission_earnings" ADD COLUMN "basis" "commission_basis" NOT NULL;--> statement-breakpoint
ALTER TABLE "commission_earnings" ADD COLUMN "basis_amount" bigint NOT NULL;--> statement-breakpoint
ALTER TABLE "commission_earnings" ADD COLUMN "calculated_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "commission_earnings" ADD COLUMN "calculated_by" uuid;--> statement-breakpoint
ALTER TABLE "commission_schemes" ADD COLUMN "updated_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "commission_schemes" ADD COLUMN "created_by" uuid;--> statement-breakpoint
ALTER TABLE "commission_schemes" ADD COLUMN "updated_by" uuid;--> statement-breakpoint
ALTER TABLE "commission_earnings" ADD CONSTRAINT "commission_earnings_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "commission_earnings" ADD CONSTRAINT "commission_earnings_calculated_by_users_id_fk" FOREIGN KEY ("calculated_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "commission_schemes" ADD CONSTRAINT "commission_schemes_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "commission_schemes" ADD CONSTRAINT "commission_schemes_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "commission_earnings_period_idx" ON "commission_earnings" USING btree ("period","branch_id");--> statement-breakpoint
CREATE INDEX "commission_earnings_branch_id_idx" ON "commission_earnings" USING btree ("branch_id");--> statement-breakpoint
CREATE INDEX "commission_earnings_calculated_by_idx" ON "commission_earnings" USING btree ("calculated_by");--> statement-breakpoint
CREATE INDEX "commission_schemes_created_by_idx" ON "commission_schemes" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "commission_schemes_updated_by_idx" ON "commission_schemes" USING btree ("updated_by");