CREATE TYPE "public"."whatsapp_conversation_status" AS ENUM('open', 'closed');--> statement-breakpoint
CREATE TYPE "public"."whatsapp_message_direction" AS ENUM('in', 'out');--> statement-breakpoint
CREATE TYPE "public"."whatsapp_message_type" AS ENUM('text', 'image', 'document', 'audio', 'video', 'sticker', 'location', 'interactive', 'contacts', 'template', 'other');--> statement-breakpoint
ALTER TYPE "public"."file_purpose" ADD VALUE 'whatsapp_media';--> statement-breakpoint
ALTER TYPE "public"."sms_template_key" ADD VALUE 'whatsapp_follow_up';--> statement-breakpoint
CREATE TABLE "whatsapp_conversations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"branch_id" uuid NOT NULL,
	"phone" text NOT NULL,
	"profile_name" text,
	"customer_id" uuid,
	"status" "whatsapp_conversation_status" DEFAULT 'open' NOT NULL,
	"assigned_to" uuid,
	"unread_count" integer DEFAULT 0 NOT NULL,
	"last_message_at" timestamp with time zone NOT NULL,
	"last_inbound_at" timestamp with time zone,
	"closed_at" timestamp with time zone,
	"closed_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "whatsapp_conversations_unread_ck" CHECK ("whatsapp_conversations"."unread_count" >= 0),
	CONSTRAINT "whatsapp_conversations_closed_ck" CHECK (("whatsapp_conversations"."status" = 'closed') = ("whatsapp_conversations"."closed_at" is not null))
);
--> statement-breakpoint
CREATE TABLE "whatsapp_messages" (
	"id" uuid PRIMARY KEY NOT NULL,
	"conversation_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"direction" "whatsapp_message_direction" NOT NULL,
	"type" "whatsapp_message_type" NOT NULL,
	"wa_message_id" text,
	"body" text,
	"media_id" text,
	"media_mime" text,
	"media_filename" text,
	"file_id" uuid,
	"lat_e_6" integer,
	"lng_e_6" integer,
	"channel_message_id" uuid,
	"sent_by" uuid,
	"order_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "whatsapp_messages_direction_ck" CHECK (("whatsapp_messages"."direction" = 'in') = ("whatsapp_messages"."wa_message_id" is not null) and ("whatsapp_messages"."direction" = 'in' or "whatsapp_messages"."sent_by" is not null or "whatsapp_messages"."order_id" is not null or "whatsapp_messages"."body" is not null)),
	CONSTRAINT "whatsapp_messages_location_ck" CHECK (("whatsapp_messages"."lat_e_6" is null) = ("whatsapp_messages"."lng_e_6" is null))
);
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "whatsapp_conversation_id" uuid;--> statement-breakpoint
ALTER TABLE "whatsapp_conversations" ADD CONSTRAINT "whatsapp_conversations_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "whatsapp_conversations" ADD CONSTRAINT "whatsapp_conversations_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "whatsapp_conversations" ADD CONSTRAINT "whatsapp_conversations_assigned_to_users_id_fk" FOREIGN KEY ("assigned_to") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "whatsapp_conversations" ADD CONSTRAINT "whatsapp_conversations_closed_by_users_id_fk" FOREIGN KEY ("closed_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "whatsapp_messages" ADD CONSTRAINT "whatsapp_messages_conversation_id_whatsapp_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."whatsapp_conversations"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "whatsapp_messages" ADD CONSTRAINT "whatsapp_messages_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "whatsapp_messages" ADD CONSTRAINT "whatsapp_messages_file_id_files_id_fk" FOREIGN KEY ("file_id") REFERENCES "public"."files"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "whatsapp_messages" ADD CONSTRAINT "whatsapp_messages_sent_by_users_id_fk" FOREIGN KEY ("sent_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "whatsapp_messages" ADD CONSTRAINT "whatsapp_messages_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE UNIQUE INDEX "whatsapp_conversations_open_phone_uq" ON "whatsapp_conversations" USING btree ("phone") WHERE "whatsapp_conversations"."status" = 'open';--> statement-breakpoint
CREATE INDEX "whatsapp_conversations_branch_idx" ON "whatsapp_conversations" USING btree ("branch_id","status","last_message_at");--> statement-breakpoint
CREATE INDEX "whatsapp_conversations_phone_idx" ON "whatsapp_conversations" USING btree ("phone");--> statement-breakpoint
CREATE INDEX "whatsapp_conversations_customer_id_idx" ON "whatsapp_conversations" USING btree ("customer_id");--> statement-breakpoint
CREATE INDEX "whatsapp_conversations_assigned_to_idx" ON "whatsapp_conversations" USING btree ("assigned_to");--> statement-breakpoint
CREATE INDEX "whatsapp_conversations_closed_by_idx" ON "whatsapp_conversations" USING btree ("closed_by");--> statement-breakpoint
CREATE UNIQUE INDEX "whatsapp_messages_wa_message_id_uq" ON "whatsapp_messages" USING btree ("wa_message_id");--> statement-breakpoint
CREATE INDEX "whatsapp_messages_conversation_idx" ON "whatsapp_messages" USING btree ("conversation_id","created_at");--> statement-breakpoint
CREATE INDEX "whatsapp_messages_branch_id_idx" ON "whatsapp_messages" USING btree ("branch_id");--> statement-breakpoint
CREATE INDEX "whatsapp_messages_file_id_idx" ON "whatsapp_messages" USING btree ("file_id");--> statement-breakpoint
CREATE INDEX "whatsapp_messages_channel_message_id_idx" ON "whatsapp_messages" USING btree ("channel_message_id");--> statement-breakpoint
CREATE INDEX "whatsapp_messages_sent_by_idx" ON "whatsapp_messages" USING btree ("sent_by");--> statement-breakpoint
CREATE INDEX "whatsapp_messages_order_id_idx" ON "whatsapp_messages" USING btree ("order_id");--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_whatsapp_conversation_id_whatsapp_conversations_id_fk" FOREIGN KEY ("whatsapp_conversation_id") REFERENCES "public"."whatsapp_conversations"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "orders_whatsapp_conversation_id_idx" ON "orders" USING btree ("whatsapp_conversation_id");