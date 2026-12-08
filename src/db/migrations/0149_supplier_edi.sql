CREATE TYPE "public"."edi_direction" AS ENUM('in', 'out');--> statement-breakpoint
CREATE TYPE "public"."edi_document_type" AS ENUM('order', 'order_cancel', 'receipt_advice', 'order_response', 'asn', 'invoice');--> statement-breakpoint
CREATE TYPE "public"."edi_format" AS ENUM('json', 'edifact');--> statement-breakpoint
CREATE TYPE "public"."edi_message_status" AS ENUM('pending', 'delivered', 'failed', 'gave_up', 'acknowledged', 'accepted', 'rejected');--> statement-breakpoint
ALTER TYPE "public"."supplier_invoice_source" ADD VALUE 'edi';--> statement-breakpoint
CREATE TABLE "edi_connections" (
	"id" uuid PRIMARY KEY NOT NULL,
	"supplier_id" uuid NOT NULL,
	"acting_user_id" uuid NOT NULL,
	"format" "edi_format" NOT NULL,
	"partner_id" text NOT NULL,
	"our_id" text,
	"outbound_url" text,
	"send_prices" boolean DEFAULT true NOT NULL,
	"allowed_ips" text[] DEFAULT '{}'::text[] NOT NULL,
	"key_lookup" text NOT NULL,
	"key_hash" text NOT NULL,
	"key_rotated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"secret_enc" text NOT NULL,
	"last_control_no" integer DEFAULT 0 NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"disabled_reason" text,
	"last_inbound_at" timestamp with time zone,
	"last_outbound_at" timestamp with time zone,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "edi_connections_control_ck" CHECK ("edi_connections"."last_control_no" >= 0),
	CONSTRAINT "edi_connections_disabled_ck" CHECK ("edi_connections"."is_active" or "edi_connections"."disabled_reason" is not null)
);
--> statement-breakpoint
CREATE TABLE "edi_messages" (
	"id" uuid PRIMARY KEY NOT NULL,
	"connection_id" uuid NOT NULL,
	"supplier_id" uuid NOT NULL,
	"direction" "edi_direction" NOT NULL,
	"document_type" "edi_document_type",
	"format" "edi_format" NOT NULL,
	"control_ref" text NOT NULL,
	"partner_document_no" text,
	"payload" text NOT NULL,
	"status" "edi_message_status" NOT NULL,
	"entity_type" text,
	"entity_id" uuid,
	"entity_number" text,
	"purchase_order_id" uuid,
	"error" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone,
	"last_status_code" integer,
	"delivered_at" timestamp with time zone,
	"acknowledged_at" timestamp with time zone,
	"acknowledgement_ref" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "edi_messages_status_ck" CHECK (("edi_messages"."direction" = 'out' and "edi_messages"."status" in ('pending', 'delivered', 'failed', 'gave_up', 'acknowledged'))
        or ("edi_messages"."direction" = 'in' and "edi_messages"."status" in ('accepted', 'rejected'))),
	CONSTRAINT "edi_messages_attempts_ck" CHECK ("edi_messages"."attempts" >= 0)
);
--> statement-breakpoint
ALTER TABLE "edi_connections" ADD CONSTRAINT "edi_connections_supplier_id_suppliers_id_fk" FOREIGN KEY ("supplier_id") REFERENCES "public"."suppliers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "edi_connections" ADD CONSTRAINT "edi_connections_acting_user_id_users_id_fk" FOREIGN KEY ("acting_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "edi_connections" ADD CONSTRAINT "edi_connections_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "edi_messages" ADD CONSTRAINT "edi_messages_connection_id_edi_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."edi_connections"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "edi_messages" ADD CONSTRAINT "edi_messages_supplier_id_suppliers_id_fk" FOREIGN KEY ("supplier_id") REFERENCES "public"."suppliers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "edi_messages" ADD CONSTRAINT "edi_messages_purchase_order_id_purchase_orders_id_fk" FOREIGN KEY ("purchase_order_id") REFERENCES "public"."purchase_orders"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE UNIQUE INDEX "edi_connections_supplier_uq" ON "edi_connections" USING btree ("supplier_id");--> statement-breakpoint
CREATE UNIQUE INDEX "edi_connections_key_lookup_uq" ON "edi_connections" USING btree ("key_lookup");--> statement-breakpoint
CREATE INDEX "edi_connections_acting_user_idx" ON "edi_connections" USING btree ("acting_user_id");--> statement-breakpoint
CREATE INDEX "edi_connections_created_by_idx" ON "edi_connections" USING btree ("created_by");--> statement-breakpoint
CREATE UNIQUE INDEX "edi_messages_control_uq" ON "edi_messages" USING btree ("connection_id","direction","control_ref") WHERE "edi_messages"."status" <> 'rejected';--> statement-breakpoint
CREATE INDEX "edi_messages_connection_idx" ON "edi_messages" USING btree ("connection_id","created_at");--> statement-breakpoint
CREATE INDEX "edi_messages_supplier_idx" ON "edi_messages" USING btree ("supplier_id","created_at");--> statement-breakpoint
CREATE INDEX "edi_messages_purchase_order_idx" ON "edi_messages" USING btree ("purchase_order_id");--> statement-breakpoint
CREATE INDEX "edi_messages_due_idx" ON "edi_messages" USING btree ("next_attempt_at") WHERE "edi_messages"."status" in ('pending', 'failed') and "edi_messages"."next_attempt_at" is not null;--> statement-breakpoint
CREATE INDEX "edi_messages_outbox_idx" ON "edi_messages" USING btree ("connection_id","created_at") WHERE "edi_messages"."direction" = 'out' and "edi_messages"."acknowledged_at" is null;