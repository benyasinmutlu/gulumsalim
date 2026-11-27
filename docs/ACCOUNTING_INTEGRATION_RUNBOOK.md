# Muhasebe entegrasyonu işletim notu (Faz 1: sağlayıcıdan bağımsız temel)

Muhasebe / e-belge sağlayıcısı henüz seçilmedi. Bu fazın amacı iki şey:

1. Bu sürüm yayına alındığı andan itibaren hiçbir finansal olay kaybolmasın.
2. Sağlayıcı seçildiğinde geriye yalnız bir adapter yazmak kalsın.

Finansal olaylar `accounting_outbox` tablosuna, durumu değiştiren iş
transaction'ının İÇİNDE yazılır: iş kaydı commit olduysa olay da vardır,
rollback olduysa olay da yoktur. Worker kapalıyken de olaylar birikir.

## Yapılandırma

Secret'lar repoya yazılmaz; API servisinin secret ortamında (systemd
EnvironmentFile) tanımlanır. Hiçbiri tanımlı değilse API normal açılır.

```dotenv
ACCOUNTING_ENABLED=false        # outbox worker'ı; olay yazımı bundan bağımsız, hep açık
ACCOUNTING_PROVIDER=            # kayıtlı adapter adı (bugün kayıtlı adapter YOK)
ACCOUNTING_DRY_RUN=true         # true iken worker claim etmez, durum değiştirmez, yalnız loglar
ACCOUNTING_POLL_INTERVAL_MS=15000
ACCOUNTING_BATCH_SIZE=25
```

Worker yalnız `ACCOUNTING_ENABLED=true` VE `ACCOUNTING_PROVIDER` kayıtlı bir
adapter'a çözüldüğünde başlar. Bugün kayıt boş olduğu için `ACCOUNTING_ENABLED=true`
yalnız bir uyarı logu üretir. Sağlayıcıya özel kimlik bilgileri (API anahtarı,
OAuth istemcisi, firma kodu, `*_ENV=test|production`) adapter ile birlikte
`config/env.ts` içine PTT deseninde opsiyonel olarak eklenir.

## Kaydedilen veri

| Alan | Ne zaman yazılır | Not |
|---|---|---|
| `orders.paid_at` | `markOrderPaid` pending→paid | e-Arşiv ödeme tarihi; eski siparişlerde null |
| `order_items.paid_amount` | `markOrderPaid` | Doğrulanmış iyzico `itemTransactions[].paidPrice`; okunamayan/2 haneyi aşan değer yazılmaz (null) |
| `order_items.delivered_at` | satıcı kalemi "teslim edildi" yapınca | |
| `order_items.cancelled_at` | satıcı iptali ve ödeme başarısız (tüm kalemler) | |
| `order_refunds.source` | iade kaydı açılınca | `customer` (varsayılan), `vendor_cancel`, `admin` (ayrıldı) |
| `order_refunds.refunded_amount` | claim'de istenen tutar; başarıda iyzico'nun imzalı tutarı | yeniden açılan claim'de temizlenir; rapor için yalnız `status='refunded'` |
| `order_refunds.provider_refund_ref` | claim'de bu isteğin iyzico `conversationId`'si | iyzico iade yanıtında ayrı bir iade kimliği yok; panelde arama için |

Tutarlar payload'da kesin ondalık string'dir (`"149.90"`), float değildir;
tarihler ISO-8601 UTC'dir. Belge tarihi Europe/Istanbul gününe göre mapper'da
hesaplanmalıdır.

## Olay kataloğu

Anahtarlar deterministiktir ve `idempotency_key` UNIQUE'tir (`ON CONFLICT DO NOTHING`).

