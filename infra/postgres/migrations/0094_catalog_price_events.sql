-- Record observed base prices from installation forward, never backdate existing prices.
CREATE TABLE catalog_price_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  product_id bigint NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  amount numeric(10,2) NOT NULL,
  available boolean NOT NULL,
  observed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX catalog_price_lookup ON catalog_price_events(product_id,observed_at DESC,id DESC);
--> statement-breakpoint
CREATE FUNCTION observe_catalog_price() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND (OLD.base_price,OLD.status,OLD.stock>0) IS NOT DISTINCT FROM
    (NEW.base_price,NEW.status,NEW.stock>0) THEN RETURN NEW; END IF;
  INSERT INTO catalog_price_events(product_id,amount,available)
  VALUES (NEW.id,NEW.base_price,NEW.status='active' AND NEW.stock>0);
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER product_price_observation AFTER INSERT OR UPDATE OF base_price,status,stock ON products
FOR EACH ROW EXECUTE FUNCTION observe_catalog_price();
--> statement-breakpoint
INSERT INTO catalog_price_events(product_id,amount,available)
SELECT id,base_price,status='active' AND stock>0 FROM products;
