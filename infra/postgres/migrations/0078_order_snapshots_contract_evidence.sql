ALTER TABLE "order_items" ADD COLUMN "variant_label" text;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "contract_accepted_ip" text;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "contract_accepted_user_agent" text;--> statement-breakpoint
CREATE INDEX "idx_customers_email_lower" ON "customers" USING btree (lower("email"));