| Olay | Anahtar | Yazıldığı yer | Payload |
|---|---|---|---|
| `order.paid` | `order.paid:{orderId}` | `order.repository.ts markOrderPaid` | orderId, orderNumber, customerId, paidAt, paymentProvider, paymentId, currency, subtotal, discountAmount, shippingFee, total, couponId, campaignId, items[] (orderItemId, vendorId, productId, variantId, quantity, unitPrice, total, paidAmount, paymentTransactionId) |
| `order_item.cancelled_after_payment` | `order_item.cancelled_after_payment:{orderItemId}` | `vendor-orders.repository.ts updateVendorOrderItemStatus` (yalnız ödenmiş sipariş) | orderItemId, orderId, vendorId, quantity, total, paidAmount, cancelledAt, cancelledBy=`vendor`, refundId, currency |
| `order_item.delivered` | `order_item.delivered:{orderItemId}` | `vendor-orders.service.ts markDeliveredAndCreditEarning` | orderItemId, orderId, vendorId, deliveredAt, total, paidAmount, commissionRate, grossAmount, commissionAmount, netAmount, currency |
| `refund.completed` | `refund.completed:{refundId}` | `admin-refunds.repository.ts commitRefundRelease` ve `confirmRefundReleaseAfterProviderCheck` | refundId, orderItemId, orderId, vendorId, customerId, source, refundedAmount, amountSource (`provider_response` / `requested_amount` / `legacy_item_total`), providerRefundRef, providerPaymentId, confirmation (`provider_response` / `manual_provider_check`), refundedAt, vendorWalletDebit, currency |
| `payout.paid` | `payout.paid:{payoutId}` | `admin-payouts.service.ts approvePayout` (artık transaction içinde) | payoutId, vendorId, amount, transferReference, requestedAt, paidAt, processedBy, currency |
| `payment.orphaned` | `payment.orphaned:{orderId}:{paymentId}` | `checkout.service.ts handlePaymentCallback` (sipariş failed iken doğrulanmış SUCCESS) | orderId, orderNumber, paymentId, paidPrice, price, orderPaymentStatus, detectedAt, currency |

`payment.orphaned` dışındaki olaylar `pending` başlar. `payment.orphaned`
`needs_review` başlar: worker onu hiçbir zaman otomatik işlemez.

`markOrderPaymentFailed` olay yazmaz (para çekilmedi). Admin'in ödenmiş bir
kalemi iptal ettiği bir yol bugün yoktur (admin sipariş ekranları salt okunur).

## Outbox durumları

- `pending`: işlenmeyi bekliyor.
- `processing`: bir worker lease (`lease_expires_at`) ve `claim_token` ile işliyor.
- `done`: sağlayıcıya yansıdı; dış kimlikler `accounting_external_refs`'te.
- `failed`: kalıcı hata veya deneme hakkı (8) bitti; admin incelemeli.
- `unknown_outcome`: dış çağrının sonucu belirsiz; tekrar GÖNDERİLMEZ, bir sonraki
  denemede adapter önce idempotency anahtarıyla sorgular.
- `needs_review`: insan kararı gerekir (ör. geç gelen ödeme).
- `skipped`: adapter bu olay için belge üretilmeyeceğini bildirdi.

Aynı siparişe ait (`order_id`) daha eski bir olay `pending`, `processing`,
`unknown_outcome`, `failed` veya `needs_review` iken o siparişin yeni olayları
bekler; iade belgesi satış belgesinden önce gitmez. `last_error` yalnız güvenli
kod/açıklama tutar (≤500 karakter).

## Güvenli işleme akışı

1. Worker `FOR UPDATE SKIP LOCKED` ile olay claim eder (`claim_token` + lease).
2. Dış çağrı hiçbir DB transaction'ının içinde yapılmaz.
3. Sonuç yalnız aynı `claim_token` ile yazılır; lease'ini kaybeden worker hiçbir şey yazamaz.
4. Zaman aşımı/bağlantı kopması (`AccountingError.unknownOutcome`) ve beklenmeyen
   her hata `unknown_outcome` sayılır. Lease'i dolmuş `processing` kaydı da
   yeniden alınırken `mustReconcile=true` ile adapter'a verilir.
5. Sağlayıcı başarılı döndüğü halde yerel referans yazılamazsa olay
   `needs_review`'a alınır; çift belge riski nedeniyle tekrar gönderilmez.
6. Dry-run'da olaylar claim edilmez ve durumları değişmez; canlıya geçince aynı
   olaylar yine işlenir.

## Sağlayıcı bağlama adımları

1. `apps/api/src/modules/accounting/providers/<ad>.client.ts`: `AccountingProvider`
   arayüzünü uygulayan saf istemci (PttClient deseni: enjekte edilebilir
   `fetchImpl`, zaman aşımı, secret maskeleme, ağ çağrısından önce doğrulama).
   `syncEvent` her olayı belgeye eşler (KDV ayrıştırma ve indirim/kargo dağıtımı
   tam sayı kuruşta, largest-remainder ile), `dryRun` iken yazma yapmaz,
   `mustReconcile` iken önce sağlayıcıda sorgular.
