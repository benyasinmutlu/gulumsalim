CREATE TABLE "vendor_adjustments" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "vendor_adjustments_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"vendor_id" bigint NOT NULL,
	"kind" text NOT NULL,
	"amount" numeric(10, 2) NOT NULL,
	"settled_amount" numeric(10, 2) DEFAULT '0.00' NOT NULL,
	"order_item_id" bigint,
	"ref_type" text,
	"ref_id" text,
	"reason" text NOT NULL,
	"created_by_admin_id" bigint,
	"status" text DEFAULT 'open' NOT NULL,
	"settled_payout_id" bigint,
	"settled_at" timestamp (3) with time zone,
	"reversed_at" timestamp (3) with time zone,
	"reversed_by_admin_id" bigint,
	"reversal_reason" text,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "vendor_adjustment_kind_check" CHECK ("vendor_adjustments"."kind" IN ('late_shipment_penalty', 'deception_penalty', 'ai_usage', 'refund_clawback', 'manual')),
	CONSTRAINT "vendor_adjustment_status_check" CHECK ("vendor_adjustments"."status" IN ('open', 'settled', 'reversed')),
	CONSTRAINT "vendor_adjustment_amount_check" CHECK ("vendor_adjustments"."amount" > 0 AND "vendor_adjustments"."settled_amount" >= 0 AND "vendor_adjustments"."settled_amount" <= "vendor_adjustments"."amount")
);
--> statement-breakpoint
ALTER TABLE "accounting_outbox" DROP CONSTRAINT "accounting_outbox_event_type_check";--> statement-breakpoint
ALTER TABLE "accounting_outbox" DROP CONSTRAINT "accounting_outbox_aggregate_type_check";--> statement-breakpoint
ALTER TABLE "vendor_payouts" ADD COLUMN "period_key" text;--> statement-breakpoint
ALTER TABLE "vendor_payouts" ADD COLUMN "deducted_amount" numeric(10, 2) DEFAULT '0.00' NOT NULL;--> statement-breakpoint
ALTER TABLE "campaigns" ADD COLUMN "funded_by" text DEFAULT 'vendor' NOT NULL;--> statement-breakpoint
ALTER TABLE "order_items" ADD COLUMN "campaign_discount" numeric(10, 2) DEFAULT '0.00' NOT NULL;--> statement-breakpoint
ALTER TABLE "vendor_earnings" ADD COLUMN "commission_rate" numeric(5, 2);--> statement-breakpoint
ALTER TABLE "vendor_earnings" ADD COLUMN "released_at" timestamp (3) with time zone;--> statement-breakpoint
ALTER TABLE "vendor_adjustments" ADD CONSTRAINT "vendor_adjustments_vendor_id_vendors_id_fk" FOREIGN KEY ("vendor_id") REFERENCES "public"."vendors"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vendor_adjustments" ADD CONSTRAINT "vendor_adjustments_order_item_id_order_items_id_fk" FOREIGN KEY ("order_item_id") REFERENCES "public"."order_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vendor_adjustments" ADD CONSTRAINT "vendor_adjustments_settled_payout_id_vendor_payouts_id_fk" FOREIGN KEY ("settled_payout_id") REFERENCES "public"."vendor_payouts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_vendor_adjustments_vendor_status" ON "vendor_adjustments" USING btree ("vendor_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "uniq_vendor_adjustments_item_penalty" ON "vendor_adjustments" USING btree ("order_item_id","kind") WHERE "vendor_adjustments"."kind" IN ('late_shipment_penalty', 'deception_penalty') AND "vendor_adjustments"."status" <> 'reversed';--> statement-breakpoint
CREATE UNIQUE INDEX "uniq_vendor_payout_period" ON "vendor_payouts" USING btree ("vendor_id","period_key");--> statement-breakpoint
CREATE INDEX "idx_earnings_unreleased" ON "vendor_earnings" USING btree ("vendor_id") WHERE "vendor_earnings"."released_at" IS NULL;--> statement-breakpoint
ALTER TABLE "campaigns" ADD CONSTRAINT "campaign_funded_by_check" CHECK ("campaigns"."funded_by" IN ('vendor', 'platform'));--> statement-breakpoint
ALTER TABLE "accounting_outbox" ADD CONSTRAINT "accounting_outbox_event_type_check" CHECK ("accounting_outbox"."event_type" IN ('order.paid', 'order_item.cancelled_after_payment', 'order_item.delivered', 'refund.completed', 'payout.paid', 'payment.orphaned', 'vendor_adjustment.recorded', 'vendor_adjustment.reversed'));--> statement-breakpoint
ALTER TABLE "accounting_outbox" ADD CONSTRAINT "accounting_outbox_aggregate_type_check" CHECK ("accounting_outbox"."aggregate_type" IN ('order', 'order_item', 'refund', 'payout', 'vendor_adjustment'));--> statement-breakpoint
-- Escrow geçişi: eski modelde kazanç teslim anında cüzdana yazılıyordu. Mevcut
-- kazançlar zaten vendors.wallet_balance içinde olduğundan (ve bir kısmı
-- çekilmiş olabileceğinden) serbest bırakılmış sayılır; yeniden kredilenmez.
-- Canlıda 2026-11-30 itibarıyla son 14 günde ödenmiş sipariş yoktu, yani bu
-- işaretleme politika kuralıyla (teslim + 14 gün) aynı sonucu verir.
UPDATE "vendor_earnings" SET "released_at" = "created_at" WHERE "released_at" IS NULL;--> statement-breakpoint
-- Geçmiş kazançların oranı tutarlardan geri hesaplanır (bilgi amaçlı).
UPDATE "vendor_earnings" SET "commission_rate" = round("commission_amount" * 100 / "gross_amount", 2) WHERE "commission_rate" IS NULL AND "gross_amount" > 0;
