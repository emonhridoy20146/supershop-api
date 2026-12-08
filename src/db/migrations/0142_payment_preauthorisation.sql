ALTER TYPE "public"."payment_intent_status" ADD VALUE 'authorized' BEFORE 'paid';--> statement-breakpoint
ALTER TABLE "payment_intents" ADD COLUMN "authorized_paisa" bigint;--> statement-breakpoint
ALTER TABLE "payment_intents" ADD COLUMN "authorized_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "payment_intents" ADD COLUMN "voided_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "payment_intents_to_void_idx" ON "payment_intents" USING btree ("authorized_at") WHERE "payment_intents"."authorized_paisa" is not null and "payment_intents"."voided_at" is null;--> statement-breakpoint
ALTER TABLE "payment_intents" ADD CONSTRAINT "payment_intents_authorized_ck" CHECK ("payment_intents"."authorized_paisa" is null or ("payment_intents"."authorized_paisa" > 0 and "payment_intents"."authorized_at" is not null and "payment_intents"."amount_paisa" <= "payment_intents"."authorized_paisa" and "payment_intents"."purpose" = 'online_order'));