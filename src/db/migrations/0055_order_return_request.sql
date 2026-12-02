CREATE TYPE "public"."order_return_reason" AS ENUM('customer_refused', 'not_at_home', 'damaged', 'wrong_item', 'quality', 'expired', 'late', 'address_wrong', 'other');--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "return_request_reason" "order_return_reason";--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "return_request_note" text;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "return_requested_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "return_requested_by" uuid;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_return_requested_by_users_id_fk" FOREIGN KEY ("return_requested_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "orders_return_requested_by_idx" ON "orders" USING btree ("return_requested_by");--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_return_request_ck" CHECK (("orders"."return_request_reason" is null) = ("orders"."return_requested_at" is null));