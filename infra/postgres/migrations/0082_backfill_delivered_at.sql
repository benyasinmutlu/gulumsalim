-- 14 günlük cayma süresi (PF-10) ve satıcı hakedişi teslim tarihinden sayılır.
-- delivered_at 0077 ile eklendi; ondan önce teslim edilen kalemlerde boş kaldı
-- ve bu kalemler için süre hiç başlamıyordu (süresiz iade). Kazanç kaydı teslim
-- anında yazıldığından (vendor-orders.service.ts) teslim anı oradan alınır.
UPDATE "order_items" oi
SET "delivered_at" = ve."created_at"
FROM "vendor_earnings" ve
WHERE ve."order_item_id" = oi."id"
  AND oi."delivered_at" IS NULL
  AND oi."vendor_status" IN ('delivered', 'refunded');
