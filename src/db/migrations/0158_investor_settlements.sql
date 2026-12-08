CREATE TYPE "public"."investor_payment_method" AS ENUM('bank', 'mfs', 'cash');--> statement-breakpoint
CREATE TYPE "public"."investor_settlement_status" AS ENUM('draft', 'approved', 'paid', 'cancelled');--> statement-breakpoint
ALTER TYPE "public"."document_type" ADD VALUE 'investor_settlement';--> statement-breakpoint
CREATE TABLE "investor_settlements" (
	"id" uuid PRIMARY KEY NOT NULL,
	"number" text NOT NULL,
	"investor_store_id" uuid NOT NULL,
	"investor_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"period_from" date NOT NULL,
	"period_to" date NOT NULL,
	"status" "investor_settlement_status" DEFAULT 'draft' NOT NULL,
	"sales_paisa" bigint NOT NULL,
	"returns_paisa" bigint NOT NULL,
	"net_sales_paisa" bigint NOT NULL,
	"cost_of_sales_paisa" bigint NOT NULL,
	"rebates_paisa" bigint NOT NULL,
	"gross_profit_paisa" bigint NOT NULL,
	"loss_brought_forward_paisa" bigint DEFAULT 0 NOT NULL,
	"profit_for_share_paisa" bigint NOT NULL,
	"profit_share_bp" integer NOT NULL,
	"share_paisa" bigint NOT NULL,
	"loss_carried_paisa" bigint DEFAULT 0 NOT NULL,
	"charges_paisa" bigint NOT NULL,
	"net_paisa" bigint NOT NULL,
	"note" text,
	"share_journal_entry_id" uuid,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"approved_by" uuid,
	"approved_at" timestamp with time zone,
	"cancelled_by" uuid,
	"cancelled_at" timestamp with time zone,
	"cancel_reason" text,
	"payment_id" uuid,
	"payment_direction" text,
	"paid_on" date,
	"payment_method" "investor_payment_method",
	"cash_account_id" uuid,
	"paid_amount_paisa" bigint,
	"payment_reference" text,
	"payment_note" text,
	"paid_by" uuid,
	"payment_journal_entry_id" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "investor_settlements_number_uq" UNIQUE("number"),
	CONSTRAINT "investor_settlements_period_ck" CHECK ("investor_settlements"."period_to" >= "investor_settlements"."period_from"),
	CONSTRAINT "investor_settlements_losses_ck" CHECK ("investor_settlements"."loss_brought_forward_paisa" <= 0 and "investor_settlements"."loss_carried_paisa" <= 0 and "investor_settlements"."share_paisa" >= 0 and "investor_settlements"."charges_paisa" >= 0),
	CONSTRAINT "investor_settlements_net_ck" CHECK ("investor_settlements"."net_paisa" = "investor_settlements"."share_paisa" - "investor_settlements"."charges_paisa"),
	CONSTRAINT "investor_settlements_approved_ck" CHECK (("investor_settlements"."status" in ('approved', 'paid')) = ("investor_settlements"."approved_at" is not null and "investor_settlements"."approved_by" is not null) or "investor_settlements"."status" = 'cancelled'),
	CONSTRAINT "investor_settlements_cancelled_ck" CHECK (("investor_settlements"."status" = 'cancelled') = ("investor_settlements"."cancelled_at" is not null and "investor_settlements"."cancel_reason" is not null)),
	CONSTRAINT "investor_settlements_paid_ck" CHECK (("investor_settlements"."payment_id" is not null) = ("investor_settlements"."paid_on" is not null and "investor_settlements"."paid_amount_paisa" is not null and "investor_settlements"."payment_journal_entry_id" is not null and "investor_settlements"."cash_account_id" is not null and "investor_settlements"."payment_direction" in ('to_investor', 'from_investor'))),
	CONSTRAINT "investor_settlements_maker_checker_ck" CHECK ("investor_settlements"."approved_by" is null or "investor_settlements"."approved_by" <> "investor_settlements"."created_by")
);
--> statement-breakpoint
ALTER TABLE "investor_settlements" ADD CONSTRAINT "investor_settlements_investor_store_id_investor_stores_id_fk" FOREIGN KEY ("investor_store_id") REFERENCES "public"."investor_stores"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "investor_settlements" ADD CONSTRAINT "investor_settlements_investor_id_investors_id_fk" FOREIGN KEY ("investor_id") REFERENCES "public"."investors"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "investor_settlements" ADD CONSTRAINT "investor_settlements_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "investor_settlements" ADD CONSTRAINT "investor_settlements_share_journal_entry_id_journal_entries_id_fk" FOREIGN KEY ("share_journal_entry_id") REFERENCES "public"."journal_entries"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "investor_settlements" ADD CONSTRAINT "investor_settlements_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "investor_settlements" ADD CONSTRAINT "investor_settlements_approved_by_users_id_fk" FOREIGN KEY ("approved_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "investor_settlements" ADD CONSTRAINT "investor_settlements_cancelled_by_users_id_fk" FOREIGN KEY ("cancelled_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "investor_settlements" ADD CONSTRAINT "investor_settlements_cash_account_id_cash_accounts_id_fk" FOREIGN KEY ("cash_account_id") REFERENCES "public"."cash_accounts"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "investor_settlements" ADD CONSTRAINT "investor_settlements_paid_by_users_id_fk" FOREIGN KEY ("paid_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "investor_settlements" ADD CONSTRAINT "investor_settlements_payment_journal_entry_id_journal_entries_id_fk" FOREIGN KEY ("payment_journal_entry_id") REFERENCES "public"."journal_entries"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "investor_settlements_store_idx" ON "investor_settlements" USING btree ("investor_store_id","period_to");--> statement-breakpoint
CREATE INDEX "investor_settlements_investor_idx" ON "investor_settlements" USING btree ("investor_id");--> statement-breakpoint
CREATE INDEX "investor_settlements_branch_idx" ON "investor_settlements" USING btree ("branch_id");--> statement-breakpoint
CREATE INDEX "investor_settlements_created_by_idx" ON "investor_settlements" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "investor_settlements_approved_by_idx" ON "investor_settlements" USING btree ("approved_by");--> statement-breakpoint
CREATE INDEX "investor_settlements_cancelled_by_idx" ON "investor_settlements" USING btree ("cancelled_by");--> statement-breakpoint
CREATE INDEX "investor_settlements_paid_by_idx" ON "investor_settlements" USING btree ("paid_by");--> statement-breakpoint
CREATE INDEX "investor_settlements_cash_account_idx" ON "investor_settlements" USING btree ("cash_account_id");--> statement-breakpoint
CREATE INDEX "investor_settlements_share_journal_idx" ON "investor_settlements" USING btree ("share_journal_entry_id");--> statement-breakpoint
CREATE INDEX "investor_settlements_payment_journal_idx" ON "investor_settlements" USING btree ("payment_journal_entry_id");--> statement-breakpoint
CREATE UNIQUE INDEX "investor_settlements_payment_uq" ON "investor_settlements" USING btree ("payment_id");--> statement-breakpoint
CREATE UNIQUE INDEX "investor_settlements_period_uq" ON "investor_settlements" USING btree ("investor_store_id","period_from") WHERE "investor_settlements"."status" <> 'cancelled';--> statement-breakpoint
CREATE UNIQUE INDEX "investor_settlements_draft_uq" ON "investor_settlements" USING btree ("investor_store_id") WHERE "investor_settlements"."status" = 'draft';--> statement-breakpoint
ALTER TABLE "investor_charges" ADD CONSTRAINT "investor_charges_settlement_id_investor_settlements_id_fk" FOREIGN KEY ("settlement_id") REFERENCES "public"."investor_settlements"("id") ON DELETE restrict ON UPDATE restrict;