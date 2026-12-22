-- Seller panel orders/shipping/messaging audit fixes (2026-12-22).
-- 1) order_items.in_ptt_package: the items that were put into the shipment's PTT registration
--    (chosen by the seller at registration). Only these are auto-shipped/delivered by PTT tracking;
--    an item cancelled or shipped with another carrier is never credited from PTT's delivery.
--    Backfill: for existing PTT registrations every item of the shipment except those already
--    shipped/delivered with a non-PTT carrier (the old behaviour treated all of them as PTT items).
-- 2) shipments.attention_notified_at: when a stuck PTT shipment (no delivery after N days or a
--    tracking error) was surfaced to the seller once; admin sees the live list in the orders screen.
-- 3) customer_vendor_messages.hidden_for_vendor: seller-side "delete conversation" hides the thread
--    for the seller only; the customer's copy is kept.
ALTER TABLE "order_items" ADD COLUMN "in_ptt_package" boolean DEFAULT false NOT NULL;--> statement-breakpoint
UPDATE "order_items" AS oi
SET "in_ptt_package" = true
FROM "shipments" AS s
WHERE oi."shipment_id" = s."id"
  AND s."provider" = 'ptt'
  AND s."provider_status" IN ('registering', 'registration_pending', 'registered', 'tracking', 'delivered')
  AND NOT (
    oi."vendor_status" IN ('shipped', 'delivered', 'refunded')
    AND oi."tracking_carrier" IS NOT NULL
    AND btrim(oi."tracking_carrier") <> ''
    AND oi."tracking_carrier" NOT ILIKE '%ptt%'
  );--> statement-breakpoint
ALTER TABLE "shipments" ADD COLUMN "attention_notified_at" timestamp (3) with time zone;--> statement-breakpoint
ALTER TABLE "customer_vendor_messages" ADD COLUMN "hidden_for_vendor" boolean DEFAULT false NOT NULL;
