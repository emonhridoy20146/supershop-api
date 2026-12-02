CREATE TYPE "public"."stock_ownership" AS ENUM('own', 'consignment');--> statement-breakpoint
CREATE TYPE "public"."po_supplier_response" AS ENUM('confirmed', 'declined', 'changes_proposed');--> statement-breakpoint
CREATE TYPE "public"."asn_status" AS ENUM('submitted', 'received', 'cancelled');--> statement-breakpoint
CREATE TYPE "public"."requisition_status" AS ENUM('draft', 'submitted', 'approved', 'rejected', 'ordered', 'cancelled');--> statement-breakpoint
CREATE TYPE "public"."rfq_status" AS ENUM('draft', 'sent', 'closed', 'awarded', 'cancelled');--> statement-breakpoint
CREATE TYPE "public"."supplier_claim_status" AS ENUM('raised', 'accepted', 'rejected', 'settled');--> statement-breakpoint
CREATE TYPE "public"."supplier_claim_type" AS ENUM('damage', 'expiry', 'short_supply', 'price_difference', 'other');--> statement-breakpoint
CREATE TYPE "public"."supplier_document_type" AS ENUM('trade_licence', 'bin_certificate', 'tin_certificate', 'bsti_certificate', 'agreement', 'other');--> statement-breakpoint
CREATE TYPE "public"."supplier_price_list_status" AS ENUM('draft', 'submitted', 'approved', 'rejected');--> statement-breakpoint
CREATE TYPE "public"."supplier_term_type" AS ENUM('base_discount', 'volume_rebate', 'listing_fee', 'promo_fund', 'payment_discount', 'display_fee');--> statement-breakpoint
CREATE TABLE "asn_items" (
	"id" uuid PRIMARY KEY NOT NULL,
	"asn_id" uuid NOT NULL,
	"line_no" smallint NOT NULL,
	"variant_id" uuid NOT NULL,
	"qty_milli" bigint NOT NULL,
	"batch_no" text,
	"expiry_date" date,
	CONSTRAINT "asn_items_line_uq" UNIQUE("asn_id","line_no"),
	CONSTRAINT "asn_items_qty_ck" CHECK ("asn_items"."qty_milli" > 0)
);
--> statement-breakpoint
CREATE TABLE "asns" (
	"id" uuid PRIMARY KEY NOT NULL,
	"number" text NOT NULL,
	"supplier_id" uuid NOT NULL,
	"purchase_order_id" uuid NOT NULL,
	"expected_at" timestamp with time zone,
	"vehicle_no" text,
	"note" text,
	"status" "asn_status" DEFAULT 'submitted' NOT NULL,
	"goods_receipt_id" uuid,
	"submitted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"submitted_by" uuid,
	CONSTRAINT "asns_number_uq" UNIQUE("number")
);
--> statement-breakpoint
CREATE TABLE "consignment_settlement_items" (
	"id" uuid PRIMARY KEY NOT NULL,
	"settlement_id" uuid NOT NULL,
	"variant_id" uuid NOT NULL,
	"sold_milli" bigint NOT NULL,
	"cost_paisa" bigint NOT NULL,
	"amount_paisa" bigint NOT NULL,
	CONSTRAINT "consignment_settlement_items_uq" UNIQUE("settlement_id","variant_id"),
	CONSTRAINT "consignment_settlement_items_ck" CHECK ("consignment_settlement_items"."sold_milli" >= 0 and "consignment_settlement_items"."cost_paisa" >= 0 and "consignment_settlement_items"."amount_paisa" >= 0)
);
--> statement-breakpoint
CREATE TABLE "consignment_settlements" (
	"id" uuid PRIMARY KEY NOT NULL,
	"number" text NOT NULL,
	"supplier_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"period_from" date NOT NULL,
	"period_to" date NOT NULL,
	"amount_paisa" bigint NOT NULL,
	"journal_entry_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid NOT NULL,
	CONSTRAINT "consignment_settlements_number_uq" UNIQUE("number"),
	CONSTRAINT "consignment_settlements_period_uq" UNIQUE("supplier_id","branch_id","period_from","period_to"),
	CONSTRAINT "consignment_settlements_ck" CHECK ("consignment_settlements"."amount_paisa" >= 0 and "consignment_settlements"."period_to" >= "consignment_settlements"."period_from")
);
--> statement-breakpoint
CREATE TABLE "debit_notes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"number" text NOT NULL,
	"supplier_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"reason" text NOT NULL,
	"amount_paisa" bigint NOT NULL,
	"claim_id" uuid,
	"rebate_accrual_id" uuid,
	"business_date" date NOT NULL,
	"journal_entry_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid NOT NULL,
	CONSTRAINT "debit_notes_number_uq" UNIQUE("number"),
	CONSTRAINT "debit_notes_amount_ck" CHECK ("debit_notes"."amount_paisa" > 0)
);
--> statement-breakpoint
CREATE TABLE "quotation_items" (
	"id" uuid PRIMARY KEY NOT NULL,
	"quotation_id" uuid NOT NULL,
	"rfq_item_id" uuid NOT NULL,
	"cost_paisa" bigint NOT NULL,
	"lead_days" integer,
	"awarded" boolean DEFAULT false NOT NULL,
	CONSTRAINT "quotation_items_uq" UNIQUE("quotation_id","rfq_item_id"),
	CONSTRAINT "quotation_items_ck" CHECK ("quotation_items"."cost_paisa" >= 0 and ("quotation_items"."lead_days" is null or "quotation_items"."lead_days" between 0 and 365))
);
--> statement-breakpoint
CREATE TABLE "quotations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"rfq_id" uuid NOT NULL,
	"supplier_id" uuid NOT NULL,
	"valid_until" date,
	"note" text,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"entered_by" uuid,
	CONSTRAINT "quotations_rfq_supplier_uq" UNIQUE("rfq_id","supplier_id")
);
--> statement-breakpoint
CREATE TABLE "rebate_accruals" (
	"id" uuid PRIMARY KEY NOT NULL,
	"supplier_id" uuid NOT NULL,
	"term_id" uuid NOT NULL,
	"period_from" date NOT NULL,
	"period_to" date NOT NULL,
	"basis_paisa" bigint NOT NULL,
	"amount_paisa" bigint NOT NULL,
	"settled_paisa" bigint DEFAULT 0 NOT NULL,
	"journal_entry_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "rebate_accruals_period_uq" UNIQUE("term_id","period_from","period_to"),
	CONSTRAINT "rebate_accruals_amounts_ck" CHECK ("rebate_accruals"."basis_paisa" >= 0 and "rebate_accruals"."amount_paisa" >= 0 and "rebate_accruals"."settled_paisa" between 0 and "rebate_accruals"."amount_paisa" and "rebate_accruals"."period_to" >= "rebate_accruals"."period_from")
);
--> statement-breakpoint
CREATE TABLE "requisition_items" (
	"id" uuid PRIMARY KEY NOT NULL,
	"requisition_id" uuid NOT NULL,
	"line_no" smallint NOT NULL,
	"variant_id" uuid NOT NULL,
	"qty_milli" bigint NOT NULL,
	"approved_milli" bigint,
	"purchase_order_id" uuid,
	"note" text,
	CONSTRAINT "requisition_items_line_uq" UNIQUE("requisition_id","line_no"),
	CONSTRAINT "requisition_items_qty_ck" CHECK ("requisition_items"."qty_milli" > 0 and ("requisition_items"."approved_milli" is null or "requisition_items"."approved_milli" >= 0))
);
--> statement-breakpoint
CREATE TABLE "requisitions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"number" text,
	"branch_id" uuid NOT NULL,
	"status" "requisition_status" DEFAULT 'draft' NOT NULL,
	"needed_by" date,
	"note" text,
	"requested_by" uuid NOT NULL,
	"submitted_at" timestamp with time zone,
	"decided_at" timestamp with time zone,
	"decided_by" uuid,
	"decision_note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "requisitions_number_uq" UNIQUE("number")
);
--> statement-breakpoint
CREATE TABLE "rfq_items" (
	"id" uuid PRIMARY KEY NOT NULL,
	"rfq_id" uuid NOT NULL,
	"line_no" smallint NOT NULL,
	"variant_id" uuid NOT NULL,
	"qty_milli" bigint NOT NULL,
	CONSTRAINT "rfq_items_line_uq" UNIQUE("rfq_id","line_no"),
	CONSTRAINT "rfq_items_qty_ck" CHECK ("rfq_items"."qty_milli" > 0)
);
--> statement-breakpoint
CREATE TABLE "rfq_suppliers" (
	"id" uuid PRIMARY KEY NOT NULL,
	"rfq_id" uuid NOT NULL,
	"supplier_id" uuid NOT NULL,
	"invited_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "rfq_suppliers_uq" UNIQUE("rfq_id","supplier_id")
);
--> statement-breakpoint
CREATE TABLE "rfqs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"number" text NOT NULL,
	"branch_id" uuid NOT NULL,
	"status" "rfq_status" DEFAULT 'draft' NOT NULL,
	"deadline" timestamp with time zone,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"awarded_at" timestamp with time zone,
	"awarded_by" uuid,
	CONSTRAINT "rfqs_number_uq" UNIQUE("number")
);
--> statement-breakpoint
CREATE TABLE "supplier_claims" (
	"id" uuid PRIMARY KEY NOT NULL,
	"number" text NOT NULL,
	"supplier_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"type" "supplier_claim_type" NOT NULL,
	"ref_type" text,
	"ref_id" uuid,
	"amount_paisa" bigint NOT NULL,
	"accepted_paisa" bigint,
	"status" "supplier_claim_status" DEFAULT 'raised' NOT NULL,
	"description" text NOT NULL,
	"raised_at" timestamp with time zone DEFAULT now() NOT NULL,
	"raised_by" uuid NOT NULL,
	"decided_at" timestamp with time zone,
	"decided_by" uuid,
	"settled_at" timestamp with time zone,
	"settled_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "supplier_claims_number_uq" UNIQUE("number"),
	CONSTRAINT "supplier_claims_amounts_ck" CHECK ("supplier_claims"."amount_paisa" > 0 and ("supplier_claims"."accepted_paisa" is null or "supplier_claims"."accepted_paisa" between 0 and "supplier_claims"."amount_paisa"))
);
--> statement-breakpoint
CREATE TABLE "supplier_documents" (
	"id" uuid PRIMARY KEY NOT NULL,
	"supplier_id" uuid NOT NULL,
	"type" "supplier_document_type" NOT NULL,
	"title" text NOT NULL,
	"file_id" uuid NOT NULL,
	"issued_on" date,
	"expires_on" date,
	"uploaded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"uploaded_by" uuid,
	"is_active" boolean DEFAULT true NOT NULL
);
--> statement-breakpoint
CREATE TABLE "supplier_price_list_items" (
	"id" uuid PRIMARY KEY NOT NULL,
	"price_list_id" uuid NOT NULL,
	"variant_id" uuid NOT NULL,
	"cost_paisa" bigint NOT NULL,
	"previous_cost_paisa" bigint,
	CONSTRAINT "supplier_price_list_items_uq" UNIQUE("price_list_id","variant_id"),
	CONSTRAINT "supplier_price_list_items_cost_ck" CHECK ("supplier_price_list_items"."cost_paisa" >= 0)
);
--> statement-breakpoint
CREATE TABLE "supplier_price_lists" (
	"id" uuid PRIMARY KEY NOT NULL,
	"supplier_id" uuid NOT NULL,
	"effective_from" date NOT NULL,
	"status" "supplier_price_list_status" DEFAULT 'draft' NOT NULL,
	"note" text,
	"file_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"decided_at" timestamp with time zone,
	"decided_by" uuid,
	"decision_note" text
);
--> statement-breakpoint
CREATE TABLE "supplier_terms" (
	"id" uuid PRIMARY KEY NOT NULL,
	"supplier_id" uuid NOT NULL,
	"type" "supplier_term_type" NOT NULL,
	"name" text NOT NULL,
	"config" jsonb NOT NULL,
	"valid_from" date NOT NULL,
	"valid_to" date,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	CONSTRAINT "supplier_terms_dates_ck" CHECK ("supplier_terms"."valid_to" is null or "supplier_terms"."valid_to" >= "supplier_terms"."valid_from")
);
--> statement-breakpoint
ALTER TABLE "stock_batches" ADD COLUMN "ownership" "stock_ownership" DEFAULT 'own' NOT NULL;--> statement-breakpoint
ALTER TABLE "stock_batches" ADD COLUMN "consignment_supplier_id" uuid;--> statement-breakpoint
ALTER TABLE "purchase_orders" ADD COLUMN "supplier_response" "po_supplier_response";--> statement-breakpoint
ALTER TABLE "purchase_orders" ADD COLUMN "supplier_response_note" text;--> statement-breakpoint
ALTER TABLE "purchase_orders" ADD COLUMN "supplier_responded_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "purchase_orders" ADD COLUMN "supplier_responded_by" uuid;--> statement-breakpoint
ALTER TABLE "suppliers" ADD COLUMN "is_consignment" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "asn_items" ADD CONSTRAINT "asn_items_asn_id_asns_id_fk" FOREIGN KEY ("asn_id") REFERENCES "public"."asns"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "asn_items" ADD CONSTRAINT "asn_items_variant_id_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "public"."variants"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "asns" ADD CONSTRAINT "asns_supplier_id_suppliers_id_fk" FOREIGN KEY ("supplier_id") REFERENCES "public"."suppliers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "asns" ADD CONSTRAINT "asns_purchase_order_id_purchase_orders_id_fk" FOREIGN KEY ("purchase_order_id") REFERENCES "public"."purchase_orders"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "asns" ADD CONSTRAINT "asns_goods_receipt_id_goods_receipts_id_fk" FOREIGN KEY ("goods_receipt_id") REFERENCES "public"."goods_receipts"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "asns" ADD CONSTRAINT "asns_submitted_by_users_id_fk" FOREIGN KEY ("submitted_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "consignment_settlement_items" ADD CONSTRAINT "consignment_settlement_items_settlement_id_consignment_settlements_id_fk" FOREIGN KEY ("settlement_id") REFERENCES "public"."consignment_settlements"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "consignment_settlement_items" ADD CONSTRAINT "consignment_settlement_items_variant_id_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "public"."variants"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "consignment_settlements" ADD CONSTRAINT "consignment_settlements_supplier_id_suppliers_id_fk" FOREIGN KEY ("supplier_id") REFERENCES "public"."suppliers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "consignment_settlements" ADD CONSTRAINT "consignment_settlements_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "consignment_settlements" ADD CONSTRAINT "consignment_settlements_journal_entry_id_journal_entries_id_fk" FOREIGN KEY ("journal_entry_id") REFERENCES "public"."journal_entries"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "consignment_settlements" ADD CONSTRAINT "consignment_settlements_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "debit_notes" ADD CONSTRAINT "debit_notes_supplier_id_suppliers_id_fk" FOREIGN KEY ("supplier_id") REFERENCES "public"."suppliers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "debit_notes" ADD CONSTRAINT "debit_notes_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "debit_notes" ADD CONSTRAINT "debit_notes_claim_id_supplier_claims_id_fk" FOREIGN KEY ("claim_id") REFERENCES "public"."supplier_claims"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "debit_notes" ADD CONSTRAINT "debit_notes_rebate_accrual_id_rebate_accruals_id_fk" FOREIGN KEY ("rebate_accrual_id") REFERENCES "public"."rebate_accruals"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "debit_notes" ADD CONSTRAINT "debit_notes_journal_entry_id_journal_entries_id_fk" FOREIGN KEY ("journal_entry_id") REFERENCES "public"."journal_entries"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "debit_notes" ADD CONSTRAINT "debit_notes_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "quotation_items" ADD CONSTRAINT "quotation_items_quotation_id_quotations_id_fk" FOREIGN KEY ("quotation_id") REFERENCES "public"."quotations"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "quotation_items" ADD CONSTRAINT "quotation_items_rfq_item_id_rfq_items_id_fk" FOREIGN KEY ("rfq_item_id") REFERENCES "public"."rfq_items"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "quotations" ADD CONSTRAINT "quotations_rfq_id_rfqs_id_fk" FOREIGN KEY ("rfq_id") REFERENCES "public"."rfqs"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "quotations" ADD CONSTRAINT "quotations_supplier_id_suppliers_id_fk" FOREIGN KEY ("supplier_id") REFERENCES "public"."suppliers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "quotations" ADD CONSTRAINT "quotations_entered_by_users_id_fk" FOREIGN KEY ("entered_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "rebate_accruals" ADD CONSTRAINT "rebate_accruals_supplier_id_suppliers_id_fk" FOREIGN KEY ("supplier_id") REFERENCES "public"."suppliers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "rebate_accruals" ADD CONSTRAINT "rebate_accruals_term_id_supplier_terms_id_fk" FOREIGN KEY ("term_id") REFERENCES "public"."supplier_terms"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "rebate_accruals" ADD CONSTRAINT "rebate_accruals_journal_entry_id_journal_entries_id_fk" FOREIGN KEY ("journal_entry_id") REFERENCES "public"."journal_entries"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "requisition_items" ADD CONSTRAINT "requisition_items_requisition_id_requisitions_id_fk" FOREIGN KEY ("requisition_id") REFERENCES "public"."requisitions"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "requisition_items" ADD CONSTRAINT "requisition_items_variant_id_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "public"."variants"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "requisition_items" ADD CONSTRAINT "requisition_items_purchase_order_id_purchase_orders_id_fk" FOREIGN KEY ("purchase_order_id") REFERENCES "public"."purchase_orders"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "requisitions" ADD CONSTRAINT "requisitions_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "requisitions" ADD CONSTRAINT "requisitions_requested_by_users_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "requisitions" ADD CONSTRAINT "requisitions_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "rfq_items" ADD CONSTRAINT "rfq_items_rfq_id_rfqs_id_fk" FOREIGN KEY ("rfq_id") REFERENCES "public"."rfqs"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "rfq_items" ADD CONSTRAINT "rfq_items_variant_id_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "public"."variants"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "rfq_suppliers" ADD CONSTRAINT "rfq_suppliers_rfq_id_rfqs_id_fk" FOREIGN KEY ("rfq_id") REFERENCES "public"."rfqs"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "rfq_suppliers" ADD CONSTRAINT "rfq_suppliers_supplier_id_suppliers_id_fk" FOREIGN KEY ("supplier_id") REFERENCES "public"."suppliers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "rfqs" ADD CONSTRAINT "rfqs_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "rfqs" ADD CONSTRAINT "rfqs_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "rfqs" ADD CONSTRAINT "rfqs_awarded_by_users_id_fk" FOREIGN KEY ("awarded_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "supplier_claims" ADD CONSTRAINT "supplier_claims_supplier_id_suppliers_id_fk" FOREIGN KEY ("supplier_id") REFERENCES "public"."suppliers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "supplier_claims" ADD CONSTRAINT "supplier_claims_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "supplier_claims" ADD CONSTRAINT "supplier_claims_raised_by_users_id_fk" FOREIGN KEY ("raised_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "supplier_claims" ADD CONSTRAINT "supplier_claims_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "supplier_claims" ADD CONSTRAINT "supplier_claims_settled_by_users_id_fk" FOREIGN KEY ("settled_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "supplier_documents" ADD CONSTRAINT "supplier_documents_supplier_id_suppliers_id_fk" FOREIGN KEY ("supplier_id") REFERENCES "public"."suppliers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "supplier_documents" ADD CONSTRAINT "supplier_documents_file_id_files_id_fk" FOREIGN KEY ("file_id") REFERENCES "public"."files"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "supplier_documents" ADD CONSTRAINT "supplier_documents_uploaded_by_users_id_fk" FOREIGN KEY ("uploaded_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "supplier_price_list_items" ADD CONSTRAINT "supplier_price_list_items_price_list_id_supplier_price_lists_id_fk" FOREIGN KEY ("price_list_id") REFERENCES "public"."supplier_price_lists"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "supplier_price_list_items" ADD CONSTRAINT "supplier_price_list_items_variant_id_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "public"."variants"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "supplier_price_lists" ADD CONSTRAINT "supplier_price_lists_supplier_id_suppliers_id_fk" FOREIGN KEY ("supplier_id") REFERENCES "public"."suppliers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "supplier_price_lists" ADD CONSTRAINT "supplier_price_lists_file_id_files_id_fk" FOREIGN KEY ("file_id") REFERENCES "public"."files"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "supplier_price_lists" ADD CONSTRAINT "supplier_price_lists_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "supplier_price_lists" ADD CONSTRAINT "supplier_price_lists_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "supplier_terms" ADD CONSTRAINT "supplier_terms_supplier_id_suppliers_id_fk" FOREIGN KEY ("supplier_id") REFERENCES "public"."suppliers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "supplier_terms" ADD CONSTRAINT "supplier_terms_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "supplier_terms" ADD CONSTRAINT "supplier_terms_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "asn_items_variant_id_idx" ON "asn_items" USING btree ("variant_id");--> statement-breakpoint
CREATE INDEX "asns_supplier_idx" ON "asns" USING btree ("supplier_id","status");--> statement-breakpoint
CREATE INDEX "asns_purchase_order_id_idx" ON "asns" USING btree ("purchase_order_id");--> statement-breakpoint
CREATE INDEX "asns_goods_receipt_id_idx" ON "asns" USING btree ("goods_receipt_id");--> statement-breakpoint
CREATE INDEX "asns_submitted_by_idx" ON "asns" USING btree ("submitted_by");--> statement-breakpoint
CREATE INDEX "consignment_settlement_items_variant_id_idx" ON "consignment_settlement_items" USING btree ("variant_id");--> statement-breakpoint
CREATE INDEX "consignment_settlements_branch_id_idx" ON "consignment_settlements" USING btree ("branch_id");--> statement-breakpoint
CREATE INDEX "consignment_settlements_journal_entry_id_idx" ON "consignment_settlements" USING btree ("journal_entry_id");--> statement-breakpoint
CREATE INDEX "consignment_settlements_created_by_idx" ON "consignment_settlements" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "debit_notes_supplier_idx" ON "debit_notes" USING btree ("supplier_id","business_date");--> statement-breakpoint
CREATE INDEX "debit_notes_branch_id_idx" ON "debit_notes" USING btree ("branch_id");--> statement-breakpoint
CREATE INDEX "debit_notes_claim_id_idx" ON "debit_notes" USING btree ("claim_id");--> statement-breakpoint
CREATE INDEX "debit_notes_rebate_accrual_id_idx" ON "debit_notes" USING btree ("rebate_accrual_id");--> statement-breakpoint
CREATE INDEX "debit_notes_journal_entry_id_idx" ON "debit_notes" USING btree ("journal_entry_id");--> statement-breakpoint
CREATE INDEX "debit_notes_created_by_idx" ON "debit_notes" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "quotation_items_rfq_item_id_idx" ON "quotation_items" USING btree ("rfq_item_id");--> statement-breakpoint
CREATE INDEX "quotations_supplier_id_idx" ON "quotations" USING btree ("supplier_id");--> statement-breakpoint
CREATE INDEX "quotations_entered_by_idx" ON "quotations" USING btree ("entered_by");--> statement-breakpoint
CREATE INDEX "rebate_accruals_supplier_idx" ON "rebate_accruals" USING btree ("supplier_id","period_to");--> statement-breakpoint
CREATE INDEX "rebate_accruals_journal_entry_id_idx" ON "rebate_accruals" USING btree ("journal_entry_id");--> statement-breakpoint
CREATE INDEX "requisition_items_variant_id_idx" ON "requisition_items" USING btree ("variant_id");--> statement-breakpoint
CREATE INDEX "requisition_items_purchase_order_id_idx" ON "requisition_items" USING btree ("purchase_order_id");--> statement-breakpoint
CREATE INDEX "requisitions_branch_status_idx" ON "requisitions" USING btree ("branch_id","status");--> statement-breakpoint
CREATE INDEX "requisitions_requested_by_idx" ON "requisitions" USING btree ("requested_by");--> statement-breakpoint
CREATE INDEX "requisitions_decided_by_idx" ON "requisitions" USING btree ("decided_by");--> statement-breakpoint
CREATE INDEX "rfq_items_variant_id_idx" ON "rfq_items" USING btree ("variant_id");--> statement-breakpoint
CREATE INDEX "rfq_suppliers_supplier_id_idx" ON "rfq_suppliers" USING btree ("supplier_id");--> statement-breakpoint
CREATE INDEX "rfqs_branch_status_idx" ON "rfqs" USING btree ("branch_id","status");--> statement-breakpoint
CREATE INDEX "rfqs_created_by_idx" ON "rfqs" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "rfqs_awarded_by_idx" ON "rfqs" USING btree ("awarded_by");--> statement-breakpoint
CREATE INDEX "supplier_claims_supplier_status_idx" ON "supplier_claims" USING btree ("supplier_id","status");--> statement-breakpoint
CREATE INDEX "supplier_claims_branch_idx" ON "supplier_claims" USING btree ("branch_id","raised_at");--> statement-breakpoint
CREATE INDEX "supplier_claims_ref_idx" ON "supplier_claims" USING btree ("ref_type","ref_id");--> statement-breakpoint
CREATE INDEX "supplier_claims_raised_by_idx" ON "supplier_claims" USING btree ("raised_by");--> statement-breakpoint
CREATE INDEX "supplier_claims_decided_by_idx" ON "supplier_claims" USING btree ("decided_by");--> statement-breakpoint
CREATE INDEX "supplier_claims_settled_by_idx" ON "supplier_claims" USING btree ("settled_by");--> statement-breakpoint
CREATE INDEX "supplier_documents_supplier_idx" ON "supplier_documents" USING btree ("supplier_id","type");--> statement-breakpoint
CREATE INDEX "supplier_documents_expires_idx" ON "supplier_documents" USING btree ("expires_on");--> statement-breakpoint
CREATE INDEX "supplier_documents_file_id_idx" ON "supplier_documents" USING btree ("file_id");--> statement-breakpoint
CREATE INDEX "supplier_documents_uploaded_by_idx" ON "supplier_documents" USING btree ("uploaded_by");--> statement-breakpoint
CREATE INDEX "supplier_price_list_items_variant_id_idx" ON "supplier_price_list_items" USING btree ("variant_id");--> statement-breakpoint
CREATE INDEX "supplier_price_lists_supplier_idx" ON "supplier_price_lists" USING btree ("supplier_id","effective_from");--> statement-breakpoint
CREATE INDEX "supplier_price_lists_file_id_idx" ON "supplier_price_lists" USING btree ("file_id");--> statement-breakpoint
CREATE INDEX "supplier_price_lists_created_by_idx" ON "supplier_price_lists" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "supplier_price_lists_decided_by_idx" ON "supplier_price_lists" USING btree ("decided_by");--> statement-breakpoint
CREATE INDEX "supplier_terms_supplier_idx" ON "supplier_terms" USING btree ("supplier_id","type");--> statement-breakpoint
CREATE INDEX "supplier_terms_created_by_idx" ON "supplier_terms" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "supplier_terms_updated_by_idx" ON "supplier_terms" USING btree ("updated_by");--> statement-breakpoint
ALTER TABLE "purchase_orders" ADD CONSTRAINT "purchase_orders_supplier_responded_by_users_id_fk" FOREIGN KEY ("supplier_responded_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "stock_batches_consignment_supplier_idx" ON "stock_batches" USING btree ("consignment_supplier_id");--> statement-breakpoint
ALTER TABLE "stock_batches" ADD CONSTRAINT "stock_batches_ownership_ck" CHECK (("stock_batches"."ownership" = 'consignment') = ("stock_batches"."consignment_supplier_id" is not null));--> statement-breakpoint
ALTER TABLE "stock_batches" ADD CONSTRAINT "stock_batches_consignment_supplier_fk" FOREIGN KEY ("consignment_supplier_id") REFERENCES "public"."suppliers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
-- Debit notes and consignment settlements are posted documents: never changed or removed.
CREATE TRIGGER debit_notes_immutable BEFORE UPDATE OR DELETE ON debit_notes
  FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();--> statement-breakpoint
CREATE TRIGGER consignment_settlements_immutable BEFORE UPDATE OR DELETE ON consignment_settlements
  FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();--> statement-breakpoint
CREATE TRIGGER consignment_settlement_items_immutable BEFORE UPDATE OR DELETE ON consignment_settlement_items
  FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();
