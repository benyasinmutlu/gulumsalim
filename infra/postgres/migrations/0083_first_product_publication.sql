ALTER TABLE "products" ADD COLUMN "first_published_at" timestamp (3) with time zone;
--> statement-breakpoint
UPDATE products SET first_published_at = '1970-01-01 00:00:00+00'
WHERE status IN ('active', 'inactive', 'rejected');
--> statement-breakpoint
CREATE FUNCTION preserve_product_first_publication() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    NEW.first_published_at := OLD.first_published_at;
  ELSE
    NEW.first_published_at := NULL;
  END IF;
  IF NEW.status = 'active' AND NEW.first_published_at IS NULL THEN
    NEW.first_published_at := CURRENT_TIMESTAMP;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER products_first_publication
BEFORE INSERT OR UPDATE OF status, first_published_at ON products
FOR EACH ROW EXECUTE FUNCTION preserve_product_first_publication();
