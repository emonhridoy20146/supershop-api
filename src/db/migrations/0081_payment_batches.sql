CREATE TYPE "public"."payment_batch_line_status" AS ENUM('pending', 'sent', 'paid', 'returned');--> statement-breakpoint
CREATE TYPE "public"."payment_batch_status" AS ENUM('draft', 'approved', 'exported', 'settled', 'cancelled');--> statement-breakpoint
CREATE TYPE "public"."payment_rail" AS ENUM('beftn', 'rtgs', 'npsb');--> statement-breakpoint
CREATE TYPE "public"."payment_urgency" AS ENUM('normal', 'urgent');--> statement-breakpoint
ALTER TYPE "public"."document_type" ADD VALUE 'payment_batch';--> statement-breakpoint
CREATE TABLE "payment_batch_lines" (
	"id" uuid PRIMARY KEY NOT NULL,
	"batch_id" uuid NOT NULL,
	"line_no" integer NOT NULL,
	"reference" text NOT NULL,
	"supplier_id" uuid NOT NULL,
	"supplier_account_id" uuid NOT NULL,
	"amount_paisa" bigint NOT NULL,
	"urgency" "payment_urgency" NOT NULL,
	"rail" "payment_rail" NOT NULL,
	"status" "payment_batch_line_status" DEFAULT 'pending' NOT NULL,
	"supplier_payment_id" uuid NOT NULL,
	"goods_receipt_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"return_reason" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payment_batch_lines_reference_uq" UNIQUE("reference"),
	CONSTRAINT "payment_batch_lines_payment_uq" UNIQUE("supplier_payment_id"),
	CONSTRAINT "payment_batch_lines_uq" UNIQUE("batch_id","line_no"),
	CONSTRAINT "payment_batch_lines_amount_ck" CHECK ("payment_batch_lines"."amount_paisa" > 0)
);
--> statement-breakpoint
CREATE TABLE "payment_batches" (
	"id" uuid PRIMARY KEY NOT NULL,
	"number" text NOT NULL,
	"branch_id" uuid NOT NULL,
	"cash_account_id" uuid NOT NULL,
	"value_date" date NOT NULL,
	"status" "payment_batch_status" DEFAULT 'draft' NOT NULL,
	"note" text,
	"total_paisa" bigint NOT NULL,
	"file_format" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid NOT NULL,
	"approved_at" timestamp with time zone,
	"approved_by" uuid,
	"exported_at" timestamp with time zone,
	"exported_by" uuid,
	CONSTRAINT "payment_batches_number_uq" UNIQUE("number"),
	CONSTRAINT "payment_batches_total_ck" CHECK ("payment_batches"."total_paisa" > 0)
);
--> statement-breakpoint
ALTER TABLE "payment_batch_lines" ADD CONSTRAINT "payment_batch_lines_batch_id_payment_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."payment_batches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "payment_batch_lines" ADD CONSTRAINT "payment_batch_lines_supplier_id_suppliers_id_fk" FOREIGN KEY ("supplier_id") REFERENCES "public"."suppliers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "payment_batch_lines" ADD CONSTRAINT "payment_batch_lines_supplier_account_id_supplier_accounts_id_fk" FOREIGN KEY ("supplier_account_id") REFERENCES "public"."supplier_accounts"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "payment_batches" ADD CONSTRAINT "payment_batches_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "payment_batches" ADD CONSTRAINT "payment_batches_cash_account_id_cash_accounts_id_fk" FOREIGN KEY ("cash_account_id") REFERENCES "public"."cash_accounts"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "payment_batches" ADD CONSTRAINT "payment_batches_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "payment_batches" ADD CONSTRAINT "payment_batches_approved_by_users_id_fk" FOREIGN KEY ("approved_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "payment_batches" ADD CONSTRAINT "payment_batches_exported_by_users_id_fk" FOREIGN KEY ("exported_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "payment_batch_lines_supplier_id_idx" ON "payment_batch_lines" USING btree ("supplier_id");--> statement-breakpoint
CREATE INDEX "payment_batch_lines_supplier_account_id_idx" ON "payment_batch_lines" USING btree ("supplier_account_id");--> statement-breakpoint
CREATE INDEX "payment_batches_branch_status_idx" ON "payment_batches" USING btree ("branch_id","status");--> statement-breakpoint
CREATE INDEX "payment_batches_cash_account_id_idx" ON "payment_batches" USING btree ("cash_account_id");--> statement-breakpoint
CREATE INDEX "payment_batches_created_by_idx" ON "payment_batches" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "payment_batches_approved_by_idx" ON "payment_batches" USING btree ("approved_by");--> statement-breakpoint
CREATE INDEX "payment_batches_exported_by_idx" ON "payment_batches" USING btree ("exported_by");