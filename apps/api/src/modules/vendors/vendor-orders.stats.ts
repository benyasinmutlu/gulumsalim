export interface VendorOrderStats {
  total: number;
  pending: number;
  processing: number;
  shipped: number;
  delivered: number;
  cancelled: number;
  // Gerçekleşen ciro: kazanç teslimatta hesaba geçtiği için (bkz.
  // vendor-orders.service.ts markDeliveredAndCreditEarning) yalnız teslim
  // edilen kalemlerin tutarı toplanır.
  revenue: number;
}

export interface OrderStatsInput {
  vendorStatus: string;
  total: string;
}

// Satıcı sipariş özeti (bkz. kullanıcı isteği: "analiz"). Filtrelenmemiş tüm
// paid kalem listesinden SAF olarak hesaplanır - infra gerektirmeden test
// edilebilir ve tek DB sorgusunu yeniden kullanır.
export function computeOrderStats(rows: readonly OrderStatsInput[]): VendorOrderStats {
  const acc: VendorOrderStats = {
    total: 0,
    pending: 0,
    processing: 0,
    shipped: 0,
    delivered: 0,
    cancelled: 0,
    revenue: 0,
  };
  for (const row of rows) {
    acc.total += 1;
    switch (row.vendorStatus) {
      case "pending":
        acc.pending += 1;
        break;
      case "processing":
        acc.processing += 1;
        break;
      case "shipped":
        acc.shipped += 1;
        break;
      case "delivered":
        acc.delivered += 1;
        acc.revenue += Number(row.total) || 0;
        break;
      case "cancelled":
        acc.cancelled += 1;
        break;
    }
  }
  return acc;
}

// bkz. mağaza denetimi VB-7: herkese açık "%X Başarılı Satıcı" rozeti. Para
// iadesi tamamlanan kalem order_items.vendorStatus='refunded' olur (artık
// 'delivered' DEĞİL), bu yüzden eski "teslim edilmiş VE iade edilmiş" sayacı
// yapısal olarak hep 0'dı ve rozet hep %100 gösteriyordu. Payda teslim
// edilen + iade edilen kalemler, başarısızlık iade edilen kalemlerdir.
// Sonuç 0-100 arası, tek ondalıklı yüzde (route sözleşmesi aynı kalır);
// hiç sonuçlanmış kalem yoksa null.
export function computeVendorSuccessRate(deliveredCount: number, refundedCount: number): number | null {
  const settled = deliveredCount + refundedCount;
  if (settled <= 0) return null;
  return Math.round((deliveredCount / settled) * 1000) / 10;
}
