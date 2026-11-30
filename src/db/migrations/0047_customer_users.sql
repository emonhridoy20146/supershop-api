ALTER TABLE "users" ADD COLUMN "customer_id" uuid;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE UNIQUE INDEX "users_customer_uq" ON "users" USING btree ("customer_id") WHERE "users"."customer_id" is not null;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_customer_ck" CHECK (("users"."customer_id" is not null) = ("users"."type" = 'customer'));