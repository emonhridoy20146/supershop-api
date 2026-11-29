CREATE TABLE "receipt_links" (
	"id" uuid PRIMARY KEY NOT NULL,
	"sale_id" uuid NOT NULL,
	"sale_sold_at" timestamp with time zone NOT NULL,
	"token_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	CONSTRAINT "receipt_links_token_hash_uq" UNIQUE("token_hash")
);
--> statement-breakpoint
ALTER TABLE "receipt_links" ADD CONSTRAINT "receipt_links_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "receipt_links" ADD CONSTRAINT "receipt_links_sale_fk" FOREIGN KEY ("sale_id","sale_sold_at") REFERENCES "public"."sales"("id","sold_at") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "receipt_links_sale_idx" ON "receipt_links" USING btree ("sale_id");--> statement-breakpoint
CREATE INDEX "receipt_links_created_by_idx" ON "receipt_links" USING btree ("created_by");--> statement-breakpoint
CREATE TRIGGER receipt_links_no_delete BEFORE DELETE ON receipt_links
  FOR EACH ROW EXECUTE FUNCTION reject_posted_delete();
