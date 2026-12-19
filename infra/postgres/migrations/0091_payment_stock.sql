-- Old code already decremented stock at creation. New writers opt in explicitly.
ALTER TABLE orders ADD COLUMN deduct_stock_on_payment boolean NOT NULL DEFAULT false;
