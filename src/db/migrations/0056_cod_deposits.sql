CREATE TABLE "cod_deposits" (
	"id" uuid PRIMARY KEY NOT NULL,
	"branch_id" uuid NOT NULL,
	"shift_id" uuid NOT NULL,
	"rider_id" uuid,
	"business_date" date NOT NULL,
	"order_count" integer NOT NULL,
	"expected_paisa" bigint NOT NULL,
	"counted_paisa" bigint NOT NULL,
	"variance_paisa" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid NOT NULL,
	CONSTRAINT "cod_deposits_amounts_ck" CHECK ("cod_deposits"."order_count" > 0 and "cod_deposits"."expected_paisa" >= 0 and "cod_deposits"."counted_paisa" >= 0 and "cod_deposits"."variance_paisa" = "cod_deposits"."counted_paisa" - "cod_deposits"."expected_paisa")
);
--> statement-breakpoint
ALTER TABLE "cod_deposits" ADD CONSTRAINT "cod_deposits_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "cod_deposits" ADD CONSTRAINT "cod_deposits_shift_id_shifts_id_fk" FOREIGN KEY ("shift_id") REFERENCES "public"."shifts"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "cod_deposits" ADD CONSTRAINT "cod_deposits_rider_id_users_id_fk" FOREIGN KEY ("rider_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "cod_deposits" ADD CONSTRAINT "cod_deposits_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "cod_deposits_branch_date_idx" ON "cod_deposits" USING btree ("branch_id","business_date");--> statement-breakpoint
CREATE INDEX "cod_deposits_rider_idx" ON "cod_deposits" USING btree ("rider_id","business_date");--> statement-breakpoint
CREATE INDEX "cod_deposits_shift_id_idx" ON "cod_deposits" USING btree ("shift_id");--> statement-breakpoint
CREATE INDEX "cod_deposits_created_by_idx" ON "cod_deposits" USING btree ("created_by");--> statement-breakpoint
-- ONL-32: deposits are a record of cash handed in; never changed or removed.
CREATE TRIGGER cod_deposits_append_only BEFORE UPDATE OR DELETE ON cod_deposits
  FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();