2. Hataları `AccountingError(message, code, unknownOutcome, retryable)` ile sınıflandır.
3. `accounting.provider.ts` içindeki `ACCOUNTING_PROVIDERS` kaydına tek satır ekle.
4. Sağlayıcı secret'larını `config/env.ts`'e opsiyonel olarak ekle (boşsa boot kırılmaz).
5. `providers/<ad>.client.test.ts`: fetch-mock testleri (doğrulama, sınıflandırma,
   maskeleme, tekrar gönderimde idempotent davranış).
6. `ACCOUNTING_ENABLED=true`, `ACCOUNTING_DRY_RUN=true` ile gölge çalıştırma;
   muhasebeci örnek belgeleri onaylayınca `ACCOUNTING_DRY_RUN=false`.

## İade ve ödeme akışındaki değişiklikler

- **Satıcı iptali (B3):** Satıcı ödenmiş bir kalemi iptal edince aynı
  transaction'da `source='vendor_cancel'`, `status='item_received'` bir iade kaydı
  açılır ve admin İadeler ekranında "Satıcı İptali" etiketiyle "Parayı İade Et"
  kuyruğuna düşer. Para iadesi otomatik yapılmaz.
- **İade tutarı (B4):** Gönderilen tutar `min(kalem toplamı, paid_amount)`;
  `paid_amount` yoksa eski davranış (kalem toplamı). Kargo payı otomatik iade
  edilmez (açık karar).
- **Geç gelen ödeme (H1):** Mutabakat siparişi `failed` yaptıktan sonra gelen
  doğrulanmış başarılı ödeme error seviyesinde loglanır ve `payment.orphaned`
  olarak yazılır. Sipariş yeniden açılmaz, otomatik iade yapılmaz. Admin İadeler
  ekranındaki "Eşleşmeyen Ödemeler" kartından iyzico panelini kontrol edip elle
  iade eder ve "İncelendi" ile notunu kaydeder (denetim loguna yazılır).

## Admin uçları

- `GET /admin/accounting/outbox?status=&eventType=`: son olaylar, durum sayıları, worker ayarları.
- `GET /admin/accounting/orphaned-payments`: geç gelen ödemeler.
- `POST /admin/accounting/outbox/:id/acknowledge` (`{ note }`, CSRF): inceleme notu;
  olay durumunu değiştirmez, para hareketi tetiklemez.
- `GET /admin/unread-summary`: `orphanedPayments` ve `refundAttention`
  (admin onayı bekleyen iadeler + incelenmemiş geç ödemeler; İadeler menü rozeti).

## Geriye dönük doldurma (backfill) planı

Henüz script yazılmadı; sağlayıcı ve kesim tarihi belli olunca
`apps/api/src/scripts/accounting-backfill.ts --from --to --dry-run` olarak eklenir:

1. **Önce sor:** Geçmiş siparişler elle veya satıcılar tarafından faturalandı mı?
   Faturalandıysa yeniden kesilmez; yalnız `accounting_external_refs`'e içe aktarılır.
2. Canlı akışla AYNI builder'lar ve AYNI anahtarlar kullanılır
   (`accounting-events.ts`); tekrar çalıştırmak `ON CONFLICT DO NOTHING` ile no-op'tur.
3. Kaynaklar: `orders.payment_status='paid'` → `order.paid`; ödenmiş siparişte
   `vendor_status='cancelled'` kalemler → `order_item.cancelled_after_payment`;
   `vendor_earnings` → `order_item.delivered`; `order_refunds.status='refunded'` →
   `refund.completed`; `vendor_payouts.status='paid'` → `payout.paid`.
4. Eski kayıtlarda `paid_at`, `paid_amount`, `delivered_at`, `refunded_amount`
   yoktur: tarih yerine en yakın kayıt (`created_at`, `vendor_earnings.created_at`,
   `refunded_at`, `processed_at`) kullanılır ve payload'da tahmin olduğu işaretlenir;
   eksik/şüpheli kayıtlar `needs_review` ile yazılır. iyzico raporu varsa tutar ve
   tarih ondan alınır.
5. `ACCOUNTING_SYNC_START_AT` benzeri bir kesim tarihi ile canlı ve geçmiş olaylar ayrılır.

