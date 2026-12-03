CREATE TABLE "maternity_leaves" (
	"id" uuid PRIMARY KEY NOT NULL,
	"employee_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"notice_on" date NOT NULL,
	"expected_delivery_on" date NOT NULL,
	"delivered_on" date,
	"starts_on" date NOT NULL,
	"ends_on" date NOT NULL,
	"days" integer NOT NULL,
	"living_children" integer NOT NULL,
	"benefit_eligible" boolean NOT NULL,
	"ineligible_reason" text,
	"basis_wages_paisa" bigint NOT NULL,
	"basis_days_worked" integer NOT NULL,
	"basis_months" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"daily_rate_paisa" bigint NOT NULL,
	"benefit_paisa" bigint NOT NULL,
	"cancelled" boolean DEFAULT false NOT NULL,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "maternity_leaves_dates_ck" CHECK ("maternity_leaves"."ends_on" >= "maternity_leaves"."starts_on" and "maternity_leaves"."days" > 0)
);
--> statement-breakpoint
CREATE TABLE "salary_tax_deposits" (
	"id" uuid PRIMARY KEY NOT NULL,
	"period" text NOT NULL,
	"amount_paisa" bigint NOT NULL,
	"challan_no" text NOT NULL,
	"cash_account_id" uuid NOT NULL,
	"deposited_on" date NOT NULL,
	"journal_entry_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	CONSTRAINT "salary_tax_deposits_period_uq" UNIQUE("period"),
	CONSTRAINT "salary_tax_deposits_amount_ck" CHECK ("salary_tax_deposits"."amount_paisa" > 0)
);
--> statement-breakpoint
ALTER TABLE "employees" ADD COLUMN "tax_mode" text DEFAULT 'slab' NOT NULL;--> statement-breakpoint
ALTER TABLE "employees" ADD COLUMN "tax_fixed_monthly_paisa" bigint;--> statement-breakpoint
ALTER TABLE "employees" ADD COLUMN "tax_investment_paisa" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "maternity_leaves" ADD CONSTRAINT "maternity_leaves_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "maternity_leaves" ADD CONSTRAINT "maternity_leaves_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "maternity_leaves" ADD CONSTRAINT "maternity_leaves_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "salary_tax_deposits" ADD CONSTRAINT "salary_tax_deposits_cash_account_id_cash_accounts_id_fk" FOREIGN KEY ("cash_account_id") REFERENCES "public"."cash_accounts"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "salary_tax_deposits" ADD CONSTRAINT "salary_tax_deposits_journal_entry_id_journal_entries_id_fk" FOREIGN KEY ("journal_entry_id") REFERENCES "public"."journal_entries"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "salary_tax_deposits" ADD CONSTRAINT "salary_tax_deposits_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "maternity_leaves_employee_idx" ON "maternity_leaves" USING btree ("employee_id","starts_on");--> statement-breakpoint
CREATE INDEX "maternity_leaves_branch_id_idx" ON "maternity_leaves" USING btree ("branch_id");--> statement-breakpoint
CREATE INDEX "maternity_leaves_created_by_idx" ON "maternity_leaves" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "salary_tax_deposits_journal_entry_id_idx" ON "salary_tax_deposits" USING btree ("journal_entry_id");--> statement-breakpoint
CREATE INDEX "salary_tax_deposits_cash_account_id_idx" ON "salary_tax_deposits" USING btree ("cash_account_id");--> statement-breakpoint
CREATE INDEX "salary_tax_deposits_created_by_idx" ON "salary_tax_deposits" USING btree ("created_by");--> statement-breakpoint
ALTER TABLE "employees" ADD CONSTRAINT "employees_tax_mode_ck" CHECK ("employees"."tax_mode" in ('slab', 'fixed', 'none'));