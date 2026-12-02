-- SUP-05 (D-124): PostgreSQL row-level security as the second layer of supplier isolation.
-- Supplier-portal requests run in a transaction that switches to the NOLOGIN role
-- `supershop_supplier_portal` (SET LOCAL ROLE) and sets `app.supplier_id`; the policies below
-- then return only that supplier's rows. Staff requests run as the application role, which owns
-- the tables and therefore bypasses RLS (RLS is enabled, not forced). The portal role may only
-- read, and only the tables and columns the portal needs.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supershop_supplier_portal') THEN
    CREATE ROLE supershop_supplier_portal NOLOGIN NOSUPERUSER NOINHERIT NOBYPASSRLS;
  END IF;
END
$$;--> statement-breakpoint
GRANT supershop_supplier_portal TO CURRENT_USER;--> statement-breakpoint
GRANT USAGE ON SCHEMA public TO supershop_supplier_portal;--> statement-breakpoint
CREATE OR REPLACE FUNCTION portal_supplier_id() RETURNS uuid
  LANGUAGE sql STABLE
  AS $$ SELECT nullif(current_setting('app.supplier_id', true), '')::uuid $$;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION portal_supplier_id() TO supershop_supplier_portal;--> statement-breakpoint

-- Reference data the documents print (no RLS: not supplier data; column grants keep selling
-- prices and costs out of reach).
GRANT SELECT ON business, branches, units, variant_packs TO supershop_supplier_portal;--> statement-breakpoint
GRANT SELECT (id, product_id, sku, name, status) ON variants TO supershop_supplier_portal;--> statement-breakpoint
GRANT SELECT (id, name, base_unit_id, track_expiry, status) ON products TO supershop_supplier_portal;--> statement-breakpoint
GRANT SELECT (id, batch_no, expiry_date) ON stock_batches TO supershop_supplier_portal;--> statement-breakpoint

-- The supplier's own rows.
GRANT SELECT ON suppliers, supplier_balances, supplier_ledger, supplier_products,
  purchase_orders, purchase_order_items, goods_receipts, goods_receipt_items,
  purchase_returns, purchase_return_items, supplier_payments, supplier_payment_allocations
  TO supershop_supplier_portal;--> statement-breakpoint
GRANT SELECT (id, number, status, party_type, party_id) ON cheques TO supershop_supplier_portal;--> statement-breakpoint
GRANT SELECT (variant_id, qty_milli) ON stock_levels TO supershop_supplier_portal;--> statement-breakpoint
GRANT SELECT (variant_id, qty_milli, returned_milli, sold_at) ON sale_items TO supershop_supplier_portal;--> statement-breakpoint

ALTER TABLE suppliers ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY suppliers_portal ON suppliers FOR SELECT TO supershop_supplier_portal
  USING (id = portal_supplier_id());--> statement-breakpoint

ALTER TABLE supplier_balances ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY supplier_balances_portal ON supplier_balances FOR SELECT TO supershop_supplier_portal
  USING (supplier_id = portal_supplier_id());--> statement-breakpoint

ALTER TABLE supplier_ledger ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY supplier_ledger_portal ON supplier_ledger FOR SELECT TO supershop_supplier_portal
  USING (supplier_id = portal_supplier_id());--> statement-breakpoint

ALTER TABLE supplier_products ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY supplier_products_portal ON supplier_products FOR SELECT TO supershop_supplier_portal
  USING (supplier_id = portal_supplier_id());--> statement-breakpoint

-- Drafts were never sent to the supplier.
ALTER TABLE purchase_orders ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY purchase_orders_portal ON purchase_orders FOR SELECT TO supershop_supplier_portal
  USING (supplier_id = portal_supplier_id() AND status <> 'draft');--> statement-breakpoint

ALTER TABLE purchase_order_items ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY purchase_order_items_portal ON purchase_order_items FOR SELECT TO supershop_supplier_portal
  USING (EXISTS (SELECT 1 FROM purchase_orders o WHERE o.id = purchase_order_id));--> statement-breakpoint

ALTER TABLE goods_receipts ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY goods_receipts_portal ON goods_receipts FOR SELECT TO supershop_supplier_portal
  USING (supplier_id = portal_supplier_id() AND status = 'posted');--> statement-breakpoint

ALTER TABLE goods_receipt_items ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY goods_receipt_items_portal ON goods_receipt_items FOR SELECT TO supershop_supplier_portal
  USING (EXISTS (SELECT 1 FROM goods_receipts r WHERE r.id = goods_receipt_id));--> statement-breakpoint

ALTER TABLE purchase_returns ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY purchase_returns_portal ON purchase_returns FOR SELECT TO supershop_supplier_portal
  USING (supplier_id = portal_supplier_id() AND status = 'posted');--> statement-breakpoint

ALTER TABLE purchase_return_items ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY purchase_return_items_portal ON purchase_return_items FOR SELECT TO supershop_supplier_portal
  USING (EXISTS (SELECT 1 FROM purchase_returns r WHERE r.id = purchase_return_id));--> statement-breakpoint

ALTER TABLE supplier_payments ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY supplier_payments_portal ON supplier_payments FOR SELECT TO supershop_supplier_portal
  USING (supplier_id = portal_supplier_id());--> statement-breakpoint

ALTER TABLE supplier_payment_allocations ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY supplier_payment_allocations_portal ON supplier_payment_allocations FOR SELECT
  TO supershop_supplier_portal
  USING (EXISTS (SELECT 1 FROM supplier_payments p WHERE p.id = supplier_payment_id));--> statement-breakpoint

ALTER TABLE cheques ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY cheques_portal ON cheques FOR SELECT TO supershop_supplier_portal
  USING (party_type = 'supplier' AND party_id = portal_supplier_id());--> statement-breakpoint

-- SUP-06: stock and sales only of the supplier's products, and only when the owner allows it.
ALTER TABLE stock_levels ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY stock_levels_portal ON stock_levels FOR SELECT TO supershop_supplier_portal
  USING (
    EXISTS (SELECT 1 FROM suppliers s WHERE s.portal_show_stock)
    AND EXISTS (SELECT 1 FROM supplier_products sp WHERE sp.variant_id = stock_levels.variant_id)
  );--> statement-breakpoint

ALTER TABLE sale_items ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY sale_items_portal ON sale_items FOR SELECT TO supershop_supplier_portal
  USING (
    EXISTS (SELECT 1 FROM suppliers s WHERE s.portal_show_stock)
    AND EXISTS (SELECT 1 FROM supplier_products sp WHERE sp.variant_id = sale_items.variant_id)
  );
