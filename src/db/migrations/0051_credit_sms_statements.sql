ALTER TYPE "public"."sms_template_key" ADD VALUE 'credit_sale';--> statement-breakpoint
ALTER TYPE "public"."sms_template_key" ADD VALUE 'credit_payment';--> statement-breakpoint
ALTER TYPE "public"."sms_template_key" ADD VALUE 'credit_statement';--> statement-breakpoint
CREATE TABLE "statement_links" (
	"id" uuid PRIMARY KEY NOT NULL,
	"customer_id" uuid NOT NULL,
	"period_from" date NOT NULL,
	"period_to" date NOT NULL,
	"token_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "statement_links_token_hash_uq" UNIQUE("token_hash"),
	CONSTRAINT "statement_links_period_uq" UNIQUE("customer_id","period_from","period_to"),
	CONSTRAINT "statement_links_period_ck" CHECK ("statement_links"."period_to" >= "statement_links"."period_from")
);
--> statement-breakpoint
ALTER TABLE "statement_links" ADD CONSTRAINT "statement_links_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE UNIQUE INDEX "sms_messages_credit_once_uq" ON "sms_messages" USING btree ("template","related_type","related_id") WHERE "sms_messages"."template"::text in ('credit_sale', 'credit_payment', 'credit_statement');