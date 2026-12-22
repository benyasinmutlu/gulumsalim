-- iyzico basket v2: net item prices + one shipping basket item per vendor (order_shipping_charges),
-- per-item platform discount share, basket version per order (existing rows stay 1 = legacy basket),
-- shipping_refund.completed accounting event. Journal "when" sits right after 0100 and before the
-- reserved 0091–0099 branch migrations (same rule as 0100).
CREATE TABLE "order_shipping_charges" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "order_shipping_charges_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"order_id" bigint NOT NULL,
	"vendor_id" bigint NOT NULL,
	"amount" numeric(10, 2) NOT NULL,
	"payment_item_ref" text NOT NULL,
	"payment_transaction_id" text,
	"paid_amount" numeric(10, 2),
	"refund_status" text DEFAULT 'none' NOT NULL,
	"refund_requested_at" timestamp (3) with time zone,
	"refunded_amount" numeric(10, 2),
	"provider_refund_ref" text,
	"refunded_at" timestamp (3) with time zone,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "order_shipping_charge_amount_check" CHECK ("order_shipping_charges"."amount" > 0 AND ("order_shipping_charges"."paid_amount" IS NULL OR "order_shipping_charges"."paid_amount" >= 0) AND ("order_shipping_charges"."refunded_amount" IS NULL OR "order_shipping_charges"."refunded_amount" > 0)),
	CONSTRAINT "order_shipping_charge_refund_status_check" CHECK ("order_shipping_charges"."refund_status" IN ('none', 'pending', 'refunding', 'refunded'))
);
--> statement-breakpoint
ALTER TABLE "accounting_outbox" DROP CONSTRAINT "accounting_outbox_event_type_check";--> statement-breakpoint
ALTER TABLE "accounting_outbox" DROP CONSTRAINT "accounting_outbox_aggregate_type_check";--> statement-breakpoint
ALTER TABLE "order_items" ADD COLUMN "platform_discount" numeric(10, 2) DEFAULT '0.00' NOT NULL;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "payment_basket_version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "order_shipping_charges" ADD CONSTRAINT "order_shipping_charges_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_shipping_charges" ADD CONSTRAINT "order_shipping_charges_vendor_id_vendors_id_fk" FOREIGN KEY ("vendor_id") REFERENCES "public"."vendors"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uniq_order_shipping_charges_order_vendor" ON "order_shipping_charges" USING btree ("order_id","vendor_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uniq_order_shipping_charges_payment_item_ref" ON "order_shipping_charges" USING btree ("payment_item_ref");--> statement-breakpoint
CREATE INDEX "idx_order_shipping_charges_refund_queue" ON "order_shipping_charges" USING btree ("refund_status","refund_requested_at") WHERE "order_shipping_charges"."refund_status" IN ('pending', 'refunding');--> statement-breakpoint
ALTER TABLE "order_items" ADD CONSTRAINT "order_item_platform_discount_check" CHECK ("order_items"."platform_discount" >= 0);--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "order_payment_basket_version_check" CHECK ("orders"."payment_basket_version" IN (1, 2));--> statement-breakpoint
ALTER TABLE "accounting_outbox" ADD CONSTRAINT "accounting_outbox_event_type_check" CHECK ("accounting_outbox"."event_type" IN ('order.paid', 'order_item.cancelled_after_payment', 'order_item.delivered', 'refund.completed', 'payout.paid', 'payment.orphaned', 'vendor_adjustment.recorded', 'vendor_adjustment.reversed', 'ai_usage.charged', 'shipping_refund.completed'));--> statement-breakpoint
ALTER TABLE "accounting_outbox" ADD CONSTRAINT "accounting_outbox_aggregate_type_check" CHECK ("accounting_outbox"."aggregate_type" IN ('order', 'order_item', 'refund', 'payout', 'vendor_adjustment', 'ai_generation_job', 'order_shipping_charge'));