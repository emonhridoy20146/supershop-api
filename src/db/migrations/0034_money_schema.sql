CREATE TYPE "public"."account_type" AS ENUM('asset', 'liability', 'equity', 'income', 'expense');--> statement-breakpoint
CREATE TYPE "public"."cash_account_type" AS ENUM('till', 'safe', 'bank', 'mfs');--> statement-breakpoint
CREATE TYPE "public"."cheque_direction" AS ENUM('issued', 'received');--> statement-breakpoint
CREATE TYPE "public"."cheque_party_type" AS ENUM('supplier', 'customer', 'other');--> statement-breakpoint
CREATE TYPE "public"."cheque_status" AS ENUM('pending', 'cleared', 'bounced', 'cancelled');--> statement-breakpoint
CREATE TYPE "public"."expense_kind" AS ENUM('expense', 'salary', 'staff_advance');--> statement-breakpoint
CREATE TYPE "public"."job_run_status" AS ENUM('running', 'succeeded', 'failed');--> statement-breakpoint
CREATE TYPE "public"."owner_transaction_type" AS ENUM('drawing', 'capital');--> statement-breakpoint
CREATE TYPE "public"."supplier_payment_method" AS ENUM('cash', 'bank', 'cheque', 'mfs');--> statement-breakpoint
ALTER TYPE "public"."document_type" ADD VALUE 'expense';--> statement-breakpoint
ALTER TYPE "public"."document_type" ADD VALUE 'cash_transfer';--> statement-breakpoint
ALTER TYPE "public"."document_type" ADD VALUE 'owner_transaction';--> statement-breakpoint
CREATE TABLE "account_transfers" (
	"id" uuid PRIMARY KEY NOT NULL,
	"number" text NOT NULL,
	"branch_id" uuid,
	"from_account_id" uuid NOT NULL,
	"to_account_id" uuid NOT NULL,
	"amount_paisa" bigint NOT NULL,
	"business_date" date NOT NULL,
	"reference" text,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	CONSTRAINT "account_transfers_number_uq" UNIQUE("number"),
	CONSTRAINT "account_transfers_amount_ck" CHECK ("account_transfers"."amount_paisa" > 0),
	CONSTRAINT "account_transfers_accounts_ck" CHECK ("account_transfers"."from_account_id" <> "account_transfers"."to_account_id")
);
--> statement-breakpoint
CREATE TABLE "accounts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"type" "account_type" NOT NULL,
	"parent_id" uuid,
	"system_key" text,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	CONSTRAINT "accounts_code_uq" UNIQUE("code"),
	CONSTRAINT "accounts_system_key_uq" UNIQUE("system_key"),
	CONSTRAINT "accounts_code_ck" CHECK ("accounts"."code" ~ '^[0-9]{3,8}$')
);
--> statement-breakpoint
CREATE TABLE "cash_accounts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"branch_id" uuid,
	"type" "cash_account_type" NOT NULL,
	"name" text NOT NULL,
	"account_no" text,
	"bank_name" text,
	"ledger_account_id" uuid NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_by" uuid
);
--> statement-breakpoint
CREATE TABLE "cheques" (
	"id" uuid PRIMARY KEY NOT NULL,
	"branch_id" uuid,
	"direction" "cheque_direction" NOT NULL,
	"party_type" "cheque_party_type" NOT NULL,
	"party_id" uuid,
	"party_name" text NOT NULL,
	"bank" text NOT NULL,
	"number" text NOT NULL,
	"amount_paisa" bigint NOT NULL,
	"issue_date" date NOT NULL,
	"due_date" date NOT NULL,
	"cash_account_id" uuid,
	"status" "cheque_status" DEFAULT 'pending' NOT NULL,
	"status_changed_at" timestamp with time zone,
	"status_note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	CONSTRAINT "cheques_direction_bank_number_uq" UNIQUE("direction","bank","number"),
	CONSTRAINT "cheques_amount_ck" CHECK ("cheques"."amount_paisa" > 0),
	CONSTRAINT "cheques_dates_ck" CHECK ("cheques"."due_date" >= "cheques"."issue_date")
);
--> statement-breakpoint
CREATE TABLE "expense_categories" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"account_id" uuid NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "expenses" (
	"id" uuid PRIMARY KEY NOT NULL,
	"number" text NOT NULL,
	"branch_id" uuid NOT NULL,
	"kind" "expense_kind" DEFAULT 'expense' NOT NULL,
	"category_id" uuid NOT NULL,
	"business_date" date NOT NULL,
	"amount_paisa" bigint NOT NULL,
	"cash_account_id" uuid NOT NULL,
	"payee" text,
	"staff_user_id" uuid,
	"note" text,
	"attachment_file_id" uuid,
	"recurring_id" uuid,
	"reversed_at" timestamp with time zone,
	"reversed_by" uuid,
	"reversal_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	CONSTRAINT "expenses_number_uq" UNIQUE("number"),
	CONSTRAINT "expenses_amount_ck" CHECK ("expenses"."amount_paisa" > 0),
	CONSTRAINT "expenses_staff_ck" CHECK ("expenses"."kind" = 'expense' or "expenses"."staff_user_id" is not null)
);
--> statement-breakpoint
CREATE TABLE "job_runs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"job" text NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"status" "job_run_status" DEFAULT 'running' NOT NULL,
	"attempt" integer DEFAULT 1 NOT NULL,
	"detail" jsonb
);
--> statement-breakpoint
CREATE TABLE "journal_entries" (
	"id" uuid PRIMARY KEY NOT NULL,
	"number" text NOT NULL,
	"business_date" date NOT NULL,
	"branch_id" uuid,
	"source_type" text NOT NULL,
	"source_id" uuid,
	"memo" text,
	"reversal_of_id" uuid,
	"posted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"posted_by" uuid,
	CONSTRAINT "journal_entries_number_uq" UNIQUE("number")
);
--> statement-breakpoint
CREATE TABLE "journal_lines" (
	"id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"journal_entry_id" uuid NOT NULL,
	"line_no" smallint NOT NULL,
	"account_id" uuid NOT NULL,
	"branch_id" uuid,
	"business_date" date NOT NULL,
	"debit_paisa" bigint DEFAULT 0 NOT NULL,
	"credit_paisa" bigint DEFAULT 0 NOT NULL,
	"memo" text,
	CONSTRAINT "journal_lines_id_created_at_pk" PRIMARY KEY("id","created_at"),
	CONSTRAINT "journal_lines_side_ck" CHECK ("debit_paisa" >= 0 and "credit_paisa" >= 0 and ("debit_paisa" = 0) <> ("credit_paisa" = 0))
) PARTITION BY RANGE ("created_at");
--> statement-breakpoint
CREATE TABLE "notification_reads" (
	"notification_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"read_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notification_reads_notification_id_user_id_pk" PRIMARY KEY("notification_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "notifications" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid,
	"role_key" text,
	"branch_id" uuid,
	"type" text NOT NULL,
	"title" text NOT NULL,
	"body" text,
	"link" text,
	"data" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notifications_audience_ck" CHECK (("notifications"."user_id" is null) <> ("notifications"."role_key" is null))
);
--> statement-breakpoint
CREATE TABLE "owner_transactions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"number" text NOT NULL,
	"branch_id" uuid,
	"type" "owner_transaction_type" NOT NULL,
	"cash_account_id" uuid NOT NULL,
	"amount_paisa" bigint NOT NULL,
	"business_date" date NOT NULL,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	CONSTRAINT "owner_transactions_number_uq" UNIQUE("number"),
	CONSTRAINT "owner_transactions_amount_ck" CHECK ("owner_transactions"."amount_paisa" > 0)
);
--> statement-breakpoint
CREATE TABLE "recurring_expenses" (
	"id" uuid PRIMARY KEY NOT NULL,
	"branch_id" uuid NOT NULL,
	"category_id" uuid NOT NULL,
	"amount_paisa" bigint NOT NULL,
	"day_of_month" smallint NOT NULL,
	"cash_account_id" uuid NOT NULL,
	"payee" text,
	"note" text,
	"is_active" boolean DEFAULT true NOT NULL,
	"last_generated_on" date,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	CONSTRAINT "recurring_expenses_amount_ck" CHECK ("recurring_expenses"."amount_paisa" > 0),
	CONSTRAINT "recurring_expenses_day_ck" CHECK ("recurring_expenses"."day_of_month" between 1 and 28)
);
--> statement-breakpoint
CREATE TABLE "supplier_payment_allocations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"supplier_payment_id" uuid NOT NULL,
	"goods_receipt_id" uuid NOT NULL,
	"amount_paisa" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "supplier_payment_allocations_uq" UNIQUE("supplier_payment_id","goods_receipt_id"),
	CONSTRAINT "supplier_payment_allocations_amount_ck" CHECK ("supplier_payment_allocations"."amount_paisa" > 0)
);
--> statement-breakpoint
CREATE TABLE "supplier_payments" (
	"id" uuid PRIMARY KEY NOT NULL,
	"number" text NOT NULL,
	"supplier_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"business_date" date NOT NULL,
	"method" "supplier_payment_method" NOT NULL,
	"cash_account_id" uuid NOT NULL,
	"amount_paisa" bigint NOT NULL,
	"unallocated_paisa" bigint DEFAULT 0 NOT NULL,
	"reference" text,
	"cheque_id" uuid,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	CONSTRAINT "supplier_payments_number_uq" UNIQUE("number"),
	CONSTRAINT "supplier_payments_amount_ck" CHECK ("supplier_payments"."amount_paisa" > 0 and "supplier_payments"."unallocated_paisa" between 0 and "supplier_payments"."amount_paisa"),
	CONSTRAINT "supplier_payments_cheque_ck" CHECK (("supplier_payments"."method" = 'cheque') = ("supplier_payments"."cheque_id" is not null))
);
--> statement-breakpoint
ALTER TABLE "account_transfers" ADD CONSTRAINT "account_transfers_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "account_transfers" ADD CONSTRAINT "account_transfers_from_account_id_cash_accounts_id_fk" FOREIGN KEY ("from_account_id") REFERENCES "public"."cash_accounts"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "account_transfers" ADD CONSTRAINT "account_transfers_to_account_id_cash_accounts_id_fk" FOREIGN KEY ("to_account_id") REFERENCES "public"."cash_accounts"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "account_transfers" ADD CONSTRAINT "account_transfers_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "accounts" ADD CONSTRAINT "accounts_parent_id_accounts_id_fk" FOREIGN KEY ("parent_id") REFERENCES "public"."accounts"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "accounts" ADD CONSTRAINT "accounts_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "accounts" ADD CONSTRAINT "accounts_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "cash_accounts" ADD CONSTRAINT "cash_accounts_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "cash_accounts" ADD CONSTRAINT "cash_accounts_ledger_account_id_accounts_id_fk" FOREIGN KEY ("ledger_account_id") REFERENCES "public"."accounts"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "cash_accounts" ADD CONSTRAINT "cash_accounts_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "cash_accounts" ADD CONSTRAINT "cash_accounts_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "cheques" ADD CONSTRAINT "cheques_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "cheques" ADD CONSTRAINT "cheques_cash_account_id_cash_accounts_id_fk" FOREIGN KEY ("cash_account_id") REFERENCES "public"."cash_accounts"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "cheques" ADD CONSTRAINT "cheques_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "cheques" ADD CONSTRAINT "cheques_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "expense_categories" ADD CONSTRAINT "expense_categories_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "expenses" ADD CONSTRAINT "expenses_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "expenses" ADD CONSTRAINT "expenses_category_id_expense_categories_id_fk" FOREIGN KEY ("category_id") REFERENCES "public"."expense_categories"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "expenses" ADD CONSTRAINT "expenses_cash_account_id_cash_accounts_id_fk" FOREIGN KEY ("cash_account_id") REFERENCES "public"."cash_accounts"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "expenses" ADD CONSTRAINT "expenses_staff_user_id_users_id_fk" FOREIGN KEY ("staff_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "expenses" ADD CONSTRAINT "expenses_attachment_file_id_files_id_fk" FOREIGN KEY ("attachment_file_id") REFERENCES "public"."files"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "expenses" ADD CONSTRAINT "expenses_recurring_id_recurring_expenses_id_fk" FOREIGN KEY ("recurring_id") REFERENCES "public"."recurring_expenses"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "expenses" ADD CONSTRAINT "expenses_reversed_by_users_id_fk" FOREIGN KEY ("reversed_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "expenses" ADD CONSTRAINT "expenses_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "journal_entries" ADD CONSTRAINT "journal_entries_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "journal_entries" ADD CONSTRAINT "journal_entries_reversal_of_id_journal_entries_id_fk" FOREIGN KEY ("reversal_of_id") REFERENCES "public"."journal_entries"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "journal_entries" ADD CONSTRAINT "journal_entries_posted_by_users_id_fk" FOREIGN KEY ("posted_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "journal_lines" ADD CONSTRAINT "journal_lines_journal_entry_id_journal_entries_id_fk" FOREIGN KEY ("journal_entry_id") REFERENCES "public"."journal_entries"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "journal_lines" ADD CONSTRAINT "journal_lines_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "journal_lines" ADD CONSTRAINT "journal_lines_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "notification_reads" ADD CONSTRAINT "notification_reads_notification_id_notifications_id_fk" FOREIGN KEY ("notification_id") REFERENCES "public"."notifications"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "notification_reads" ADD CONSTRAINT "notification_reads_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "owner_transactions" ADD CONSTRAINT "owner_transactions_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "owner_transactions" ADD CONSTRAINT "owner_transactions_cash_account_id_cash_accounts_id_fk" FOREIGN KEY ("cash_account_id") REFERENCES "public"."cash_accounts"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "owner_transactions" ADD CONSTRAINT "owner_transactions_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "recurring_expenses" ADD CONSTRAINT "recurring_expenses_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "recurring_expenses" ADD CONSTRAINT "recurring_expenses_category_id_expense_categories_id_fk" FOREIGN KEY ("category_id") REFERENCES "public"."expense_categories"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "recurring_expenses" ADD CONSTRAINT "recurring_expenses_cash_account_id_cash_accounts_id_fk" FOREIGN KEY ("cash_account_id") REFERENCES "public"."cash_accounts"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "recurring_expenses" ADD CONSTRAINT "recurring_expenses_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "recurring_expenses" ADD CONSTRAINT "recurring_expenses_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "supplier_payment_allocations" ADD CONSTRAINT "supplier_payment_allocations_supplier_payment_id_supplier_payments_id_fk" FOREIGN KEY ("supplier_payment_id") REFERENCES "public"."supplier_payments"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "supplier_payment_allocations" ADD CONSTRAINT "supplier_payment_allocations_goods_receipt_id_goods_receipts_id_fk" FOREIGN KEY ("goods_receipt_id") REFERENCES "public"."goods_receipts"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "supplier_payments" ADD CONSTRAINT "supplier_payments_supplier_id_suppliers_id_fk" FOREIGN KEY ("supplier_id") REFERENCES "public"."suppliers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "supplier_payments" ADD CONSTRAINT "supplier_payments_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "supplier_payments" ADD CONSTRAINT "supplier_payments_cash_account_id_cash_accounts_id_fk" FOREIGN KEY ("cash_account_id") REFERENCES "public"."cash_accounts"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "supplier_payments" ADD CONSTRAINT "supplier_payments_cheque_id_cheques_id_fk" FOREIGN KEY ("cheque_id") REFERENCES "public"."cheques"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "supplier_payments" ADD CONSTRAINT "supplier_payments_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "account_transfers_branch_idx" ON "account_transfers" USING btree ("branch_id","business_date");--> statement-breakpoint
CREATE INDEX "account_transfers_from_account_id_idx" ON "account_transfers" USING btree ("from_account_id");--> statement-breakpoint
CREATE INDEX "account_transfers_to_account_id_idx" ON "account_transfers" USING btree ("to_account_id");--> statement-breakpoint
CREATE INDEX "account_transfers_created_by_idx" ON "account_transfers" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "accounts_parent_id_idx" ON "accounts" USING btree ("parent_id");--> statement-breakpoint
CREATE INDEX "accounts_created_by_idx" ON "accounts" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "accounts_updated_by_idx" ON "accounts" USING btree ("updated_by");--> statement-breakpoint
CREATE UNIQUE INDEX "cash_accounts_branch_name_uq" ON "cash_accounts" USING btree (coalesce("branch_id", '00000000-0000-0000-0000-000000000000'::uuid),lower("name"));--> statement-breakpoint
CREATE INDEX "cash_accounts_ledger_account_id_idx" ON "cash_accounts" USING btree ("ledger_account_id");--> statement-breakpoint
CREATE INDEX "cash_accounts_created_by_idx" ON "cash_accounts" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "cash_accounts_updated_by_idx" ON "cash_accounts" USING btree ("updated_by");--> statement-breakpoint
CREATE INDEX "cheques_branch_idx" ON "cheques" USING btree ("branch_id","due_date");--> statement-breakpoint
CREATE INDEX "cheques_status_due_idx" ON "cheques" USING btree ("status","due_date");--> statement-breakpoint
CREATE INDEX "cheques_cash_account_id_idx" ON "cheques" USING btree ("cash_account_id");--> statement-breakpoint
CREATE INDEX "cheques_created_by_idx" ON "cheques" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "cheques_updated_by_idx" ON "cheques" USING btree ("updated_by");--> statement-breakpoint
CREATE UNIQUE INDEX "expense_categories_name_uq" ON "expense_categories" USING btree (lower("name"));--> statement-breakpoint
CREATE INDEX "expense_categories_account_id_idx" ON "expense_categories" USING btree ("account_id");--> statement-breakpoint
CREATE INDEX "expenses_branch_date_idx" ON "expenses" USING btree ("branch_id","business_date");--> statement-breakpoint
CREATE INDEX "expenses_category_id_idx" ON "expenses" USING btree ("category_id");--> statement-breakpoint
CREATE INDEX "expenses_cash_account_id_idx" ON "expenses" USING btree ("cash_account_id");--> statement-breakpoint
CREATE INDEX "expenses_staff_user_id_idx" ON "expenses" USING btree ("staff_user_id");--> statement-breakpoint
CREATE INDEX "expenses_attachment_file_id_idx" ON "expenses" USING btree ("attachment_file_id");--> statement-breakpoint
CREATE INDEX "expenses_recurring_id_idx" ON "expenses" USING btree ("recurring_id");--> statement-breakpoint
CREATE INDEX "expenses_reversed_by_idx" ON "expenses" USING btree ("reversed_by");--> statement-breakpoint
CREATE INDEX "expenses_created_by_idx" ON "expenses" USING btree ("created_by");--> statement-breakpoint
CREATE UNIQUE INDEX "expenses_recurring_date_uq" ON "expenses" USING btree ("recurring_id","business_date") WHERE "expenses"."recurring_id" is not null;--> statement-breakpoint
CREATE INDEX "job_runs_job_idx" ON "job_runs" USING btree ("job","started_at");--> statement-breakpoint
CREATE UNIQUE INDEX "journal_entries_source_uq" ON "journal_entries" USING btree ("source_type","source_id") WHERE "journal_entries"."source_id" is not null and "journal_entries"."reversal_of_id" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "journal_entries_reversal_uq" ON "journal_entries" USING btree ("reversal_of_id") WHERE "journal_entries"."reversal_of_id" is not null;--> statement-breakpoint
CREATE INDEX "journal_entries_branch_date_idx" ON "journal_entries" USING btree ("branch_id","business_date");--> statement-breakpoint
CREATE INDEX "journal_entries_posted_by_idx" ON "journal_entries" USING btree ("posted_by");--> statement-breakpoint
CREATE INDEX "journal_lines_entry_idx" ON "journal_lines" USING btree ("journal_entry_id");--> statement-breakpoint
CREATE INDEX "journal_lines_account_date_idx" ON "journal_lines" USING btree ("account_id","business_date");--> statement-breakpoint
CREATE INDEX "journal_lines_branch_date_idx" ON "journal_lines" USING btree ("branch_id","business_date");--> statement-breakpoint
CREATE INDEX "notification_reads_user_id_idx" ON "notification_reads" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "notifications_user_idx" ON "notifications" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "notifications_role_idx" ON "notifications" USING btree ("role_key","branch_id","created_at");--> statement-breakpoint
CREATE INDEX "notifications_branch_id_idx" ON "notifications" USING btree ("branch_id");--> statement-breakpoint
CREATE INDEX "owner_transactions_branch_idx" ON "owner_transactions" USING btree ("branch_id","business_date");--> statement-breakpoint
CREATE INDEX "owner_transactions_cash_account_id_idx" ON "owner_transactions" USING btree ("cash_account_id");--> statement-breakpoint
CREATE INDEX "owner_transactions_created_by_idx" ON "owner_transactions" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "recurring_expenses_branch_id_idx" ON "recurring_expenses" USING btree ("branch_id");--> statement-breakpoint
CREATE INDEX "recurring_expenses_category_id_idx" ON "recurring_expenses" USING btree ("category_id");--> statement-breakpoint
CREATE INDEX "recurring_expenses_cash_account_id_idx" ON "recurring_expenses" USING btree ("cash_account_id");--> statement-breakpoint
CREATE INDEX "recurring_expenses_created_by_idx" ON "recurring_expenses" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "recurring_expenses_updated_by_idx" ON "recurring_expenses" USING btree ("updated_by");--> statement-breakpoint
CREATE INDEX "supplier_payment_allocations_receipt_idx" ON "supplier_payment_allocations" USING btree ("goods_receipt_id");--> statement-breakpoint
CREATE INDEX "supplier_payments_supplier_idx" ON "supplier_payments" USING btree ("supplier_id","business_date");--> statement-breakpoint
CREATE INDEX "supplier_payments_branch_idx" ON "supplier_payments" USING btree ("branch_id","business_date");--> statement-breakpoint
CREATE INDEX "supplier_payments_cash_account_id_idx" ON "supplier_payments" USING btree ("cash_account_id");--> statement-breakpoint
CREATE INDEX "supplier_payments_cheque_id_idx" ON "supplier_payments" USING btree ("cheque_id");--> statement-breakpoint
CREATE INDEX "supplier_payments_created_by_idx" ON "supplier_payments" USING btree ("created_by");
--> statement-breakpoint

-- Money is posted, never edited (docs/03-database.md §1, rules 9–10).
-- Journal lines are append-only (SS001), TRUNCATE included.
CREATE TRIGGER journal_lines_append_only BEFORE UPDATE OR DELETE ON journal_lines
  FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();
--> statement-breakpoint
CREATE TRIGGER journal_lines_no_truncate BEFORE TRUNCATE ON journal_lines
  FOR EACH STATEMENT EXECUTE FUNCTION reject_ledger_mutation();
--> statement-breakpoint
-- Posted documents keep every column (SS003); an expense may only be marked reversed.
CREATE TRIGGER journal_entries_immutable BEFORE UPDATE ON journal_entries
  FOR EACH ROW EXECUTE FUNCTION reject_immutable_update();
--> statement-breakpoint
CREATE TRIGGER journal_entries_no_delete BEFORE DELETE ON journal_entries
  FOR EACH ROW EXECUTE FUNCTION reject_posted_delete();
--> statement-breakpoint
CREATE TRIGGER account_transfers_immutable BEFORE UPDATE ON account_transfers
  FOR EACH ROW EXECUTE FUNCTION reject_immutable_update();
--> statement-breakpoint
CREATE TRIGGER account_transfers_no_delete BEFORE DELETE ON account_transfers
  FOR EACH ROW EXECUTE FUNCTION reject_posted_delete();
--> statement-breakpoint
CREATE TRIGGER owner_transactions_immutable BEFORE UPDATE ON owner_transactions
  FOR EACH ROW EXECUTE FUNCTION reject_immutable_update();
--> statement-breakpoint
CREATE TRIGGER owner_transactions_no_delete BEFORE DELETE ON owner_transactions
  FOR EACH ROW EXECUTE FUNCTION reject_posted_delete();
--> statement-breakpoint
CREATE TRIGGER expenses_immutable BEFORE UPDATE ON expenses
  FOR EACH ROW EXECUTE FUNCTION reject_immutable_update('reversed_at', 'reversed_by', 'reversal_reason');
--> statement-breakpoint
CREATE TRIGGER expenses_no_delete BEFORE DELETE ON expenses
  FOR EACH ROW EXECUTE FUNCTION reject_posted_delete();
--> statement-breakpoint
CREATE TRIGGER supplier_payments_immutable BEFORE UPDATE ON supplier_payments
  FOR EACH ROW EXECUTE FUNCTION reject_immutable_update('unallocated_paisa');
--> statement-breakpoint
CREATE TRIGGER supplier_payments_no_delete BEFORE DELETE ON supplier_payments
  FOR EACH ROW EXECUTE FUNCTION reject_posted_delete();
--> statement-breakpoint
CREATE TRIGGER supplier_payment_allocations_append_only BEFORE UPDATE OR DELETE ON supplier_payment_allocations
  FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();
--> statement-breakpoint

-- Every journal entry balances (docs/03-database.md §3.4): checked when the transaction commits,
-- after all of its lines are in.
CREATE OR REPLACE FUNCTION check_journal_balanced() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  debits bigint;
  credits bigint;
BEGIN
  SELECT coalesce(sum(debit_paisa), 0), coalesce(sum(credit_paisa), 0)
    INTO debits, credits
    FROM journal_lines
    WHERE journal_entry_id = NEW.journal_entry_id;
  IF debits <> credits OR debits = 0 THEN
    RAISE EXCEPTION 'journal entry % does not balance (debit %, credit %)',
      NEW.journal_entry_id, debits, credits
      USING ERRCODE = 'SS004';
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER journal_lines_balanced AFTER INSERT ON journal_lines
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION check_journal_balanced();
