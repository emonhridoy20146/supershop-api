ALTER TYPE "public"."document_type" ADD VALUE 'credit_month_invoice';--> statement-breakpoint
CREATE TABLE "credit_month_invoice_sales" (
	"id" uuid PRIMARY KEY NOT NULL,
	"invoice_id" uuid NOT NULL,
	"sale_id" uuid NOT NULL,
	"sale_sold_at" timestamp with time zone NOT NULL,
	"invoice_no" text NOT NULL,
	"business_date" date NOT NULL,
	"branch_id" uuid NOT NULL,
	"net_paisa" bigint NOT NULL,
	"vat_paisa" bigint NOT NULL,
	"total_paisa" bigint NOT NULL,
	"credit_paisa" bigint NOT NULL,
	CONSTRAINT "credit_month_invoice_sales_uq" UNIQUE("invoice_id","sale_id")
);
--> statement-breakpoint
CREATE TABLE "credit_month_invoices" (
	"id" uuid PRIMARY KEY NOT NULL,
	"customer_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"period" text NOT NULL,
	"number" text NOT NULL,
	"from_date" date NOT NULL,
	"to_date" date NOT NULL,
	"issued_on" date NOT NULL,
	"due_date" date NOT NULL,
	"account_type" "credit_account_type" NOT NULL,
	"net_paisa" bigint NOT NULL,
	"vat_paisa" bigint NOT NULL,
	"total_paisa" bigint NOT NULL,
	"credit_paisa" bigint NOT NULL,
	"opening_balance_paisa" bigint NOT NULL,
	"sales_paisa" bigint NOT NULL,
	"returns_paisa" bigint NOT NULL,
	"payments_paisa" bigint NOT NULL,
	"other_paisa" bigint NOT NULL,
	"closing_balance_paisa" bigint NOT NULL,
	"vat_by_rate" jsonb NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "credit_month_invoices_period_uq" UNIQUE("customer_id","period"),
	CONSTRAINT "credit_month_invoices_number_uq" UNIQUE("number"),
	CONSTRAINT "credit_month_invoices_period_ck" CHECK ("credit_month_invoices"."period" ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
	CONSTRAINT "credit_month_invoices_amounts_ck" CHECK ("credit_month_invoices"."net_paisa" >= 0 and "credit_month_invoices"."vat_paisa" >= 0 and "credit_month_invoices"."total_paisa" >= 0 and "credit_month_invoices"."credit_paisa" > 0)
);
--> statement-breakpoint
ALTER TABLE "credit_month_invoice_sales" ADD CONSTRAINT "credit_month_invoice_sales_invoice_id_credit_month_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."credit_month_invoices"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "credit_month_invoice_sales" ADD CONSTRAINT "credit_month_invoice_sales_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "credit_month_invoice_sales" ADD CONSTRAINT "credit_month_invoice_sales_sale_fk" FOREIGN KEY ("sale_id","sale_sold_at") REFERENCES "public"."sales"("id","sold_at") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "credit_month_invoices" ADD CONSTRAINT "credit_month_invoices_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "credit_month_invoices" ADD CONSTRAINT "credit_month_invoices_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "credit_month_invoices" ADD CONSTRAINT "credit_month_invoices_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "credit_month_invoice_sales_sale_idx" ON "credit_month_invoice_sales" USING btree ("sale_id");--> statement-breakpoint
CREATE INDEX "credit_month_invoice_sales_branch_id_idx" ON "credit_month_invoice_sales" USING btree ("branch_id");--> statement-breakpoint
CREATE INDEX "credit_month_invoices_branch_id_idx" ON "credit_month_invoices" USING btree ("branch_id");--> statement-breakpoint
CREATE INDEX "credit_month_invoices_created_by_idx" ON "credit_month_invoices" USING btree ("created_by");
--> statement-breakpoint
CREATE TRIGGER "credit_month_invoices_append_only" BEFORE UPDATE OR DELETE ON "credit_month_invoices" FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();
--> statement-breakpoint
CREATE TRIGGER "credit_month_invoice_sales_append_only" BEFORE UPDATE OR DELETE ON "credit_month_invoice_sales" FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();
