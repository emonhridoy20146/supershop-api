CREATE TYPE "public"."recall_severity" AS ENUM('critical', 'serious', 'minor');--> statement-breakpoint
CREATE TYPE "public"."recall_status" AS ENUM('open', 'closed');--> statement-breakpoint
CREATE TYPE "public"."ticket_action_ref_type" AS ENUM('sale_return', 'payment_refund', 'online_order', 'sale', 'supplier_claim');--> statement-breakpoint
CREATE TYPE "public"."ticket_action_type" AS ENUM('refund', 'replacement_order', 'wallet_credit', 'supplier_claim');--> statement-breakpoint
CREATE TYPE "public"."ticket_category" AS ENUM('order_issue', 'product_quality', 'refund', 'warranty', 'billing', 'delivery', 'complaint', 'other', 'missing_item');--> statement-breakpoint
CREATE TYPE "public"."ticket_channel" AS ENUM('counter', 'phone', 'storefront', 'sms', 'email', 'whatsapp', 'app');--> statement-breakpoint
CREATE TYPE "public"."ticket_message_kind" AS ENUM('note', 'reply', 'customer');--> statement-breakpoint
CREATE TYPE "public"."ticket_priority" AS ENUM('low', 'normal', 'high', 'urgent');--> statement-breakpoint
CREATE TYPE "public"."ticket_resolution" AS ENUM('refunded', 'replaced', 'credited', 'repaired', 'explained', 'no_fault_found', 'duplicate', 'rejected', 'other');--> statement-breakpoint
CREATE TYPE "public"."ticket_status" AS ENUM('open', 'in_progress', 'waiting_customer', 'resolved', 'closed');--> statement-breakpoint
CREATE TYPE "public"."warranty_service_status" AS ENUM('received', 'sent_to_supplier', 'repaired', 'replaced', 'rejected', 'returned_to_customer');--> statement-breakpoint
ALTER TYPE "public"."store_credit_entry_type" ADD VALUE 'goodwill';--> statement-breakpoint
ALTER TYPE "public"."document_type" ADD VALUE 'ticket';--> statement-breakpoint
ALTER TYPE "public"."document_type" ADD VALUE 'warranty_service';--> statement-breakpoint
ALTER TYPE "public"."document_type" ADD VALUE 'recall';--> statement-breakpoint
ALTER TYPE "public"."sms_template_key" ADD VALUE 'ticket_reply';--> statement-breakpoint
ALTER TYPE "public"."sms_template_key" ADD VALUE 'warranty_update';--> statement-breakpoint
ALTER TYPE "public"."sms_template_key" ADD VALUE 'product_recall';--> statement-breakpoint
ALTER TYPE "public"."serial_event" ADD VALUE 'service_in';--> statement-breakpoint
ALTER TYPE "public"."serial_event" ADD VALUE 'service_out';--> statement-breakpoint
ALTER TYPE "public"."serial_event" ADD VALUE 'replaced';--> statement-breakpoint
CREATE TABLE "recall_items" (
	"id" uuid PRIMARY KEY NOT NULL,
	"recall_id" uuid NOT NULL,
	"variant_id" uuid NOT NULL,
	"batch_no" text
);
--> statement-breakpoint
CREATE TABLE "recall_notices" (
	"id" uuid PRIMARY KEY NOT NULL,
	"recall_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"message_id" uuid,
	"sent" boolean NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "recalls" (
	"id" uuid PRIMARY KEY NOT NULL,
	"number" text NOT NULL,
	"reason" text NOT NULL,
	"severity" "recall_severity" NOT NULL,
	"customer_action" text NOT NULL,
	"status" "recall_status" DEFAULT 'open' NOT NULL,
	"opened_by" uuid NOT NULL,
	"opened_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_by" uuid,
	"closed_at" timestamp with time zone,
	"close_note" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "recalls_number_uq" UNIQUE("number"),
	CONSTRAINT "recalls_closed_ck" CHECK (("recalls"."status" = 'closed') = ("recalls"."closed_at" is not null and "recalls"."closed_by" is not null))
);
--> statement-breakpoint
CREATE TABLE "ticket_actions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"ticket_id" uuid NOT NULL,
	"type" "ticket_action_type" NOT NULL,
	"ref_type" "ticket_action_ref_type",
	"ref_id" uuid,
	"amount_paisa" bigint,
	"note" text NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ticket_actions_shape_ck" CHECK (case when "ticket_actions"."type" = 'wallet_credit' then "ticket_actions"."amount_paisa" > 0 and "ticket_actions"."ref_id" is null
        else "ticket_actions"."amount_paisa" is null and "ticket_actions"."ref_id" is not null and "ticket_actions"."ref_type" is not null end)
);
--> statement-breakpoint
CREATE TABLE "ticket_messages" (
	"id" uuid PRIMARY KEY NOT NULL,
	"ticket_id" uuid NOT NULL,
	"kind" "ticket_message_kind" NOT NULL,
	"body" text NOT NULL,
	"file_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"author_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ticket_messages_author_ck" CHECK (("ticket_messages"."kind" = 'customer') = ("ticket_messages"."author_id" is null))
);
--> statement-breakpoint
CREATE TABLE "tickets" (
	"id" uuid PRIMARY KEY NOT NULL,
	"number" text NOT NULL,
	"branch_id" uuid NOT NULL,
	"customer_id" uuid,
	"contact_name" text,
	"contact_phone" text,
	"channel" "ticket_channel" NOT NULL,
	"category" "ticket_category" NOT NULL,
	"priority" "ticket_priority" DEFAULT 'normal' NOT NULL,
	"status" "ticket_status" DEFAULT 'open' NOT NULL,
	"subject" text NOT NULL,
	"description" text NOT NULL,
	"sale_id" uuid,
	"order_id" uuid,
	"variant_id" uuid,
	"batch_no" text,
	"serial_id" uuid,
	"assigned_to" uuid,
	"file_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"first_response_due_at" timestamp with time zone NOT NULL,
	"first_responded_at" timestamp with time zone,
	"resolution_due_at" timestamp with time zone NOT NULL,
	"sla_paused_at" timestamp with time zone,
	"first_response_breached_at" timestamp with time zone,
	"resolution_breached_at" timestamp with time zone,
	"resolution_code" "ticket_resolution",
	"resolution_note" text,
	"resolved_at" timestamp with time zone,
	"closed_at" timestamp with time zone,
	"reopened_count" integer DEFAULT 0 NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tickets_number_uq" UNIQUE("number"),
	CONSTRAINT "tickets_contact_ck" CHECK ("tickets"."customer_id" is not null or "tickets"."contact_name" is not null or "tickets"."contact_phone" is not null),
	CONSTRAINT "tickets_resolved_ck" CHECK ("tickets"."status" not in ('resolved', 'closed') or ("tickets"."resolution_code" is not null and "tickets"."resolved_at" is not null)),
	CONSTRAINT "tickets_closed_ck" CHECK (("tickets"."status" = 'closed') = ("tickets"."closed_at" is not null)),
	CONSTRAINT "tickets_reopened_ck" CHECK ("tickets"."reopened_count" >= 0)
);
--> statement-breakpoint
CREATE TABLE "warranty_service_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"warranty_service_id" uuid NOT NULL,
	"status" "warranty_service_status" NOT NULL,
	"note" text,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid NOT NULL
);
--> statement-breakpoint
CREATE TABLE "warranty_services" (
	"id" uuid PRIMARY KEY NOT NULL,
	"number" text NOT NULL,
	"branch_id" uuid NOT NULL,
	"ticket_id" uuid,
	"serial_id" uuid NOT NULL,
	"variant_id" uuid NOT NULL,
	"customer_id" uuid,
	"under_warranty" boolean NOT NULL,
	"warranty_until" date,
	"fault" text NOT NULL,
	"accessories" text,
	"charge_paisa" bigint DEFAULT 0 NOT NULL,
	"expected_by" date,
	"status" "warranty_service_status" DEFAULT 'received' NOT NULL,
	"supplier_id" uuid,
	"replacement_serial_no" text,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "warranty_services_number_uq" UNIQUE("number"),
	CONSTRAINT "warranty_services_charge_ck" CHECK ("warranty_services"."charge_paisa" >= 0),
	CONSTRAINT "warranty_services_replacement_ck" CHECK ("warranty_services"."status" <> 'replaced' or "warranty_services"."replacement_serial_no" is not null)
);
--> statement-breakpoint
ALTER TABLE "recall_items" ADD CONSTRAINT "recall_items_recall_id_recalls_id_fk" FOREIGN KEY ("recall_id") REFERENCES "public"."recalls"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "recall_items" ADD CONSTRAINT "recall_items_variant_id_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "public"."variants"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "recall_notices" ADD CONSTRAINT "recall_notices_recall_id_recalls_id_fk" FOREIGN KEY ("recall_id") REFERENCES "public"."recalls"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "recall_notices" ADD CONSTRAINT "recall_notices_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "recall_notices" ADD CONSTRAINT "recall_notices_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "recalls" ADD CONSTRAINT "recalls_opened_by_users_id_fk" FOREIGN KEY ("opened_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "recalls" ADD CONSTRAINT "recalls_closed_by_users_id_fk" FOREIGN KEY ("closed_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "ticket_actions" ADD CONSTRAINT "ticket_actions_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."tickets"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "ticket_actions" ADD CONSTRAINT "ticket_actions_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "ticket_messages" ADD CONSTRAINT "ticket_messages_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."tickets"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "ticket_messages" ADD CONSTRAINT "ticket_messages_author_id_users_id_fk" FOREIGN KEY ("author_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_variant_id_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "public"."variants"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_serial_id_serials_id_fk" FOREIGN KEY ("serial_id") REFERENCES "public"."serials"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_assigned_to_users_id_fk" FOREIGN KEY ("assigned_to") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "warranty_service_events" ADD CONSTRAINT "warranty_service_events_warranty_service_id_warranty_services_id_fk" FOREIGN KEY ("warranty_service_id") REFERENCES "public"."warranty_services"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "warranty_service_events" ADD CONSTRAINT "warranty_service_events_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "warranty_services" ADD CONSTRAINT "warranty_services_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "warranty_services" ADD CONSTRAINT "warranty_services_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."tickets"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "warranty_services" ADD CONSTRAINT "warranty_services_serial_id_serials_id_fk" FOREIGN KEY ("serial_id") REFERENCES "public"."serials"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "warranty_services" ADD CONSTRAINT "warranty_services_variant_id_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "public"."variants"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "warranty_services" ADD CONSTRAINT "warranty_services_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "warranty_services" ADD CONSTRAINT "warranty_services_supplier_id_suppliers_id_fk" FOREIGN KEY ("supplier_id") REFERENCES "public"."suppliers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "warranty_services" ADD CONSTRAINT "warranty_services_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE UNIQUE INDEX "recall_items_uq" ON "recall_items" USING btree ("recall_id","variant_id",coalesce("batch_no", ''));--> statement-breakpoint
CREATE INDEX "recall_items_variant_idx" ON "recall_items" USING btree ("variant_id","batch_no");--> statement-breakpoint
CREATE UNIQUE INDEX "recall_notices_sent_uq" ON "recall_notices" USING btree ("recall_id","customer_id") WHERE "recall_notices"."sent";--> statement-breakpoint
CREATE INDEX "recall_notices_recall_idx" ON "recall_notices" USING btree ("recall_id","customer_id");--> statement-breakpoint
CREATE INDEX "recall_notices_customer_idx" ON "recall_notices" USING btree ("customer_id");--> statement-breakpoint
CREATE INDEX "recall_notices_created_by_idx" ON "recall_notices" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "recalls_status_idx" ON "recalls" USING btree ("status");--> statement-breakpoint
CREATE INDEX "recalls_opened_by_idx" ON "recalls" USING btree ("opened_by");--> statement-breakpoint
CREATE INDEX "recalls_closed_by_idx" ON "recalls" USING btree ("closed_by");--> statement-breakpoint
CREATE INDEX "ticket_actions_ticket_idx" ON "ticket_actions" USING btree ("ticket_id");--> statement-breakpoint
CREATE INDEX "ticket_actions_ref_idx" ON "ticket_actions" USING btree ("ref_type","ref_id");--> statement-breakpoint
CREATE INDEX "ticket_actions_created_by_idx" ON "ticket_actions" USING btree ("created_by");--> statement-breakpoint
CREATE UNIQUE INDEX "ticket_actions_ref_uq" ON "ticket_actions" USING btree ("ticket_id","ref_type","ref_id") WHERE "ticket_actions"."ref_id" is not null;--> statement-breakpoint
CREATE INDEX "ticket_messages_ticket_idx" ON "ticket_messages" USING btree ("ticket_id","created_at");--> statement-breakpoint
CREATE INDEX "ticket_messages_author_idx" ON "ticket_messages" USING btree ("author_id");--> statement-breakpoint
CREATE INDEX "tickets_branch_status_idx" ON "tickets" USING btree ("branch_id","status");--> statement-breakpoint
CREATE INDEX "tickets_customer_idx" ON "tickets" USING btree ("customer_id");--> statement-breakpoint
CREATE INDEX "tickets_assigned_idx" ON "tickets" USING btree ("assigned_to");--> statement-breakpoint
CREATE INDEX "tickets_sale_idx" ON "tickets" USING btree ("sale_id");--> statement-breakpoint
CREATE INDEX "tickets_order_idx" ON "tickets" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "tickets_variant_idx" ON "tickets" USING btree ("variant_id");--> statement-breakpoint
CREATE INDEX "tickets_serial_idx" ON "tickets" USING btree ("serial_id");--> statement-breakpoint
CREATE INDEX "tickets_created_by_idx" ON "tickets" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "tickets_resolution_due_idx" ON "tickets" USING btree ("resolution_due_at") WHERE "tickets"."status" not in ('resolved', 'closed');--> statement-breakpoint
CREATE INDEX "warranty_service_events_job_idx" ON "warranty_service_events" USING btree ("warranty_service_id","at");--> statement-breakpoint
CREATE INDEX "warranty_service_events_created_by_idx" ON "warranty_service_events" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "warranty_services_branch_status_idx" ON "warranty_services" USING btree ("branch_id","status");--> statement-breakpoint
CREATE INDEX "warranty_services_ticket_idx" ON "warranty_services" USING btree ("ticket_id");--> statement-breakpoint
CREATE INDEX "warranty_services_variant_idx" ON "warranty_services" USING btree ("variant_id");--> statement-breakpoint
CREATE INDEX "warranty_services_customer_idx" ON "warranty_services" USING btree ("customer_id");--> statement-breakpoint
CREATE INDEX "warranty_services_supplier_idx" ON "warranty_services" USING btree ("supplier_id");--> statement-breakpoint
CREATE INDEX "warranty_services_created_by_idx" ON "warranty_services" USING btree ("created_by");--> statement-breakpoint
CREATE UNIQUE INDEX "warranty_services_open_uq" ON "warranty_services" USING btree ("serial_id") WHERE "warranty_services"."status" <> 'returned_to_customer';--> statement-breakpoint
CREATE TRIGGER ticket_messages_append_only BEFORE UPDATE OR DELETE ON ticket_messages FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();--> statement-breakpoint
CREATE TRIGGER ticket_actions_append_only BEFORE UPDATE OR DELETE ON ticket_actions FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();--> statement-breakpoint
CREATE TRIGGER warranty_service_events_append_only BEFORE UPDATE OR DELETE ON warranty_service_events FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();--> statement-breakpoint
CREATE TRIGGER recall_notices_append_only BEFORE UPDATE OR DELETE ON recall_notices FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();
