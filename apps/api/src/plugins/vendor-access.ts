type VendorStatus = "pending" | "active" | "suspended" | "banned" | "closed";

// bkz. mağaza denetimi VU-16 (politika varsayılanı): askıya alınan satıcı
// panele kısıtlı modda girer - her şeyi okuyabilir ama yalnız ödenmiş
// siparişlerin teslimatını sürdürebilir. Yasaklı/kapalı hesaplar tamamen kapalı.
export function isVendorSessionAllowed(status: VendorStatus | null): boolean {
  return status === "pending" || status === "active" || status === "suspended";
}

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

// Askıdaki satıcının yapabileceği yazma işlemleri (yöntem + Fastify rota deseni).
// Bunların dışındaki her mutasyon reddedilir (varsayılan: engelle).
const SUSPENDED_WRITE_ALLOWLIST = new Set([
  // Ödenmiş siparişin teslimatı: hazırlanıyor/kargoya verildi/teslim edildi.
  // İptal, rota içinde ayrıca engellenir (bkz. vendor-orders.routes.ts).
  "PATCH /vendor/orders/:id",
  // Yanlış girilen takip numarasının düzeltilmesi (satıcı denetimi I1).
  "PATCH /vendor/orders/:id/tracking",
  "POST /vendor/shipments/:id/ptt/register",
  "POST /vendor/shipments/:id/ptt/refresh",
  // Müşterinin iade süreci askıda kalmasın: iade kararı ve iade kargosunun teslim alındığı.
  "PATCH /vendor/refunds/:id",
  "POST /vendor/refunds/:id/received",
  // bkz. satıcı denetimi I5: askıdaki satıcı destekle (yönetim mesajları)
  // yazışabilir, MEVCUT müşteri konuşmalarını yanıtlayabilir (yeni konuşma
  // açamaz - rota içinde denetlenir, bkz. customer-messaging.routes.ts) ve
  // kendi ürünlerine gelen soruları cevaplayıp cevabını düzeltebilir.
  "POST /vendor/messages",
  "POST /vendor/customer-messages/:customerId",
  "PATCH /vendor/questions/:id",
  // Bildirimleri okundu işaretlemek.
  "PATCH /vendor/notifications/:id",
  "POST /vendor/notifications/mark-all-read",
]);

export function isSuspendedVendorRequestAllowed(method: string, routeUrl: string | undefined): boolean {
  const upper = method.toUpperCase();
  if (READ_METHODS.has(upper)) return true;
  return SUSPENDED_WRITE_ALLOWLIST.has(`${upper} ${routeUrl ?? ""}`);
}

export const SUSPENDED_VENDOR_READONLY_MESSAGE =
  "Mağazanız askıya alındığı için bu işlem yapılamaz. Ödenmiş siparişlerinizi kargolayabilir, iade taleplerini, müşteri mesajlarını ve ürün sorularını yanıtlayabilirsiniz; ayrıntılar için Mesajlar > Yönetimle Mesajlaşma bölümünden destek ekibimize yazın.";
