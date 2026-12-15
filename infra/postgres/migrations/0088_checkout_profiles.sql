ALTER TABLE customer_addresses ADD COLUMN title text;
--> statement-breakpoint
CREATE TABLE customer_billing_profiles (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 customer_id bigint NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
 title text NOT NULL, details jsonb NOT NULL, is_default boolean NOT NULL DEFAULT false,
 UNIQUE(customer_id, title)
);
--> statement-breakpoint
CREATE UNIQUE INDEX one_default_billing ON customer_billing_profiles(customer_id) WHERE is_default;
