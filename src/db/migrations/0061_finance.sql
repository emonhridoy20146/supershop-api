CREATE TYPE "public"."bank_line_status" AS ENUM('unmatched', 'matched', 'ignored');--> statement-breakpoint
CREATE TYPE "public"."depreciation_book" AS ENUM('accounting', 'tax');--> statement-breakpoint
CREATE TYPE "public"."depreciation_method" AS ENUM('straight_line', 'reducing_balance');--> statement-breakpoint
CREATE TYPE "public"."fiscal_year_status" AS ENUM('open', 'closing', 'closed');--> statement-breakpoint
CREATE TYPE "public"."fixed_asset_status" AS ENUM('active', 'disposed', 'written_off');--> statement-breakpoint
CREATE TYPE "public"."landed_cost_basis" AS ENUM('value', 'qty', 'weight');--> statement-breakpoint
CREATE TYPE "public"."landed_cost_type" AS ENUM('freight', 'labour', 'customs', 'insurance', 'other');--> statement-breakpoint
CREATE TYPE "public"."loan_type" AS ENUM('bank_loan', 'owner_loan', 'lease');--> statement-breakpoint
CREATE TYPE "public"."petty_cash_entry_type" AS ENUM('top_up', 'spend', 'return');--> statement-breakpoint
CREATE TYPE "public"."withholding_type" AS ENUM('vds', 'tds');--> statement-breakpoint
CREATE TABLE "bank_statement_lines" (
	"id" uuid PRIMARY KEY NOT NULL,
	"statement_id" uuid NOT NULL,
	"line_no" integer NOT NULL,
	"value_date" date NOT NULL,
	"description" text NOT NULL,
	"reference" text,
	"amount_paisa" bigint NOT NULL,
	"balance_paisa" bigint,
	"status" "bank_line_status" DEFAULT 'unmatched' NOT NULL,
	"matched_ref_type" text,
	"matched_ref_id" uuid,
	"matched_at" timestamp with time zone,
	"matched_by" uuid,
	CONSTRAINT "bank_statement_lines_uq" UNIQUE("statement_id","line_no"),
	CONSTRAINT "bank_statement_lines_amount_ck" CHECK ("bank_statement_lines"."amount_paisa" <> 0),
	CONSTRAINT "bank_statement_lines_match_ck" CHECK (("bank_statement_lines"."status" = 'matched') = ("bank_statement_lines"."matched_ref_type" is not null and "bank_statement_lines"."matched_ref_id" is not null))
);
--> statement-breakpoint
CREATE TABLE "bank_statements" (
	"id" uuid PRIMARY KEY NOT NULL,
	"cash_account_id" uuid NOT NULL,
	"period_from" date NOT NULL,
	"period_to" date NOT NULL,
	"opening_paisa" bigint NOT NULL,
	"closing_paisa" bigint NOT NULL,
	"file_id" uuid,
	"imported_at" timestamp with time zone DEFAULT now() NOT NULL,
	"imported_by" uuid NOT NULL,
	"reconciled_at" timestamp with time zone,
	"reconciled_by" uuid,
	CONSTRAINT "bank_statements_period_ck" CHECK ("bank_statements"."period_to" >= "bank_statements"."period_from")
);
--> statement-breakpoint
CREATE TABLE "budgets" (
	"id" uuid PRIMARY KEY NOT NULL,
	"fiscal_year" integer NOT NULL,
	"month" smallint NOT NULL,
	"account_id" uuid NOT NULL,
	"branch_id" uuid,
	"cost_centre_id" uuid,
	"amount_paisa" bigint NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" uuid,
	CONSTRAINT "budgets_ck" CHECK ("budgets"."month" between 1 and 12 and "budgets"."fiscal_year" between 2000 and 2200)
);
--> statement-breakpoint
CREATE TABLE "cost_centres" (
	"id" uuid PRIMARY KEY NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"branch_id" uuid,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cost_centres_code_uq" UNIQUE("code"),
	CONSTRAINT "cost_centres_code_ck" CHECK ("cost_centres"."code" ~ '^[A-Z0-9-]{2,12}$')
);
--> statement-breakpoint
CREATE TABLE "depreciation_lines" (
	"id" uuid PRIMARY KEY NOT NULL,
	"run_id" uuid NOT NULL,
	"asset_id" uuid NOT NULL,
	"amount_paisa" bigint NOT NULL,
	"book_value_paisa" bigint NOT NULL,
	CONSTRAINT "depreciation_lines_uq" UNIQUE("run_id","asset_id"),
	CONSTRAINT "depreciation_lines_ck" CHECK ("depreciation_lines"."amount_paisa" >= 0 and "depreciation_lines"."book_value_paisa" >= 0)
);
--> statement-breakpoint
CREATE TABLE "depreciation_runs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"book" "depreciation_book" NOT NULL,
	"period" text NOT NULL,
	"total_paisa" bigint NOT NULL,
	"journal_entry_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid NOT NULL,
	CONSTRAINT "depreciation_runs_period_uq" UNIQUE("book","period"),
	CONSTRAINT "depreciation_runs_period_ck" CHECK ("depreciation_runs"."period" ~ '^[0-9]{4}-(0[1-9]|1[0-2])$')
);
--> statement-breakpoint
CREATE TABLE "fiscal_years" (
	"id" uuid PRIMARY KEY NOT NULL,
	"start_on" date NOT NULL,
	"end_on" date NOT NULL,
	"status" "fiscal_year_status" DEFAULT 'open' NOT NULL,
	"closing_entry_id" uuid,
	"closed_at" timestamp with time zone,
	"closed_by" uuid,
	CONSTRAINT "fiscal_years_start_uq" UNIQUE("start_on"),
	CONSTRAINT "fiscal_years_ck" CHECK ("fiscal_years"."end_on" > "fiscal_years"."start_on"),
	CONSTRAINT "fiscal_years_closed_ck" CHECK (("fiscal_years"."status" = 'closed') = ("fiscal_years"."closed_at" is not null))
);
--> statement-breakpoint
CREATE TABLE "fixed_assets" (
	"id" uuid PRIMARY KEY NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"category" text NOT NULL,
	"branch_id" uuid NOT NULL,
	"acquired_on" date NOT NULL,
	"cost_paisa" bigint NOT NULL,
	"salvage_paisa" bigint DEFAULT 0 NOT NULL,
	"method" "depreciation_method" NOT NULL,
	"life_months" integer NOT NULL,
	"rate_bp" integer,
	"tax_method" "depreciation_method",
	"tax_rate_bp" integer,
	"tax_cost_cap_paisa" bigint,
	"asset_account_id" uuid NOT NULL,
	"status" "fixed_asset_status" DEFAULT 'active' NOT NULL,
	"disposed_on" date,
	"disposal_proceeds_paisa" bigint,
	"serial_no" text,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	CONSTRAINT "fixed_assets_code_uq" UNIQUE("code"),
	CONSTRAINT "fixed_assets_amounts_ck" CHECK ("fixed_assets"."cost_paisa" > 0 and "fixed_assets"."salvage_paisa" between 0 and "fixed_assets"."cost_paisa" and "fixed_assets"."life_months" between 1 and 1200),
	CONSTRAINT "fixed_assets_rate_ck" CHECK (("fixed_assets"."method" = 'reducing_balance') = ("fixed_assets"."rate_bp" is not null) and ("fixed_assets"."rate_bp" is null or "fixed_assets"."rate_bp" between 1 and 10000)),
	CONSTRAINT "fixed_assets_disposal_ck" CHECK (("fixed_assets"."status" = 'active') = ("fixed_assets"."disposed_on" is null))
);
--> statement-breakpoint
CREATE TABLE "landed_cost_lines" (
	"id" uuid PRIMARY KEY NOT NULL,
	"landed_cost_id" uuid NOT NULL,
	"goods_receipt_item_id" uuid NOT NULL,
	"amount_paisa" bigint NOT NULL,
	CONSTRAINT "landed_cost_lines_uq" UNIQUE("landed_cost_id","goods_receipt_item_id"),
	CONSTRAINT "landed_cost_lines_amount_ck" CHECK ("landed_cost_lines"."amount_paisa" >= 0)
);
--> statement-breakpoint
CREATE TABLE "landed_cost_weights" (
	"goods_receipt_item_id" uuid PRIMARY KEY NOT NULL,
	"weight_milli" bigint NOT NULL,
	CONSTRAINT "landed_cost_weights_ck" CHECK ("landed_cost_weights"."weight_milli" > 0)
);
--> statement-breakpoint
CREATE TABLE "landed_costs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"goods_receipt_id" uuid NOT NULL,
	"type" "landed_cost_type" NOT NULL,
	"basis" "landed_cost_basis" NOT NULL,
	"amount_paisa" bigint NOT NULL,
	"supplier_id" uuid,
	"reference" text,
	"journal_entry_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid NOT NULL,
	CONSTRAINT "landed_costs_amount_ck" CHECK ("landed_costs"."amount_paisa" > 0)
);
--> statement-breakpoint
CREATE TABLE "loan_schedule" (
	"id" uuid PRIMARY KEY NOT NULL,
	"loan_id" uuid NOT NULL,
	"installment_no" integer NOT NULL,
	"due_on" date NOT NULL,
	"principal_paisa" bigint NOT NULL,
	"interest_paisa" bigint NOT NULL,
	"paid_at" timestamp with time zone,
	"journal_entry_id" uuid,
	CONSTRAINT "loan_schedule_uq" UNIQUE("loan_id","installment_no"),
	CONSTRAINT "loan_schedule_ck" CHECK ("loan_schedule"."principal_paisa" >= 0 and "loan_schedule"."interest_paisa" >= 0)
);
--> statement-breakpoint
CREATE TABLE "loans" (
	"id" uuid PRIMARY KEY NOT NULL,
	"code" text NOT NULL,
	"type" "loan_type" NOT NULL,
	"lender" text NOT NULL,
	"branch_id" uuid,
	"principal_paisa" bigint NOT NULL,
	"rate_bp" integer NOT NULL,
	"start_on" date NOT NULL,
	"term_months" integer NOT NULL,
	"liability_account_id" uuid NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	CONSTRAINT "loans_code_uq" UNIQUE("code"),
	CONSTRAINT "loans_ck" CHECK ("loans"."principal_paisa" > 0 and "loans"."rate_bp" between 0 and 10000 and "loans"."term_months" between 1 and 600)
);
--> statement-breakpoint
CREATE TABLE "petty_cash_entries" (
	"id" uuid PRIMARY KEY NOT NULL,
	"float_id" uuid NOT NULL,
	"type" "petty_cash_entry_type" NOT NULL,
	"business_date" date NOT NULL,
	"amount_paisa" bigint NOT NULL,
	"account_id" uuid,
	"description" text NOT NULL,
	"receipt_file_id" uuid,
	"journal_entry_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid NOT NULL,
	CONSTRAINT "petty_cash_entries_amount_ck" CHECK ("petty_cash_entries"."amount_paisa" <> 0)
);
--> statement-breakpoint
CREATE TABLE "petty_cash_floats" (
	"id" uuid PRIMARY KEY NOT NULL,
	"branch_id" uuid NOT NULL,
	"cash_account_id" uuid NOT NULL,
	"imprest_paisa" bigint NOT NULL,
	"custodian_id" uuid,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "petty_cash_floats_account_uq" UNIQUE("cash_account_id"),
	CONSTRAINT "petty_cash_floats_ck" CHECK ("petty_cash_floats"."imprest_paisa" > 0)
);
--> statement-breakpoint
CREATE TABLE "withholding_rules" (
	"id" uuid PRIMARY KEY NOT NULL,
	"type" "withholding_type" NOT NULL,
	"name" text NOT NULL,
	"rate_bp" integer NOT NULL,
	"higher_rate_bp" integer,
	"applies_to" jsonb NOT NULL,
	"threshold_paisa" bigint DEFAULT 0 NOT NULL,
	"payable_account_id" uuid NOT NULL,
	"valid_from" date NOT NULL,
	"valid_to" date,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "withholding_rules_rate_ck" CHECK ("withholding_rules"."rate_bp" between 0 and 10000 and ("withholding_rules"."higher_rate_bp" is null or "withholding_rules"."higher_rate_bp" between "withholding_rules"."rate_bp" and 10000))
);
--> statement-breakpoint
CREATE TABLE "withholdings" (
	"id" uuid PRIMARY KEY NOT NULL,
	"type" "withholding_type" NOT NULL,
	"rule_id" uuid NOT NULL,
	"supplier_id" uuid NOT NULL,
	"supplier_payment_id" uuid,
	"branch_id" uuid NOT NULL,
	"business_date" date NOT NULL,
	"base_paisa" bigint NOT NULL,
	"rate_bp" integer NOT NULL,
	"amount_paisa" bigint NOT NULL,
	"certificate_no" text,
	"deposit_due_on" date NOT NULL,
	"deposited_on" date,
	"challan_no" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid NOT NULL,
	CONSTRAINT "withholdings_certificate_no_uq" UNIQUE("certificate_no"),
	CONSTRAINT "withholdings_ck" CHECK ("withholdings"."base_paisa" >= 0 and "withholdings"."amount_paisa" >= 0 and "withholdings"."rate_bp" between 0 and 10000)
);
--> statement-breakpoint
ALTER TABLE "journal_lines" ADD COLUMN "cost_centre_id" uuid;--> statement-breakpoint
ALTER TABLE "bank_statement_lines" ADD CONSTRAINT "bank_statement_lines_statement_id_bank_statements_id_fk" FOREIGN KEY ("statement_id") REFERENCES "public"."bank_statements"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "bank_statement_lines" ADD CONSTRAINT "bank_statement_lines_matched_by_users_id_fk" FOREIGN KEY ("matched_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "bank_statements" ADD CONSTRAINT "bank_statements_cash_account_id_cash_accounts_id_fk" FOREIGN KEY ("cash_account_id") REFERENCES "public"."cash_accounts"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "bank_statements" ADD CONSTRAINT "bank_statements_file_id_files_id_fk" FOREIGN KEY ("file_id") REFERENCES "public"."files"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "bank_statements" ADD CONSTRAINT "bank_statements_imported_by_users_id_fk" FOREIGN KEY ("imported_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "bank_statements" ADD CONSTRAINT "bank_statements_reconciled_by_users_id_fk" FOREIGN KEY ("reconciled_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "budgets" ADD CONSTRAINT "budgets_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "budgets" ADD CONSTRAINT "budgets_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "budgets" ADD CONSTRAINT "budgets_cost_centre_id_cost_centres_id_fk" FOREIGN KEY ("cost_centre_id") REFERENCES "public"."cost_centres"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "budgets" ADD CONSTRAINT "budgets_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "cost_centres" ADD CONSTRAINT "cost_centres_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "depreciation_lines" ADD CONSTRAINT "depreciation_lines_run_id_depreciation_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."depreciation_runs"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "depreciation_lines" ADD CONSTRAINT "depreciation_lines_asset_id_fixed_assets_id_fk" FOREIGN KEY ("asset_id") REFERENCES "public"."fixed_assets"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "depreciation_runs" ADD CONSTRAINT "depreciation_runs_journal_entry_id_journal_entries_id_fk" FOREIGN KEY ("journal_entry_id") REFERENCES "public"."journal_entries"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "depreciation_runs" ADD CONSTRAINT "depreciation_runs_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "fiscal_years" ADD CONSTRAINT "fiscal_years_closing_entry_id_journal_entries_id_fk" FOREIGN KEY ("closing_entry_id") REFERENCES "public"."journal_entries"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "fiscal_years" ADD CONSTRAINT "fiscal_years_closed_by_users_id_fk" FOREIGN KEY ("closed_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "fixed_assets" ADD CONSTRAINT "fixed_assets_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "fixed_assets" ADD CONSTRAINT "fixed_assets_asset_account_id_accounts_id_fk" FOREIGN KEY ("asset_account_id") REFERENCES "public"."accounts"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "fixed_assets" ADD CONSTRAINT "fixed_assets_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "fixed_assets" ADD CONSTRAINT "fixed_assets_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "landed_cost_lines" ADD CONSTRAINT "landed_cost_lines_landed_cost_id_landed_costs_id_fk" FOREIGN KEY ("landed_cost_id") REFERENCES "public"."landed_costs"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "landed_cost_lines" ADD CONSTRAINT "landed_cost_lines_goods_receipt_item_id_goods_receipt_items_id_fk" FOREIGN KEY ("goods_receipt_item_id") REFERENCES "public"."goods_receipt_items"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "landed_cost_weights" ADD CONSTRAINT "landed_cost_weights_goods_receipt_item_id_goods_receipt_items_id_fk" FOREIGN KEY ("goods_receipt_item_id") REFERENCES "public"."goods_receipt_items"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "landed_costs" ADD CONSTRAINT "landed_costs_goods_receipt_id_goods_receipts_id_fk" FOREIGN KEY ("goods_receipt_id") REFERENCES "public"."goods_receipts"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "landed_costs" ADD CONSTRAINT "landed_costs_supplier_id_suppliers_id_fk" FOREIGN KEY ("supplier_id") REFERENCES "public"."suppliers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "landed_costs" ADD CONSTRAINT "landed_costs_journal_entry_id_journal_entries_id_fk" FOREIGN KEY ("journal_entry_id") REFERENCES "public"."journal_entries"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "landed_costs" ADD CONSTRAINT "landed_costs_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "loan_schedule" ADD CONSTRAINT "loan_schedule_loan_id_loans_id_fk" FOREIGN KEY ("loan_id") REFERENCES "public"."loans"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "loan_schedule" ADD CONSTRAINT "loan_schedule_journal_entry_id_journal_entries_id_fk" FOREIGN KEY ("journal_entry_id") REFERENCES "public"."journal_entries"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "loans" ADD CONSTRAINT "loans_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "loans" ADD CONSTRAINT "loans_liability_account_id_accounts_id_fk" FOREIGN KEY ("liability_account_id") REFERENCES "public"."accounts"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "loans" ADD CONSTRAINT "loans_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "petty_cash_entries" ADD CONSTRAINT "petty_cash_entries_float_id_petty_cash_floats_id_fk" FOREIGN KEY ("float_id") REFERENCES "public"."petty_cash_floats"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "petty_cash_entries" ADD CONSTRAINT "petty_cash_entries_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "petty_cash_entries" ADD CONSTRAINT "petty_cash_entries_receipt_file_id_files_id_fk" FOREIGN KEY ("receipt_file_id") REFERENCES "public"."files"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "petty_cash_entries" ADD CONSTRAINT "petty_cash_entries_journal_entry_id_journal_entries_id_fk" FOREIGN KEY ("journal_entry_id") REFERENCES "public"."journal_entries"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "petty_cash_entries" ADD CONSTRAINT "petty_cash_entries_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "petty_cash_floats" ADD CONSTRAINT "petty_cash_floats_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "petty_cash_floats" ADD CONSTRAINT "petty_cash_floats_cash_account_id_cash_accounts_id_fk" FOREIGN KEY ("cash_account_id") REFERENCES "public"."cash_accounts"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "petty_cash_floats" ADD CONSTRAINT "petty_cash_floats_custodian_id_users_id_fk" FOREIGN KEY ("custodian_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "withholding_rules" ADD CONSTRAINT "withholding_rules_payable_account_id_accounts_id_fk" FOREIGN KEY ("payable_account_id") REFERENCES "public"."accounts"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "withholdings" ADD CONSTRAINT "withholdings_rule_id_withholding_rules_id_fk" FOREIGN KEY ("rule_id") REFERENCES "public"."withholding_rules"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "withholdings" ADD CONSTRAINT "withholdings_supplier_id_suppliers_id_fk" FOREIGN KEY ("supplier_id") REFERENCES "public"."suppliers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "withholdings" ADD CONSTRAINT "withholdings_supplier_payment_id_supplier_payments_id_fk" FOREIGN KEY ("supplier_payment_id") REFERENCES "public"."supplier_payments"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "withholdings" ADD CONSTRAINT "withholdings_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "withholdings" ADD CONSTRAINT "withholdings_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "bank_statement_lines_match_idx" ON "bank_statement_lines" USING btree ("matched_ref_type","matched_ref_id");--> statement-breakpoint
CREATE INDEX "bank_statement_lines_matched_by_idx" ON "bank_statement_lines" USING btree ("matched_by");--> statement-breakpoint
CREATE INDEX "bank_statements_account_idx" ON "bank_statements" USING btree ("cash_account_id","period_to");--> statement-breakpoint
CREATE INDEX "bank_statements_file_id_idx" ON "bank_statements" USING btree ("file_id");--> statement-breakpoint
CREATE INDEX "bank_statements_imported_by_idx" ON "bank_statements" USING btree ("imported_by");--> statement-breakpoint
CREATE INDEX "bank_statements_reconciled_by_idx" ON "bank_statements" USING btree ("reconciled_by");--> statement-breakpoint
CREATE UNIQUE INDEX "budgets_uq" ON "budgets" USING btree ("fiscal_year","month","account_id",coalesce("branch_id", '00000000-0000-0000-0000-000000000000'::uuid),coalesce("cost_centre_id", '00000000-0000-0000-0000-000000000000'::uuid));--> statement-breakpoint
CREATE INDEX "budgets_account_id_idx" ON "budgets" USING btree ("account_id");--> statement-breakpoint
CREATE INDEX "budgets_branch_id_idx" ON "budgets" USING btree ("branch_id");--> statement-breakpoint
CREATE INDEX "budgets_cost_centre_id_idx" ON "budgets" USING btree ("cost_centre_id");--> statement-breakpoint
CREATE INDEX "budgets_updated_by_idx" ON "budgets" USING btree ("updated_by");--> statement-breakpoint
CREATE INDEX "cost_centres_branch_id_idx" ON "cost_centres" USING btree ("branch_id");--> statement-breakpoint
CREATE INDEX "depreciation_lines_asset_idx" ON "depreciation_lines" USING btree ("asset_id");--> statement-breakpoint
CREATE INDEX "depreciation_runs_journal_entry_id_idx" ON "depreciation_runs" USING btree ("journal_entry_id");--> statement-breakpoint
CREATE INDEX "depreciation_runs_created_by_idx" ON "depreciation_runs" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "fiscal_years_closing_entry_id_idx" ON "fiscal_years" USING btree ("closing_entry_id");--> statement-breakpoint
CREATE INDEX "fiscal_years_closed_by_idx" ON "fiscal_years" USING btree ("closed_by");--> statement-breakpoint
CREATE INDEX "fixed_assets_branch_idx" ON "fixed_assets" USING btree ("branch_id","status");--> statement-breakpoint
CREATE INDEX "fixed_assets_asset_account_id_idx" ON "fixed_assets" USING btree ("asset_account_id");--> statement-breakpoint
CREATE INDEX "fixed_assets_created_by_idx" ON "fixed_assets" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "fixed_assets_updated_by_idx" ON "fixed_assets" USING btree ("updated_by");--> statement-breakpoint
CREATE INDEX "landed_cost_lines_goods_receipt_item_id_idx" ON "landed_cost_lines" USING btree ("goods_receipt_item_id");--> statement-breakpoint
CREATE INDEX "landed_costs_goods_receipt_idx" ON "landed_costs" USING btree ("goods_receipt_id");--> statement-breakpoint
CREATE INDEX "landed_costs_supplier_id_idx" ON "landed_costs" USING btree ("supplier_id");--> statement-breakpoint
CREATE INDEX "landed_costs_journal_entry_id_idx" ON "landed_costs" USING btree ("journal_entry_id");--> statement-breakpoint
CREATE INDEX "landed_costs_created_by_idx" ON "landed_costs" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "loan_schedule_due_idx" ON "loan_schedule" USING btree ("due_on");--> statement-breakpoint
CREATE INDEX "loan_schedule_journal_entry_id_idx" ON "loan_schedule" USING btree ("journal_entry_id");--> statement-breakpoint
CREATE INDEX "loans_branch_id_idx" ON "loans" USING btree ("branch_id");--> statement-breakpoint
CREATE INDEX "loans_liability_account_id_idx" ON "loans" USING btree ("liability_account_id");--> statement-breakpoint
CREATE INDEX "loans_created_by_idx" ON "loans" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "petty_cash_entries_float_idx" ON "petty_cash_entries" USING btree ("float_id","business_date");--> statement-breakpoint
CREATE INDEX "petty_cash_entries_account_id_idx" ON "petty_cash_entries" USING btree ("account_id");--> statement-breakpoint
CREATE INDEX "petty_cash_entries_receipt_file_id_idx" ON "petty_cash_entries" USING btree ("receipt_file_id");--> statement-breakpoint
CREATE INDEX "petty_cash_entries_journal_entry_id_idx" ON "petty_cash_entries" USING btree ("journal_entry_id");--> statement-breakpoint
CREATE INDEX "petty_cash_entries_created_by_idx" ON "petty_cash_entries" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "petty_cash_floats_branch_id_idx" ON "petty_cash_floats" USING btree ("branch_id");--> statement-breakpoint
CREATE INDEX "petty_cash_floats_custodian_id_idx" ON "petty_cash_floats" USING btree ("custodian_id");--> statement-breakpoint
CREATE INDEX "withholding_rules_type_idx" ON "withholding_rules" USING btree ("type","is_active");--> statement-breakpoint
CREATE INDEX "withholding_rules_payable_account_id_idx" ON "withholding_rules" USING btree ("payable_account_id");--> statement-breakpoint
CREATE INDEX "withholdings_supplier_idx" ON "withholdings" USING btree ("supplier_id","business_date");--> statement-breakpoint
CREATE INDEX "withholdings_due_idx" ON "withholdings" USING btree ("deposit_due_on");--> statement-breakpoint
CREATE INDEX "withholdings_rule_id_idx" ON "withholdings" USING btree ("rule_id");--> statement-breakpoint
CREATE INDEX "withholdings_supplier_payment_id_idx" ON "withholdings" USING btree ("supplier_payment_id");--> statement-breakpoint
CREATE INDEX "withholdings_branch_id_idx" ON "withholdings" USING btree ("branch_id");--> statement-breakpoint
CREATE INDEX "withholdings_created_by_idx" ON "withholdings" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "journal_lines_cost_centre_idx" ON "journal_lines" USING btree ("cost_centre_id","business_date");--> statement-breakpoint
ALTER TABLE "journal_lines" ADD CONSTRAINT "journal_lines_cost_centre_fk" FOREIGN KEY ("cost_centre_id") REFERENCES "public"."cost_centres"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
-- Posted finance documents and ledgers never change; corrections are new entries.
CREATE TRIGGER landed_costs_immutable BEFORE UPDATE OR DELETE ON landed_costs
  FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();--> statement-breakpoint
CREATE TRIGGER landed_cost_lines_immutable BEFORE UPDATE OR DELETE ON landed_cost_lines
  FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();--> statement-breakpoint
CREATE TRIGGER depreciation_runs_immutable BEFORE UPDATE OR DELETE ON depreciation_runs
  FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();--> statement-breakpoint
CREATE TRIGGER depreciation_lines_immutable BEFORE UPDATE OR DELETE ON depreciation_lines
  FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();--> statement-breakpoint
CREATE TRIGGER petty_cash_entries_append_only BEFORE UPDATE OR DELETE ON petty_cash_entries
  FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();
