CREATE TYPE "public"."masked_call_direction" AS ENUM('to_customer', 'from_customer');--> statement-breakpoint
CREATE TYPE "public"."masked_call_status" AS ENUM('requested', 'ringing', 'connected', 'completed', 'no_answer', 'busy', 'failed');--> statement-breakpoint
ALTER TYPE "public"."payment_intent_purpose" ADD VALUE 'order_cod';--> statement-breakpoint
CREATE TABLE "masked_calls" (
	"id" uuid PRIMARY KEY NOT NULL,
	"order_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"direction" "masked_call_direction" NOT NULL,
	"staff_id" uuid,
	"status" "masked_call_status" DEFAULT 'requested' NOT NULL,
	"virtual_number" text,
	"provider_ref" text,
	"duration_seconds" integer,
	"failure_reason" text,
	"requested_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "masked_calls_duration_ck" CHECK ("masked_calls"."duration_seconds" is null or "masked_calls"."duration_seconds" >= 0)
);
--> statement-breakpoint
ALTER TABLE "orders" DROP CONSTRAINT "orders_cod_ck";--> statement-breakpoint
ALTER TABLE "payment_intents" DROP CONSTRAINT "payment_intents_purpose_ck";--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "cod_qr_paisa" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "masked_calls" ADD CONSTRAINT "masked_calls_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "masked_calls" ADD CONSTRAINT "masked_calls_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "masked_calls" ADD CONSTRAINT "masked_calls_staff_id_users_id_fk" FOREIGN KEY ("staff_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "masked_calls_order_idx" ON "masked_calls" USING btree ("order_id","requested_at");--> statement-breakpoint
CREATE INDEX "masked_calls_branch_id_idx" ON "masked_calls" USING btree ("branch_id");--> statement-breakpoint
CREATE INDEX "masked_calls_staff_idx" ON "masked_calls" USING btree ("staff_id","requested_at");--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_cod_ck" CHECK ("orders"."cod_collected_paisa" >= 0 and "orders"."cod_qr_paisa" >= 0);--> statement-breakpoint
ALTER TABLE "payment_intents" ADD CONSTRAINT "payment_intents_purpose_ck" CHECK (("payment_intents"."purpose" = 'pos_sale' and "payment_intents"."terminal_id" is not null) or ("payment_intents"."purpose" = 'online_order' and "payment_intents"."order_id" is not null) or ("payment_intents"."purpose"::text = 'order_cod' and "payment_intents"."order_id" is not null) or ("payment_intents"."purpose"::text = 'credit_repayment' and "payment_intents"."customer_id" is not null and "payment_intents"."order_id" is null and "payment_intents"."terminal_id" is null));