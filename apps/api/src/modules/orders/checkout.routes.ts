import { verifiedNotification } from "./iyzico-webhook";
import { readPresentation } from "./checkout-presentation";
import { FastifyPluginAsync, FastifyReply } from "fastify";
import { z } from "zod";
import { checkoutIdempotencyKeySchema, checkoutSchema, contractPreviewSchema, type SelectedLine } from "./checkout.schemas";
import { lineKey, MAX_CART_LINES } from "../cart/cart.service";
import { hydrateCartKeepingOwnHolds } from "../cart/cart-holds";
import type { CartLine } from "../cart/cart.types";
import { syncCartProductIndex } from "../../lib/cart-product-index";
import { env } from "../../config/env";

// bkz. checkout.schemas.ts selectedLines yorumu - verilmezse sepetin tamamı
// (eski davranış), verilirse sadece eşleşen kalemler işleme alınır.
function filterCartBySelection(cart: CartLine[], selectedLines?: SelectedLine[]): CartLine[] {
  if (!selectedLines || selectedLines.length === 0) return cart;
  const keys = new Set(selectedLines.map((l) => lineKey(l)));
  return cart.filter((c) => keys.has(lineKey(c)));
}
import {
  CHECKOUT_FORM_RESUME_WINDOW_MS,
  CheckoutAttemptClosedError,
  EmailBelongsToAccountError,
  EmptyCartError,
  GuestEmailRequiredError,
  handlePaymentCallback,
  paymentResultQueryState,
  type PaymentResultQueryState,
  IdempotencyConflictError,
  CheckoutInProgressError,
  InsufficientStockError,
  InvalidContractAcceptanceError,
  PaymentInitError,
  previewContract,
  startCheckout,
  UnavailableItemsError,
  ZeroTotalCheckoutError,
} from "./checkout.service";
import { CouponExpiredError, CouponMembersOnlyError, CouponMinOrderError, CouponNotFoundError, CouponUsageLimitError } from "./coupon.service";
import {
  findOrderByNumber,
  findOrderByNumberAndEmail,
  findOrderByNumberForSignedAccess,
  findOrderByPaymentRef,
  findOrdersByCustomer,
} from "./order.repository";
import { createOrderAccessToken, verifyOrderAccessToken } from "./order-access-token";
import { assertPendingOrderCapacity, TooManyPendingOrdersError, trackPendingOrder } from "./checkout-capacity";
import { findOwnResumablePendingOrder } from "./own-pending-orders";
import { buildRequestRateLimiter, ipSubject, sessionSubject } from "./request-rate-limit";

// bkz. satın alma denetimi PF-2: sözleşme önizlemesi girişsiz açık; IP
// sınırına (publicAnalyticsRateLimit) ek olarak oturum başına sınır.
export const CONTRACT_PREVIEW_SESSION_MAX = 20;
// bkz. güvenlik denetimi L2: sipariş no + e-posta ile sorgu (sipariş takip).
export const ORDER_EMAIL_LOOKUP_IP_MAX = 20;

const resumePendingPaymentSchema = z.object({
  orderNumber: z.string().trim().min(1).max(64),
});

export const COUPON_MEMBERS_ONLY_MESSAGE = "Kuponlar yalnız üyelerimize özeldir; kupon kullanmak için giriş yapın veya üye olun.";
const ZERO_TOTAL_MESSAGE =
  "Ödenecek tutar 0 TL olduğu için online ödeme başlatılamıyor. Kuponu kaldırıp tekrar deneyin veya bizimle iletişime geçin.";
const CART_TOO_LARGE_MESSAGE = `Sepetinizde en fazla ${MAX_CART_LINES} farklı ürünle ödeme yapılabilir; lütfen sepetinizi düzenleyin.`;

function couponErrorReply(reply: FastifyReply, err: unknown): boolean {
  if (err instanceof CouponNotFoundError) {
    reply.status(400).send({ error: { message: "Geçersiz kupon kodu" } });
    return true;
  }
  if (err instanceof CouponExpiredError) {
    reply.status(400).send({ error: { message: "Bu kuponun süresi dolmuş" } });
    return true;
  }
  if (err instanceof CouponMinOrderError) {
    reply.status(400).send({ error: { message: `Bu kupon için minimum ${err.minOrderAmount.toFixed(2)} TL sepet tutarı gerekli` } });
    return true;
  }
  if (err instanceof CouponUsageLimitError) {
    reply.status(400).send({ error: { message: "Bu kuponun kullanım limitine ulaşıldı" } });
    return true;
  }
  if (err instanceof CouponMembersOnlyError) {
    reply.status(400).send({ error: { code: "coupon_members_only", message: COUPON_MEMBERS_ONLY_MESSAGE } });
    return true;
  }
  return false;
}

