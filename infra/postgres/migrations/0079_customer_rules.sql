ALTER TABLE "order_refunds" DROP CONSTRAINT "order_refund_source_check";--> statement-breakpoint
ALTER TABLE "coupons" ADD COLUMN "customer_id" bigint;--> statement-breakpoint
ALTER TABLE "coupons" ADD COLUMN "source_order_id" bigint;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "contract_buyer_copy" text;--> statement-breakpoint
ALTER TABLE "coupons" ADD CONSTRAINT "coupons_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coupons" ADD CONSTRAINT "coupons_source_order_id_orders_id_fk" FOREIGN KEY ("source_order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uniq_coupons_source_order" ON "coupons" USING btree ("source_order_id");--> statement-breakpoint
CREATE INDEX "idx_coupons_customer" ON "coupons" USING btree ("customer_id");--> statement-breakpoint
ALTER TABLE "order_refunds" ADD CONSTRAINT "order_refund_source_check" CHECK ("order_refunds"."source" IN ('customer', 'vendor_cancel', 'admin', 'customer_cancel'));