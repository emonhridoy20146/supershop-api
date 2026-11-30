CREATE TABLE "invoice_chain_heads" (
	"terminal_id" uuid PRIMARY KEY NOT NULL,
	"last_seq" bigint DEFAULT 0 NOT NULL,
	"last_hash" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "sale_invoices" ADD COLUMN "chain_seq" bigint;--> statement-breakpoint
ALTER TABLE "sale_invoices" ADD COLUMN "prev_hash" text;--> statement-breakpoint
ALTER TABLE "sale_invoices" ADD COLUMN "hash" text;--> statement-breakpoint
ALTER TABLE "invoice_chain_heads" ADD CONSTRAINT "invoice_chain_heads_terminal_id_terminals_id_fk" FOREIGN KEY ("terminal_id") REFERENCES "public"."terminals"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "sale_invoices" ADD CONSTRAINT "sale_invoices_chain_uq" UNIQUE("terminal_id","chain_seq");--> statement-breakpoint
ALTER TABLE "sale_invoices" ADD CONSTRAINT "sale_invoices_chain_ck" CHECK (("sale_invoices"."chain_seq" is null) = ("sale_invoices"."hash" is null) and ("sale_invoices"."hash" is null) = ("sale_invoices"."prev_hash" is null));