const checkoutRoutes: FastifyPluginAsync = async (app) => {
  const siteOrigin = new URL(env.SITE_URL).origin;
  const contractPreviewSessionRateLimit = buildRequestRateLimiter(app.redis, "contract-preview", [
    { scope: "session", max: CONTRACT_PREVIEW_SESSION_MAX, subject: sessionSubject },
  ]);
  const orderEmailLookupRateLimit = buildRequestRateLimiter(app.redis, "order-email-lookup", [
    {
      scope: "ip",
      max: ORDER_EMAIL_LOOKUP_IP_MAX,
      // Yalnız e-postayla sorgu sayılır (oturum ve imzalı erişim bağlantısı değil).
      subject: (request) => ((request.query as { email?: unknown } | undefined)?.email ? ipSubject(request) : null),
    },
  ]);
  const ownSession = (request: { session: { customerId?: number; sessionId: string } }) => ({
    customerId: request.session.customerId,
    sessionId: request.session.sessionId,
  });
  // Misafir checkout desteklenir - preHandler'da requireCustomer yok,
  // startCheckout oturum yoksa `email` alanından bir misafir hesabı bulur/
  // oluşturur (bkz. checkout.service.ts resolveCustomerId).
  // Ödeme öncesi, sipariş oluşturmadan gerçek bilgilerle doldurulmuş
  // Mesafeli Satış Sözleşmesi + Ön Bilgilendirme Formu önizlemesi (bkz.
  // contract-template.ts). Hiçbir DB yazma işlemi yapmaz - misafir e-posta
  // verilse bile guest customer OLUŞTURULMAZ (bkz. checkout.service.ts
  // previewContract yorumu), aksi halde her önizleme açılışı boş misafir
  // hesabı biriktirirdi.
  app.post(
    "/checkout/contract-preview",
    { preHandler: [app.publicAnalyticsRateLimit, contractPreviewSessionRateLimit, app.csrfProtection] },
    async (request, reply) => {
    const { shippingAddress, billingAddress, email, selectedLines } = contractPreviewSchema.parse(request.body);
    try {
      const cart = filterCartBySelection(request.session.cart ?? [], selectedLines);
      // bkz. satın alma denetimi PF-2: satır sınırı eski (sınırdan önce
      // doldurulmuş) oturumlar için burada da uygulanır.
      if (cart.length > MAX_CART_LINES) {
        return reply.status(400).send({ error: { code: "cart_line_limit", message: CART_TOO_LARGE_MESSAGE } });
      }
      const preview = await previewContract(
        request.session.customerId,
        cart,
        shippingAddress,
        "", // Önizleme için kimlik bilgisi toplanmaz.
        request.session.sessionId,
        email,
        request.session.couponCode,
        { billingAddress, ignoreInvalidCoupon: Boolean(selectedLines?.length) },
      );
      return reply.send(preview);
    } catch (err) {
      if (err instanceof EmptyCartError) {
        return reply.status(400).send({ error: { message: "Sepetiniz boş" } });
      }
      if (err instanceof ZeroTotalCheckoutError) {
        return reply.status(400).send({ error: { code: "zero_total", message: ZERO_TOTAL_MESSAGE } });
      }
      if (err instanceof UnavailableItemsError) {
        return reply.status(409).send({ error: { message: "Sepetinizdeki bazı ürünler artık uygun değil, lütfen sepeti gözden geçirin" } });
      }
      if (err instanceof GuestEmailRequiredError) {
        return reply.status(400).send({ error: { message: "Üye değilseniz e-posta adresinizi girmelisiniz" } });
      }
      if (err instanceof EmailBelongsToAccountError) {
        return reply.status(409).send({ error: { message: "Bu e-posta adresine kayıtlı bir hesap var, lütfen giriş yapın" } });
      }
      if (couponErrorReply(reply, err)) return;
      throw err;
    }
    },
  );

  // bkz. güvenlik denetimi H2: misafire açık, stok rezerve eden uç - IP/
  // oturum/alıcı başına istek sınırı (checkoutRateLimit) ve aynı anda açık
  // bekleyen sipariş sınırı (checkout-capacity.ts).
  app.post("/checkout", { preHandler: [app.checkoutRateLimit, app.csrfProtection] }, async (request, reply) => {
    const { shippingAddress, identityNumber, email, orderNote, contractAccepted, contractAcceptanceToken, selectedLines, billingAddress } = checkoutSchema.parse(request.body);
    const rawIdempotencyKey = request.headers["idempotency-key"];
    const idempotencyKey = checkoutIdempotencyKeySchema.parse(Array.isArray(rawIdempotencyKey) ? rawIdempotencyKey[0] : rawIdempotencyKey);
    const checkoutSubjects = { ip: request.ip, sessionId: request.session.sessionId };
    try {
      const cart = filterCartBySelection(request.session.cart ?? [], selectedLines);
      if (cart.length > MAX_CART_LINES) {
        return reply.status(400).send({ error: { code: "cart_line_limit", message: CART_TOO_LARGE_MESSAGE } });
      }
      const result = await startCheckout(
        request.session.customerId,
        cart,
        shippingAddress,
        email,
        orderNote,
        contractAccepted,
        request.session.couponCode,
        identityNumber,
        request.ip,
        contractAcceptanceToken,
        request.session.sessionId,
        idempotencyKey,
        async (customerId, orderNumber) => {
          await assertPendingOrderCapacity(app.redis, customerId, checkoutSubjects);
          await trackPendingOrder(app.redis, orderNumber, checkoutSubjects);
        },
        {
          ignoreInvalidCoupon: Boolean(selectedLines?.length),
          // bkz. satın alma denetimi PF-8: sözleşme kabul delili (IP = request.ip).
          billingAddress,
          acceptanceUserAgent: typeof request.headers["user-agent"] === "string" ? request.headers["user-agent"] : undefined,
        },
      );
      // bkz. kullanıcı isteği: "ödeme bekleniyor veya ödeme başarısız olunca
      // siparişlerde listeleme sepette kalmaya devam etsin ürünler" - sepet
      // BURADA artık boşaltılmıyor (sipariş henüz "pending", ödeme daha
      // iyzico'ya gitmedi bile) - sadece ödeme GERÇEKTEN başarılı olunca
      // /payment-callback'te temizlenir (bkz. checkout.service.ts
      // handlePaymentCallback). Böylece ödeme başarısız olursa müşteri
      // sepetini kaybetmeden tekrar deneyebilir.
      return reply.header("Cache-Control", "private, no-store").send(result);
    } catch (err) {
      if (err instanceof EmptyCartError) {
        return reply.status(400).send({ error: { message: "Sepetiniz boş" } });
      }
      if (err instanceof UnavailableItemsError) {
        // bkz. cart.service.ts hydrateCart yorumu - session'daki hayalet
        // satırı burada da temizliyoruz ki müşteri tekrar denediğinde aynı
        // hataya bir daha çarpmasın (daha önce /sepet'i hiç ziyaret etmeden
        // doğrudan ödemeye geçtiyse session hâlâ kirli olabilirdi).
        // bkz. satın alma denetimi PF-3: kendi bekleyen ödememiz için ayrılmış
        // satırlar silinmez (sipariş kapanınca yeniden satın alınabilir).
        const { validCart } = await hydrateCartKeepingOwnHolds(app.redis, ownSession(request), request.session.cart ?? []);
        request.session.cart = validCart;
        return reply.status(409).send({ error: { message: "Sepetinizdeki bazı ürünler artık uygun değil, lütfen sepeti gözden geçirin" } });
      }
      if (err instanceof ZeroTotalCheckoutError) {
        return reply.status(400).send({ error: { code: "zero_total", message: ZERO_TOTAL_MESSAGE } });
      }
      if (err instanceof InsufficientStockError) {
        return reply.status(409).send({ error: { message: "Sepetinizdeki bir ürün için yeterli stok kalmadı, lütfen adedi güncelleyin" } });
      }
      if (err instanceof GuestEmailRequiredError) {
        return reply.status(400).send({ error: { message: "Üye değilseniz e-posta adresinizi girmelisiniz" } });
      }
      if (err instanceof EmailBelongsToAccountError) {
        return reply.status(409).send({ error: { message: "Bu e-posta adresine kayıtlı bir hesap var, lütfen giriş yapın" } });
      }
      if (err instanceof InvalidContractAcceptanceError) {
        return reply.status(409).send({ error: { code: "contract_changed", message: "Sepet veya teslimat bilgileriniz değişti. Sözleşmeyi yeniden görüntüleyip onaylayın." } });
      }
      if (err instanceof IdempotencyConflictError) {
        return reply.status(409).send({ error: { code: "idempotency_conflict", message: "Bu ödeme denemesi farklı bilgilerle daha önce kullanılmış. Sayfayı yenileyip tekrar deneyin." } });
      }
      if (err instanceof CheckoutInProgressError) {
        return reply.status(409).send({ error: { code: "checkout_in_progress", message: "Ödeme isteğiniz işleniyor. Birkaç saniye sonra tekrar deneyin; yeniden sipariş oluşturulmayacak." } });
      }
      if (err instanceof CheckoutAttemptClosedError) {
        return reply.status(409).send({ error: { code: "checkout_attempt_closed", message: "Önceki ödeme denemeniz sonuçlandı veya süresi doldu. Yeni bir deneme için tekrar \"Ödemeye Geç\"e basın." } });
      }
      if (err instanceof TooManyPendingOrdersError) {
        return reply.status(429).send({ error: { code: "too_many_pending_orders", message: "Ödemesi tamamlanmamış çok sayıda siparişiniz var. Bekleyen ödemenizi tamamlayın veya birkaç dakika sonra tekrar deneyin." } });
      }
      if (err instanceof PaymentInitError) {
        request.log.warn({ reason: err.reason }, "iyzico checkout unavailable");
        return reply.status(502).send({ error: { code: err.reason === "legacy" ? "payment_unavailable" : "payment_init_failed", message: err.message } });
      }
      if (couponErrorReply(reply, err)) return;
      throw err;
    }
  });

  // iyzico ödeme sonrası kullanıcının tarayıcısını buraya form-encoded
  // POST ile geri yönlendirir (token alanıyla). CSRF korumasına tabi değil
  // - istek iyzico'dan geliyor, bizim oturumumuzla ilgisi yok; gerçek
  // doğrulama token'ın iyzico'dan retrieve edilmesiyle yapılıyor.
  // bkz. satın alma denetimi PF-4: tarayıcı ödeme SONRASI buraya gelir; ham
  // 500 sayfası müşteriyi "ödeme olmadı" sanıp yeniden ödemeye itiyordu.
  // Sipariş önce token'la bulunur; işleme sırasında ne olursa olsun tarayıcı
  // /siparis-sonucu'na "doğrulanıyor" (pending) durumuyla yönlendirilir.
  // success=pending: sonuç kesinleşmedi, mutabakat tekrar soracak.
  // success=review: doğrulanmış ödeme, zaman aşımıyla "failed" kapanmış
  // siparişe geç geldi (outcome "orphaned") - para alındı, admin inceliyor;
  // müşteriye tekrar ödeme yapmaması söylenir.
  const resultUrl = (orderNumber: string | null, state: PaymentResultQueryState) =>
    orderNumber
      ? `${siteOrigin}/siparis-sonucu?order=${encodeURIComponent(orderNumber)}&success=${state}&access=${createOrderAccessToken(orderNumber)}`
      : `${siteOrigin}/siparis-sonucu?success=${state}`;

  app.post("/payment-webhook", {bodyLimit:16_384}, async(request,reply)=>{
    const event=verifiedNotification(request.body,request.headers["x-iyz-signature-v3"],env.IYZICO_SECRET_KEY);
    if(!event)return reply.code(401).send({error:{message:"Ödeme bildirimi doğrulanamadı."}});
    try {
      const result=await handlePaymentCallback(app,event.token,{
        expectedPaymentId:event.iyziPaymentId,closeOnDefinitiveFailure:false,
      });
      return reply.code(result?.pending?503:200).send({ok:!result?.pending});
    } catch {
      request.log.warn("Ödeme bildirimi işlenemedi. Mutabakat bekleniyor.");
      return reply.code(503).send({ok:false});
    }
  });

  app.post("/payment-callback", async (request, reply) => {
    const body = (request.body ?? {}) as { token?: unknown };
    // token[]=a&token[]=b gibi dizi/garip girdiler 500 yerine "başarısız" döner.
    const token = typeof body.token === "string" && body.token.length > 0 && body.token.length <= 256 ? body.token : null;
    if (!token) {
      return reply.redirect(`${siteOrigin}/siparis-sonucu?success=false`);
    }

    let orderNumber: string | null = null;
    try {
      const order = await findOrderByPaymentRef(token);
      orderNumber = order?.orderNumber ?? null;
      const result = await handlePaymentCallback(app, token, { order });
      if (!result) return reply.redirect(resultUrl(null, "false"));
      // bkz. kullanıcı isteği: "ödeme bekleniyor veya ödeme başarısız olunca
      // ... sepette kalmaya devam etsin" - sepet SADECE ödeme gerçekten
      // başarılı olunca, satın alınan satırlar bilinerek burada temizlenir
      // (bkz. checkout.service.ts handlePaymentCallback purchasedLines).
      if (result.success && result.purchasedLines) {
        const purchasedKeys = new Set(result.purchasedLines.map((l) => lineKey(l)));
        request.session.cart = (request.session.cart ?? []).filter((c) => !purchasedKeys.has(lineKey(c)));
        request.session.couponCode = undefined;
        syncCartProductIndex(app.redis, request.session.sessionId, request.session.cart.map((c) => c.productId)).catch(() => {});
      }
      return reply.redirect(resultUrl(result.orderNumber, paymentResultQueryState(result.outcome)));
    } catch (err) {
      app.log.error(
        { err, orderNumber },
        "Ödeme dönüşü işlenemedi; müşteri 'ödeme doğrulanıyor' ekranına yönlendirildi, mutabakat tekrar deneyecek",
      );
      return reply.redirect(resultUrl(orderNumber, "pending"));
    }
  });

  // bkz. satın alma denetimi PF-3: "Bekleyen bir ödemeniz var - devam et".
  // Sayfa yenilenince/geri gelince ödeme formu kaybolan alıcı, aynı siparişin
  // (yeni rezervasyon açmadan) kayıtlı iyzico formuna döner. Yalnız kendi
  // siparişi: giriş yapmış müşteride customerId, misafirde bu oturumda
  // açılmış sipariş numaraları. Form ömrü penceresi dışındakiler dönmez.
  app.get("/checkout/pending-payment", async (request, reply) => {
    const pending = await findOwnResumablePendingOrder(app.redis, ownSession(request), CHECKOUT_FORM_RESUME_WINDOW_MS);
    return reply.send({
      pendingPayment: pending
        ? { orderNumber: pending.orderNumber, total: pending.total, createdAt: pending.createdAt }
        : null,
    });
  });

  app.post("/checkout/pending-payment/resume", { preHandler: app.csrfProtection }, async (request, reply) => {
    const { orderNumber } = resumePendingPaymentSchema.parse(request.body);
    const pending = await findOwnResumablePendingOrder(app.redis, ownSession(request), CHECKOUT_FORM_RESUME_WINDOW_MS, orderNumber);
    if (!pending?.checkoutFormContent) {
      return reply.status(404).send({ error: { message: "Devam ettirilebilecek bekleyen bir ödemeniz bulunamadı" } });
    }
    const paymentPageUrl = readPresentation(pending.checkoutFormContent, pending.paymentRef);
    if (!paymentPageUrl) return reply.status(409).send({ error: { code: "payment_unavailable", message: "Bu oturumun güvenli ödeme bağlantısı yok. Sipariş durumunu kontrol edin." } });
    return reply.header("Cache-Control", "private, no-store").send({ orderNumber: pending.orderNumber, paymentPageUrl });
  });

  app.get("/orders", { preHandler: app.requireCustomer }, async (request, reply) => {
    const rows = await findOrdersByCustomer(request.session.customerId!);
    return reply.send(rows);
  });

  // Oturum açmış müşteri için kendi siparişiyle eşleştirilerek doğrulanır;
  // misafir sipariş onay ekranı (siparis-sonucu) için oturum yoksa sipariş
  // numarasının kendisi erişim anahtarı sayılır (bkz. order.repository.ts
  // findOrderByNumberPublic yorumu).
  app.get("/orders/:orderNumber", { preHandler: orderEmailLookupRateLimit }, async (request, reply) => {
    const { orderNumber } = request.params as { orderNumber: string };
    const { access, email } = request.query as { access?: string; email?: string };
    let order = request.session.customerId
      ? await findOrderByNumber(orderNumber, request.session.customerId)
      : null;

    // Giris yapmamis kullanici icin siparis numarasi tek basina yetmez:
    // odeme callback'inin imzali anahtari veya takip formundaki eslesen e-posta
    // gerekir. Yetkisiz ve var olmayan sipariste ayni 404 donerek enumeration
    // bilgisini de sizdirmiyoruz.
    if (!order && verifyOrderAccessToken(orderNumber, access)) {
      order = await findOrderByNumberForSignedAccess(orderNumber);
    } else if (!order && email) {
      order = await findOrderByNumberAndEmail(orderNumber, email);
    }
    if (!order) {
      return reply.status(404).send({ error: { message: "Sipariş bulunamadı" } });
    }
    return reply.send(order);
  });
};

export default checkoutRoutes;
