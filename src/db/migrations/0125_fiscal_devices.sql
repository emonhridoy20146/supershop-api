CREATE TYPE "public"."fiscal_device_mode" AS ENUM('sdc', 'efd', 'pki', 'simulator');--> statement-breakpoint
CREATE TYPE "public"."fiscal_device_status" AS ENUM('active', 'retired');--> statement-breakpoint
CREATE TYPE "public"."fiscal_doc_type" AS ENUM('sale', 'return', 'void');--> statement-breakpoint
CREATE TYPE "public"."fiscal_receipt_status" AS ENUM('queued', 'signed', 'failed');--> statement-breakpoint
CREATE TABLE "fiscal_devices" (
	"id" uuid PRIMARY KEY NOT NULL,
	"branch_id" uuid NOT NULL,
	"terminal_id" uuid,
	"mode" "fiscal_device_mode" NOT NULL,
	"name" text NOT NULL,
	"serial_no" text NOT NULL,
	"nbr_registration_no" text,
	"key_enc" text,
	"certificate_pem" text,
	"key_rotated_at" timestamp with time zone,
	"status" "fiscal_device_status" DEFAULT 'active' NOT NULL,
	"retired_at" timestamp with time zone,
	"retire_reason" text,
	"last_seen_at" timestamp with time zone,
	"last_error" text,
	"created_by" uuid NOT NULL,
	"updated_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "fiscal_devices_serial_uq" UNIQUE("mode","serial_no"),
	CONSTRAINT "fiscal_devices_key_ck" CHECK (("fiscal_devices"."mode" = 'pki') = ("fiscal_devices"."key_enc" is not null)),
	CONSTRAINT "fiscal_devices_sdc_ck" CHECK ("fiscal_devices"."mode" <> 'sdc' or "fiscal_devices"."terminal_id" is not null),
	CONSTRAINT "fiscal_devices_retired_ck" CHECK (("fiscal_devices"."status" = 'retired') = ("fiscal_devices"."retired_at" is not null) and ("fiscal_devices"."retired_at" is null) = ("fiscal_devices"."retire_reason" is null))
);
--> statement-breakpoint
CREATE TABLE "fiscal_receipts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"branch_id" uuid NOT NULL,
	"device_id" uuid NOT NULL,
	"doc_type" "fiscal_doc_type" NOT NULL,
	"doc_id" uuid NOT NULL,
	"doc_no" text NOT NULL,
	"doc_at" timestamp with time zone NOT NULL,
	"payload" jsonb NOT NULL,
	"payload_hash" text NOT NULL,
	"status" "fiscal_receipt_status" DEFAULT 'queued' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone,
	"approval_code" text,
	"device_ref" text,
	"signed_payload" text,
	"signed_at" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "fiscal_receipts_doc_uq" UNIQUE("doc_type","doc_id"),
	CONSTRAINT "fiscal_receipts_signed_ck" CHECK (("fiscal_receipts"."status" = 'signed') = ("fiscal_receipts"."approval_code" is not null and "fiscal_receipts"."signed_at" is not null and "fiscal_receipts"."signed_payload" is not null and "fiscal_receipts"."device_ref" is not null)),
	CONSTRAINT "fiscal_receipts_attempts_ck" CHECK ("fiscal_receipts"."attempts" >= 0)
);
--> statement-breakpoint
ALTER TABLE "fiscal_devices" ADD CONSTRAINT "fiscal_devices_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "fiscal_devices" ADD CONSTRAINT "fiscal_devices_terminal_id_terminals_id_fk" FOREIGN KEY ("terminal_id") REFERENCES "public"."terminals"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "fiscal_devices" ADD CONSTRAINT "fiscal_devices_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "fiscal_devices" ADD CONSTRAINT "fiscal_devices_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "fiscal_receipts" ADD CONSTRAINT "fiscal_receipts_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "fiscal_receipts" ADD CONSTRAINT "fiscal_receipts_device_id_fiscal_devices_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."fiscal_devices"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE UNIQUE INDEX "fiscal_devices_active_place_uq" ON "fiscal_devices" USING btree ("branch_id",coalesce("terminal_id", '00000000-0000-0000-0000-000000000000'::uuid)) WHERE "fiscal_devices"."status" = 'active';--> statement-breakpoint
CREATE INDEX "fiscal_devices_terminal_idx" ON "fiscal_devices" USING btree ("terminal_id");--> statement-breakpoint
CREATE INDEX "fiscal_devices_created_by_idx" ON "fiscal_devices" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "fiscal_devices_updated_by_idx" ON "fiscal_devices" USING btree ("updated_by");--> statement-breakpoint
CREATE INDEX "fiscal_receipts_device_idx" ON "fiscal_receipts" USING btree ("device_id","status","created_at");--> statement-breakpoint
CREATE INDEX "fiscal_receipts_branch_idx" ON "fiscal_receipts" USING btree ("branch_id","created_at");--> statement-breakpoint
CREATE INDEX "fiscal_receipts_due_idx" ON "fiscal_receipts" USING btree ("next_attempt_at") WHERE "fiscal_receipts"."status" = 'queued';
--> statement-breakpoint
-- A signed fiscal receipt is final (D-187); no receipt is ever deleted.
CREATE OR REPLACE FUNCTION reject_signed_fiscal_update() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'signed' THEN
    RAISE EXCEPTION 'cannot change fiscal receipt %: it is signed', OLD.id USING ERRCODE = 'SS003';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER fiscal_receipts_signed_final BEFORE UPDATE ON fiscal_receipts
  FOR EACH ROW EXECUTE FUNCTION reject_signed_fiscal_update();
--> statement-breakpoint
CREATE TRIGGER fiscal_receipts_no_delete BEFORE DELETE ON fiscal_receipts
  FOR EACH ROW EXECUTE FUNCTION reject_posted_delete();
