ALTER TABLE "products" ADD COLUMN "package_units" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "order_items" ADD COLUMN "package_units" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "product_package_units_check" CHECK ("products"."package_units" BETWEEN 1 AND 100);--> statement-breakpoint
ALTER TABLE "order_items" ADD CONSTRAINT "order_item_package_units_check" CHECK ("order_items"."package_units" BETWEEN 1 AND 100);
--> statement-breakpoint
CREATE FUNCTION enforce_published_package_units() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.first_published_at IS NOT NULL AND NEW.package_units IS DISTINCT FROM OLD.package_units THEN
    RAISE EXCEPTION 'Published package units cannot change' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER products_package_units_lock
BEFORE UPDATE OF package_units ON products
FOR EACH ROW EXECUTE FUNCTION enforce_published_package_units();