## Bilinçli olarak yapılmayanlar / açık kararlar

- Otomatik iyzico iadesi yok (satıcı iptali, geç ödeme dahil).
- Geç ödemede `failed→paid` geçişi yok; mutabakat eşiği (15 dk) değiştirilmedi.
  iyzico CF token ömrü doğrulanınca eşiğin bunun üzerine çıkarılması önerilir.
- Kargo payının iadesi, KDV, fatura tarafı ve komisyon faturası muhasebeci kararına bağlı.
- Satıcı iptalinde müşteriye bildirim gönderilmiyor (mevcut davranış).

## Açık sorular (denetim raporu §9'dan aynen)

### Accountant / legal (decides the data model)
1. **Who is the invoicing party for product sales?**
   - Policy and contract say business vendors invoice the buyer (`docs/7-…docx` §5; `mesafeli satış sözleşmesi revize.docx` §2.2).
   - But iyzico runs as a plain merchant, so the platform receives 100% of the funds.
   - Is iyzico Pazaryeri (submerchant) required for the "havuz hesabı" model, or does the platform become the seller for tax purposes?
2. **Platform commission invoice:**
   - per order, per payout, or monthly?
   - Is 10% KDV-inclusive or exclusive?
   - Is the base the pre-discount gross (current code), the amount paid, or including shipping?
   - Credit note on refunds?
3. **Shipping fee:**
   - Platform revenue invoiced by the platform to the buyer (e-Arşiv), or passed to the vendor's invoice?
   - What VAT rate?
   - How is the PTT cost (single platform contract) booked?
4. **Discounts:** coupons and campaigns are platform-funded in code (vendor earns on full price). How should they appear on the vendor's invoice to the buyer, and in platform books? Who funds vendor-scoped campaigns?
5. **VAT rates** per category (giyim, ayakkabı, çanta, aksesuar…). Confirm all catalog prices are KDV dahil.
6. **Individual (2nd-hand) sellers:**
   - Is the "Sipariş Özeti Formu" enough?
   - Is any gider pusulası or e-SMM needed?
   - **E-commerce withholding** (GVK 94/1-20): rate, base, and does it apply to individual vs business sellers? Muhtasar reporting?
7. **Buyer identity:**
   - Is TCKN mandatory on e-Arşiv?
   - When is the `11111111111` fallback allowed?
   - Foreign/passport buyers?
   - Corporate buyers: e-Fatura if registered?
8. **Returns:**
   - e-Arşiv cancellation vs iade faturası vs credit note?
   - Partial refunds (değer azalışı)?
   - Must shipping be refunded on cayma?
9. **Invoice timing:** at payment, shipment or delivery? Cancellation before shipping: never issue, or cancel?
10. **iyzico:** booking of iyzico commission and settlement timing (valör). Which bank accounts?
11. **Hakediş:**
    - Implement the 14-day hold and 15-day payout from policy?
    - Is the payout a tediye against the vendor cari, netted with commission invoices?
    - Must the IBAN holder match the TCKN/VKN?
12. **History:** were past orders already invoiced (manually or by vendors)? Cutover date?

### Provider
1. API style (REST/SOAP), auth (OAuth2 client-credentials / API key / user-pass), sandbox URL and test company, rate limits, timeouts.
2. Is it a GİB özel entegratör for e-Fatura and e-Arşiv itself, or does it need a separate integrator? Is there a mükellef (taxpayer) lookup endpoint with GB/PK alias?
3. **Idempotency:** client-supplied UUID/ETTN or idempotency key? Duplicate behaviour? Query by our reference after a timeout?
4. Numbering: provider-assigned series, or ours? Gapless guarantees?
5. Multi-issuer: can the platform account issue documents on behalf of vendors (marketplace sub-accounts), or must each vendor connect their own account (per-vendor encrypted creds, like `vendor_channel_credentials`)?
6. e-Arşiv internet-sale fields support (payment method, platform URL, payment date, carrier name/VKN, ship date).
7. Return / cancel / credit-note endpoints. Webhooks for GİB status. PDF/HTML retrieval. E-mail delivery to the buyer.
8. Contact (cari) and product/service master requirements. Tax office code list. Unit codes.
9. Cash or collection records (tahsilat/tediye) for payouts and iyzico settlements? Bank account mapping?
10. Error code catalogue, retry guidance, SLA, KVKK/data residency.
