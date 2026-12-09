CREATE TYPE "public"."stored_value_hold_method" AS ENUM('gift_card', 'store_credit');--> statement-breakpoint
CREATE TYPE "public"."stored_value_hold_status" AS ENUM('held', 'used', 'released');--> statement-breakpoint
ALTER TYPE "public"."sync_document_type" ADD VALUE 'stored_value_release';--> statement-breakpoint
ALTER TYPE "public"."sync_flag_kind" ADD VALUE 'serial_mismatch' BEFORE 'rejected';--> statement-breakpoint
CREATE TABLE "stored_value_holds" (
	"id" uuid PRIMARY KEY NOT NULL,
	"branch_id" uuid NOT NULL,
	"terminal_id" uuid NOT NULL,
	"sale_id" uuid,
	"cashier_id" uuid,
	"method" "stored_value_hold_method" NOT NULL,
	"gift_card_id" uuid,
	"customer_id" uuid,
	"amount_paisa" bigint NOT NULL,
	"status" "stored_value_hold_status" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"used_at" timestamp with time zone,
	"released_at" timestamp with time zone,
	CONSTRAINT "stored_value_holds_amount_ck" CHECK ("stored_value_holds"."amount_paisa" > 0),
	CONSTRAINT "stored_value_holds_status_ck" CHECK (("stored_value_holds"."status" = 'used') = ("stored_value_holds"."used_at" is not null)
        and ("stored_value_holds"."status" = 'released') = ("stored_value_holds"."released_at" is not null)
        and ("stored_value_holds"."status" = 'released' or "stored_value_holds"."sale_id" is not null)
        and ("stored_value_holds"."status" = 'released' or ("stored_value_holds"."method" = 'gift_card') = ("stored_value_holds"."gift_card_id" is not null))
        and ("stored_value_holds"."status" = 'released' or ("stored_value_holds"."method" = 'store_credit') = ("stored_value_holds"."customer_id" is not null)))
);
--> statement-breakpoint
ALTER TABLE "stored_value_holds" ADD CONSTRAINT "stored_value_holds_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "stored_value_holds" ADD CONSTRAINT "stored_value_holds_terminal_id_terminals_id_fk" FOREIGN KEY ("terminal_id") REFERENCES "public"."terminals"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "stored_value_holds" ADD CONSTRAINT "stored_value_holds_cashier_id_users_id_fk" FOREIGN KEY ("cashier_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "stored_value_holds" ADD CONSTRAINT "stored_value_holds_gift_card_id_gift_cards_id_fk" FOREIGN KEY ("gift_card_id") REFERENCES "public"."gift_cards"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "stored_value_holds" ADD CONSTRAINT "stored_value_holds_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "stored_value_holds_gift_card_idx" ON "stored_value_holds" USING btree ("gift_card_id","created_at") WHERE "stored_value_holds"."status" = 'held';--> statement-breakpoint
CREATE INDEX "stored_value_holds_customer_idx" ON "stored_value_holds" USING btree ("customer_id","created_at") WHERE "stored_value_holds"."status" = 'held';--> statement-breakpoint
CREATE INDEX "stored_value_holds_sale_idx" ON "stored_value_holds" USING btree ("sale_id");--> statement-breakpoint
CREATE INDEX "stored_value_holds_terminal_idx" ON "stored_value_holds" USING btree ("terminal_id","created_at");--> statement-breakpoint
CREATE INDEX "stored_value_holds_branch_id_idx" ON "stored_value_holds" USING btree ("branch_id");--> statement-breakpoint
CREATE INDEX "stored_value_holds_cashier_id_idx" ON "stored_value_holds" USING btree ("cashier_id");--> statement-breakpoint
-- D-254: a hold is kept for the audit trail; only its status moves (held → used or released).
CREATE TRIGGER "stored_value_holds_no_delete" BEFORE DELETE ON "stored_value_holds" FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();
