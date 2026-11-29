-- Hand-authored SQL for the phase-2 tables (docs/03-database.md §1, §2a): change-feed triggers,
-- append-only ledgers, the no-hard-delete rule (VAT-08), stock_movements partitions, and the
-- default stock locations of the branches that already exist.

-- UUIDv7 for rows created by migrations (the application supplies ids everywhere else, and the
-- API accepts only version-7 ids).
CREATE OR REPLACE FUNCTION uuid_v7() RETURNS uuid
LANGUAGE sql VOLATILE AS $$
  SELECT encode(
    set_bit(
      set_bit(
        overlay(uuid_send(gen_random_uuid())
          placing substring(int8send((extract(epoch FROM clock_timestamp()) * 1000)::bigint) FROM 3)
          FROM 1 FOR 6),
        52, 1),
      53, 1),
    'hex')::uuid;
$$;
--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- sync_version on the tables the desktop POS pulls (docs/08-offline-sync.md §4).

CREATE TRIGGER categories_sync_version BEFORE INSERT OR UPDATE ON categories
  FOR EACH ROW EXECUTE FUNCTION set_sync_version();
--> statement-breakpoint
CREATE TRIGGER brands_sync_version BEFORE INSERT OR UPDATE ON brands
  FOR EACH ROW EXECUTE FUNCTION set_sync_version();
--> statement-breakpoint
CREATE TRIGGER products_sync_version BEFORE INSERT OR UPDATE ON products
  FOR EACH ROW EXECUTE FUNCTION set_sync_version();
--> statement-breakpoint
CREATE TRIGGER variants_sync_version BEFORE INSERT OR UPDATE ON variants
  FOR EACH ROW EXECUTE FUNCTION set_sync_version();
--> statement-breakpoint
CREATE TRIGGER variant_packs_sync_version BEFORE INSERT OR UPDATE ON variant_packs
  FOR EACH ROW EXECUTE FUNCTION set_sync_version();
--> statement-breakpoint
CREATE TRIGGER barcodes_sync_version BEFORE INSERT OR UPDATE ON barcodes
  FOR EACH ROW EXECUTE FUNCTION set_sync_version();
--> statement-breakpoint
CREATE TRIGGER variant_branch_sync_version BEFORE INSERT OR UPDATE ON variant_branch
  FOR EACH ROW EXECUTE FUNCTION set_sync_version();
--> statement-breakpoint
CREATE TRIGGER locations_sync_version BEFORE INSERT OR UPDATE ON locations
  FOR EACH ROW EXECUTE FUNCTION set_sync_version();
--> statement-breakpoint
CREATE TRIGGER stock_levels_sync_version BEFORE INSERT OR UPDATE ON stock_levels
  FOR EACH ROW EXECUTE FUNCTION set_sync_version();
--> statement-breakpoint
CREATE TRIGGER product_images_touch_product AFTER INSERT OR UPDATE OR DELETE ON product_images
  FOR EACH ROW EXECUTE FUNCTION touch_parent_sync_version('products', 'product_id');
--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- Append-only ledgers (SS001). Row triggers on a partitioned table apply to every partition,
-- including the ones created later.

CREATE TRIGGER stock_movements_append_only BEFORE UPDATE OR DELETE ON stock_movements
  FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();
--> statement-breakpoint
CREATE TRIGGER supplier_ledger_append_only BEFORE UPDATE OR DELETE ON supplier_ledger
  FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();
--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- VAT-08 for line tables: a line can be deleted only while its parent document is in one of the
-- listed statuses (or is already gone). Usage:
--   reject_posted_line_delete('goods_receipts', 'goods_receipt_id', 'draft')
--   reject_posted_line_delete('transfers', 'transfer_id')            -- never deletable

CREATE OR REPLACE FUNCTION reject_posted_line_delete() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  parent_id uuid := (to_jsonb(OLD) ->> TG_ARGV[1])::uuid;
  parent_status text;
  parent_found boolean;
BEGIN
  EXECUTE format('SELECT status::text, true FROM %I WHERE id = $1', TG_ARGV[0])
    INTO parent_status, parent_found USING parent_id;
  IF parent_found IS NOT TRUE THEN
    RETURN OLD;
  END IF;
  IF TG_NARGS > 2 THEN
    FOR i IN 2 .. TG_NARGS - 1 LOOP
      IF parent_status = TG_ARGV[i] THEN
        RETURN OLD;
      END IF;
    END LOOP;
  END IF;
  RAISE EXCEPTION 'cannot delete a line of % %: posted documents are kept (VAT-08)',
    TG_ARGV[0], parent_id
    USING ERRCODE = 'SS002';
END;
$$;
--> statement-breakpoint

CREATE TRIGGER purchase_orders_no_delete BEFORE DELETE ON purchase_orders
  FOR EACH ROW EXECUTE FUNCTION reject_posted_delete('status', 'draft');
