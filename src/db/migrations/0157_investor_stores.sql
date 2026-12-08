CREATE TYPE "public"."investor_charge_kind" AS ENUM('rent', 'electricity', 'maintenance', 'other');--> statement-breakpoint
CREATE TYPE "public"."investor_charge_source" AS ENUM('manual', 'monthly_rent');--> statement-breakpoint
CREATE TYPE "public"."investor_ledger_kind" AS ENUM('charge', 'charge_void', 'profit_share', 'payment', 'receipt', 'adjustment');--> statement-breakpoint
CREATE TABLE "investor_charges" (
	"id" uuid PRIMARY KEY NOT NULL,
	"investor_store_id" uuid NOT NULL,
	"investor_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"kind" "investor_charge_kind" NOT NULL,
	"source" "investor_charge_source" DEFAULT 'manual' NOT NULL,
	"charged_on" date NOT NULL,
	"period" text,
	"amount_paisa" bigint NOT NULL,
	"description" text NOT NULL,
	"expense_id" uuid,
	"file_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"journal_entry_id" uuid NOT NULL,
	"settlement_id" uuid,
	"voided_at" timestamp with time zone,
	"voided_by" uuid,
	"void_reason" text,
	"void_journal_entry_id" uuid,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "investor_charges_amount_ck" CHECK ("investor_charges"."amount_paisa" > 0),
	CONSTRAINT "investor_charges_period_ck" CHECK (("investor_charges"."source" = 'monthly_rent') = ("investor_charges"."period" is not null)),
	CONSTRAINT "investor_charges_void_ck" CHECK (("investor_charges"."voided_at" is null) = ("investor_charges"."void_reason" is null and "investor_charges"."void_journal_entry_id" is null)),
	CONSTRAINT "investor_charges_settled_ck" CHECK ("investor_charges"."settlement_id" is null or "investor_charges"."voided_at" is null)
);
--> statement-breakpoint
CREATE TABLE "investor_ledger" (
	"id" uuid PRIMARY KEY NOT NULL,
	"investor_id" uuid NOT NULL,
	"branch_id" uuid,
	"business_date" date NOT NULL,
	"kind" "investor_ledger_kind" NOT NULL,
	"amount_paisa" bigint NOT NULL,
	"description" text NOT NULL,
	"ref_type" text NOT NULL,
	"ref_id" uuid NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "investor_ledger_amount_ck" CHECK ("investor_ledger"."amount_paisa" <> 0)
);
--> statement-breakpoint
CREATE TABLE "investor_stores" (
	"id" uuid PRIMARY KEY NOT NULL,
	"investor_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"starts_on" date NOT NULL,
	"ends_on" date,
	"invested_paisa" bigint NOT NULL,
	"profit_share_bp" integer NOT NULL,
	"monthly_rent_paisa" bigint,
	"agreement_ref" text NOT NULL,
	"note" text,
	"file_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"end_note" text,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "investor_stores_dates_ck" CHECK ("investor_stores"."ends_on" is null or "investor_stores"."ends_on" >= "investor_stores"."starts_on"),
	CONSTRAINT "investor_stores_share_ck" CHECK ("investor_stores"."profit_share_bp" between 1 and 10000),
	CONSTRAINT "investor_stores_invested_ck" CHECK ("investor_stores"."invested_paisa" > 0),
	CONSTRAINT "investor_stores_rent_ck" CHECK ("investor_stores"."monthly_rent_paisa" is null or "investor_stores"."monthly_rent_paisa" > 0)
);
--> statement-breakpoint
CREATE TABLE "investors" (
	"id" uuid PRIMARY KEY NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"phone" text NOT NULL,
	"email" text,
	"national_id" text,
	"tin" text,
	"address" text,
	"bank_name" text,
	"bank_account_name" text,
	"bank_account_no" text,
	"routing_no" text,
	"note" text,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "investors_code_uq" UNIQUE("code")
);
--> statement-breakpoint
ALTER TABLE "investor_charges" ADD CONSTRAINT "investor_charges_investor_store_id_investor_stores_id_fk" FOREIGN KEY ("investor_store_id") REFERENCES "public"."investor_stores"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "investor_charges" ADD CONSTRAINT "investor_charges_investor_id_investors_id_fk" FOREIGN KEY ("investor_id") REFERENCES "public"."investors"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "investor_charges" ADD CONSTRAINT "investor_charges_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "investor_charges" ADD CONSTRAINT "investor_charges_expense_id_expenses_id_fk" FOREIGN KEY ("expense_id") REFERENCES "public"."expenses"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "investor_charges" ADD CONSTRAINT "investor_charges_journal_entry_id_journal_entries_id_fk" FOREIGN KEY ("journal_entry_id") REFERENCES "public"."journal_entries"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "investor_charges" ADD CONSTRAINT "investor_charges_voided_by_users_id_fk" FOREIGN KEY ("voided_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "investor_charges" ADD CONSTRAINT "investor_charges_void_journal_entry_id_journal_entries_id_fk" FOREIGN KEY ("void_journal_entry_id") REFERENCES "public"."journal_entries"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "investor_charges" ADD CONSTRAINT "investor_charges_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "investor_ledger" ADD CONSTRAINT "investor_ledger_investor_id_investors_id_fk" FOREIGN KEY ("investor_id") REFERENCES "public"."investors"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "investor_ledger" ADD CONSTRAINT "investor_ledger_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "investor_ledger" ADD CONSTRAINT "investor_ledger_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "investor_stores" ADD CONSTRAINT "investor_stores_investor_id_investors_id_fk" FOREIGN KEY ("investor_id") REFERENCES "public"."investors"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "investor_stores" ADD CONSTRAINT "investor_stores_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "investor_stores" ADD CONSTRAINT "investor_stores_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "investors" ADD CONSTRAINT "investors_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "investor_charges_store_idx" ON "investor_charges" USING btree ("investor_store_id","charged_on");--> statement-breakpoint
CREATE INDEX "investor_charges_investor_idx" ON "investor_charges" USING btree ("investor_id","charged_on");--> statement-breakpoint
CREATE INDEX "investor_charges_branch_idx" ON "investor_charges" USING btree ("branch_id");--> statement-breakpoint
CREATE INDEX "investor_charges_expense_idx" ON "investor_charges" USING btree ("expense_id");--> statement-breakpoint
CREATE INDEX "investor_charges_journal_idx" ON "investor_charges" USING btree ("journal_entry_id");--> statement-breakpoint
CREATE INDEX "investor_charges_void_journal_idx" ON "investor_charges" USING btree ("void_journal_entry_id");--> statement-breakpoint
CREATE INDEX "investor_charges_settlement_idx" ON "investor_charges" USING btree ("settlement_id");--> statement-breakpoint
CREATE INDEX "investor_charges_created_by_idx" ON "investor_charges" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "investor_charges_voided_by_idx" ON "investor_charges" USING btree ("voided_by");--> statement-breakpoint
CREATE UNIQUE INDEX "investor_charges_rent_uq" ON "investor_charges" USING btree ("investor_store_id","period") WHERE "investor_charges"."source" = 'monthly_rent' and "investor_charges"."voided_at" is null;--> statement-breakpoint
CREATE INDEX "investor_ledger_investor_idx" ON "investor_ledger" USING btree ("investor_id","business_date","created_at");--> statement-breakpoint
CREATE INDEX "investor_ledger_ref_idx" ON "investor_ledger" USING btree ("ref_type","ref_id");--> statement-breakpoint
CREATE INDEX "investor_ledger_branch_idx" ON "investor_ledger" USING btree ("branch_id");--> statement-breakpoint
CREATE INDEX "investor_ledger_created_by_idx" ON "investor_ledger" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "investor_stores_investor_idx" ON "investor_stores" USING btree ("investor_id");--> statement-breakpoint
CREATE INDEX "investor_stores_branch_idx" ON "investor_stores" USING btree ("branch_id","starts_on");--> statement-breakpoint
CREATE INDEX "investor_stores_created_by_idx" ON "investor_stores" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "investors_created_by_idx" ON "investors" USING btree ("created_by");
--> statement-breakpoint
CREATE TRIGGER "investor_ledger_append_only" BEFORE UPDATE OR DELETE ON "investor_ledger" FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();
