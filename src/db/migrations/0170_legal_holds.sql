CREATE TYPE "public"."legal_hold_document_type" AS ENUM('sale', 'sale_return', 'order', 'purchase_order', 'goods_receipt', 'supplier_invoice', 'journal_entry', 'ticket', 'consumer_case');--> statement-breakpoint
CREATE TYPE "public"."legal_hold_subject" AS ENUM('business', 'branch', 'customer', 'user', 'supplier', 'document');--> statement-breakpoint
CREATE TABLE "legal_holds" (
	"id" uuid PRIMARY KEY NOT NULL,
	"subject_type" "legal_hold_subject" NOT NULL,
	"subject_id" uuid,
	"document_type" "legal_hold_document_type",
	"branch_id" uuid,
	"period_from" date NOT NULL,
	"period_to" date,
	"reference" text NOT NULL,
	"reason" text NOT NULL,
	"placed_by" uuid NOT NULL,
	"placed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"released_by" uuid,
	"released_at" timestamp with time zone,
	"release_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "legal_holds_subject_ck" CHECK (("legal_holds"."subject_type" = 'business') = ("legal_holds"."subject_id" is null)
        and ("legal_holds"."subject_type" = 'document') = ("legal_holds"."document_type" is not null)),
	CONSTRAINT "legal_holds_period_ck" CHECK ("legal_holds"."period_to" is null or "legal_holds"."period_to" >= "legal_holds"."period_from"),
	CONSTRAINT "legal_holds_release_ck" CHECK (("legal_holds"."released_at" is null) = ("legal_holds"."released_by" is null)
        and ("legal_holds"."released_at" is null) = ("legal_holds"."release_reason" is null))
);
--> statement-breakpoint
ALTER TABLE "legal_holds" ADD CONSTRAINT "legal_holds_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "legal_holds" ADD CONSTRAINT "legal_holds_placed_by_users_id_fk" FOREIGN KEY ("placed_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "legal_holds" ADD CONSTRAINT "legal_holds_released_by_users_id_fk" FOREIGN KEY ("released_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "legal_holds_active_idx" ON "legal_holds" USING btree ("subject_type","subject_id") WHERE "legal_holds"."released_at" is null;--> statement-breakpoint
CREATE INDEX "legal_holds_branch_id_idx" ON "legal_holds" USING btree ("branch_id");--> statement-breakpoint
CREATE INDEX "legal_holds_placed_by_idx" ON "legal_holds" USING btree ("placed_by");--> statement-breakpoint
CREATE INDEX "legal_holds_released_by_idx" ON "legal_holds" USING btree ("released_by");--> statement-breakpoint
CREATE FUNCTION legal_holds_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'legal holds are never deleted' USING ERRCODE = 'SS001';
  END IF;
  IF OLD.released_at IS NOT NULL THEN
    RAISE EXCEPTION 'a released legal hold does not change' USING ERRCODE = 'SS001';
  END IF;
  IF (NEW.subject_type, NEW.subject_id, NEW.document_type, NEW.branch_id, NEW.period_from,
      NEW.period_to, NEW.reference, NEW.reason, NEW.placed_by, NEW.placed_at)
     IS DISTINCT FROM
     (OLD.subject_type, OLD.subject_id, OLD.document_type, OLD.branch_id, OLD.period_from,
      OLD.period_to, OLD.reference, OLD.reason, OLD.placed_by, OLD.placed_at) THEN
    RAISE EXCEPTION 'a legal hold changes only by being released' USING ERRCODE = 'SS001';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER "legal_holds_guard" BEFORE UPDATE OR DELETE ON "legal_holds" FOR EACH ROW EXECUTE FUNCTION legal_holds_guard();