--> statement-breakpoint
CREATE TRIGGER purchase_order_items_no_delete BEFORE DELETE ON purchase_order_items
  FOR EACH ROW EXECUTE FUNCTION reject_posted_line_delete('purchase_orders', 'purchase_order_id', 'draft');
--> statement-breakpoint
CREATE TRIGGER goods_receipts_no_delete BEFORE DELETE ON goods_receipts
  FOR EACH ROW EXECUTE FUNCTION reject_posted_delete('status', 'draft');
--> statement-breakpoint
CREATE TRIGGER goods_receipt_items_no_delete BEFORE DELETE ON goods_receipt_items
  FOR EACH ROW EXECUTE FUNCTION reject_posted_line_delete('goods_receipts', 'goods_receipt_id', 'draft');
--> statement-breakpoint
CREATE TRIGGER goods_receipt_attachments_no_delete BEFORE DELETE ON goods_receipt_attachments
  FOR EACH ROW EXECUTE FUNCTION reject_posted_line_delete('goods_receipts', 'goods_receipt_id', 'draft');
--> statement-breakpoint
CREATE TRIGGER purchase_returns_no_delete BEFORE DELETE ON purchase_returns
  FOR EACH ROW EXECUTE FUNCTION reject_posted_delete('status', 'draft');
--> statement-breakpoint
CREATE TRIGGER purchase_return_items_no_delete BEFORE DELETE ON purchase_return_items
  FOR EACH ROW EXECUTE FUNCTION reject_posted_line_delete('purchase_returns', 'purchase_return_id', 'draft');
--> statement-breakpoint
CREATE TRIGGER adjustments_no_delete BEFORE DELETE ON adjustments
  FOR EACH ROW EXECUTE FUNCTION reject_posted_delete('status', 'draft');
--> statement-breakpoint
CREATE TRIGGER adjustment_items_no_delete BEFORE DELETE ON adjustment_items
  FOR EACH ROW EXECUTE FUNCTION reject_posted_line_delete('adjustments', 'adjustment_id', 'draft');
--> statement-breakpoint
CREATE TRIGGER transfers_no_delete BEFORE DELETE ON transfers
  FOR EACH ROW EXECUTE FUNCTION reject_posted_delete();
--> statement-breakpoint
CREATE TRIGGER transfer_items_no_delete BEFORE DELETE ON transfer_items
  FOR EACH ROW EXECUTE FUNCTION reject_posted_delete();
--> statement-breakpoint
CREATE TRIGGER transfer_item_batches_no_delete BEFORE DELETE ON transfer_item_batches
  FOR EACH ROW EXECUTE FUNCTION reject_posted_delete();
--> statement-breakpoint
CREATE TRIGGER stock_counts_no_delete BEFORE DELETE ON stock_counts
  FOR EACH ROW EXECUTE FUNCTION reject_posted_delete();
--> statement-breakpoint
CREATE TRIGGER stock_count_items_no_delete BEFORE DELETE ON stock_count_items
  FOR EACH ROW EXECUTE FUNCTION reject_posted_delete();
--> statement-breakpoint
CREATE TRIGGER repacks_no_delete BEFORE DELETE ON repacks
  FOR EACH ROW EXECUTE FUNCTION reject_posted_delete();
--> statement-breakpoint
CREATE TRIGGER repack_items_no_delete BEFORE DELETE ON repack_items
  FOR EACH ROW EXECUTE FUNCTION reject_posted_delete();
--> statement-breakpoint
CREATE TRIGGER stock_relocations_no_delete BEFORE DELETE ON stock_relocations
  FOR EACH ROW EXECUTE FUNCTION reject_posted_delete();
--> statement-breakpoint
CREATE TRIGGER stock_relocation_items_no_delete BEFORE DELETE ON stock_relocation_items
  FOR EACH ROW EXECUTE FUNCTION reject_posted_delete();
--> statement-breakpoint
CREATE TRIGGER price_changes_no_delete BEFORE DELETE ON price_changes
  FOR EACH ROW EXECUTE FUNCTION reject_posted_delete();
--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- Monthly partitions of the stock ledger.

SELECT ensure_monthly_partitions('stock_movements', 1, 3);
--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- Every branch has a sales floor (default, sellable), a backroom and a damaged-goods location
-- (INV-02). New branches get theirs from the API; this covers the branches created before.

INSERT INTO locations (id, branch_id, code, name, type, is_sellable, is_default)
SELECT uuid_v7(), b.id, l.code, l.name, l.type::location_type, l.is_sellable, l.is_default
FROM branches b
CROSS JOIN (VALUES
  ('FLOOR', 'Sales floor', 'floor', true, true),
  ('BACK', 'Backroom', 'backroom', false, false),
  ('DMG', 'Damaged goods', 'damaged', false, false)
) AS l(code, name, type, is_sellable, is_default)
ON CONFLICT (branch_id, code) DO NOTHING;
