import { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { emitBehavioralEvent } from "../analytics/events.client";
import { findProductCategoryVendor } from "../analytics/events.repository";
import { recordContentEvent } from "../analytics/content-analytics.repository";
import { addToCartSchema, applyCouponSchema, cartQuerySchema, removeCartItemSchema, updateCartItemSchema } from "./cart.schemas";
import {
  addToCart,
  CartLineLimitError,
  hydrateCart,
  lineKey,
  MAX_CART_LINES,
  removeCartItem,
  updateCartItem,
  validateCartLine,
  type CartLineValidation,
} from "./cart.service";
import { hydrateCartKeepingOwnHolds } from "./cart-holds";
import type { CartLine } from "./cart.types";
import { syncCartProductIndex } from "../../lib/cart-product-index";
import { validateAndComputeDiscount } from "../orders/coupon.service";
import { fetchProductsForCheckout } from "../orders/order.repository";
import { resolveCheckoutTotals } from "../orders/checkout-totals";
import { buildRequestRateLimiter, ipSubject, sessionSubject } from "../orders/request-rate-limit";

// bkz. satın alma denetimi PF-13: kupon kodu deneme sınırı (oturum + IP).
export const COUPON_APPLY_SESSION_MAX = 10;
export const COUPON_APPLY_IP_MAX = 30;

const CART_LINE_ERRORS: Record<Exclude<CartLineValidation, "ok">, string> = {
  not_found: "Ürün bulunamadı",
  variant_required: "Lütfen beden/renk seçin",
  variant_mismatch: "Seçilen beden/renk bu ürüne ait değil",
};

function cartLineLimitReply(reply: FastifyReply) {
  return reply.status(400).send({
    error: { code: "cart_line_limit", message: `Sepetinize en fazla ${MAX_CART_LINES} farklı ürün ekleyebilirsiniz` },
  });
}

// bkz. kullanıcı isteği: "kupon kodu... admin panelde kontrol edebilelim" -
// sepetin HER görünümü (GET /cart, ürün ekle/güncelle/sil sonrası) aynı
// indirimi yansıtır. Kupon artık geçersizse (süresi doldu, limit doldu)
// sepeti KIRMAZ - sessizce kaldırılır, session'dan temizlenir.
// bkz. satın alma denetimi PF-18: seçili alt küme görünümü (`subset`)
// session'ı DEĞİŞTİRMEZ - o kümeye uymayan kupon yalnız uygulanmaz
// (couponApplicable: false); kalan seçim yeniden yapılınca kupon geri gelir.
async function buildCartResponse(
  request: FastifyRequest,
  hydrated: Awaited<ReturnType<typeof hydrateCart>>,
  { subset = false, heldLines = hydrated.heldLines }: { subset?: boolean; heldLines?: Awaited<ReturnType<typeof hydrateCart>>["heldLines"] } = {},
) {
  let savedCouponCode: string | null = null;
  const appliedCode = request.session.couponCode;
  const productIds = [...new Set(hydrated.items.map((item) => item.productId))];
  const productRows = await fetchProductsForCheckout(productIds);
  const productMap = new Map(productRows.map((product) => [product.id, product]));
  let totals;
  try {
    totals = await resolveCheckoutTotals(hydrated.items, productMap, appliedCode, request.session.customerId, { ignoreInvalidCoupon: subset });
    savedCouponCode = appliedCode ?? null;
  } catch {
    // Süresi/limiti/minimumu artık geçersiz olan kupon sepeti kırmasın.
    // Kampanyalar yine hesaplansın; yalnız geçersiz kupon session'dan düşsün.
    if (!subset) request.session.couponCode = undefined;
    totals = await resolveCheckoutTotals(hydrated.items, productMap, undefined, request.session.customerId);
  }
  return {
    items: hydrated.items,
    subtotal: totals.subtotal.toFixed(2),
    shippingFee: totals.shippingFee.toFixed(2),
    shippingBreakdown: totals.shippingBreakdown,
    freeShippingThreshold: totals.freeShippingThreshold,
    couponCode: savedCouponCode,
    appliedCouponCode: totals.couponCode,
    campaignId: totals.campaignId,
    discountSource: totals.campaignId ? "campaign" : totals.couponCode ? "coupon" : null,
    discountAmount: totals.discountAmount.toFixed(2),
    total: totals.total.toFixed(2),
    stockNotices: hydrated.stockNotices,
    // Session'da kupon var ama bu görünümde (seçili alt küme) uygulanmadı.
    couponApplicable: !(totals.couponIgnored ?? false),
    // bkz. satın alma denetimi PF-3: kendi bekleyen ödememiz için ayrılmış
    // (şu an satın alınamayan ama sepetten silinmeyen) satırlar.
    heldLines,
  };
}

const cartRoutes: FastifyPluginAsync = async (app) => {
  const couponRateLimit = buildRequestRateLimiter(
    app.redis,
    "coupon-apply",
    [
      { scope: "session", max: COUPON_APPLY_SESSION_MAX, subject: sessionSubject },
      { scope: "ip", max: COUPON_APPLY_IP_MAX, subject: ipSubject },
    ],
    "Çok fazla kupon denemesi yaptınız, lütfen daha sonra tekrar deneyin",
  );

  // Sepeti hydrate edip geçerli satırları session'a yazar; kendi bekleyen
  // siparişimizin rezerve ettiği satırlar korunur (PF-3).
  async function persistHydratedCart(request: FastifyRequest, cart: CartLine[]) {
    const hydrated = await hydrateCartKeepingOwnHolds(
      app.redis,
      { customerId: request.session.customerId, sessionId: request.session.sessionId },
      cart,
      (err) => request.log.warn({ err }, "Bekleyen sipariş rezervasyonları okunamadı; sepet eski kuralla temizlendi"),
    );
    request.session.cart = hydrated.validCart;
    return hydrated;
  }

  // bkz. kullanıcı isteği (mockup): sepette checkbox ile "sadece seçilenleri
  // öde" - `selected` verilirse (ödeme sayfasının özet paneli için) yanıt
  // SADECE o kalemlerin subtotal/kargo/toplamını yansıtır; session'daki
  // gerçek sepet HER ZAMAN tam haliyle temizlenir/korunur, seçim sadece bu
  // isteğin görünümünü daraltır, sepeti değiştirmez.
  app.get("/cart", async (request, reply) => {
    const { selected } = cartQuerySchema.parse(request.query);
    // bkz. cart.service.ts hydrateCart yorumu - geçersiz satırları burada
    // session'dan da temizliyoruz ki checkout'ta sonsuz döngüye girmesin.
    const full = await persistHydratedCart(request, request.session.cart ?? []);

    if (!selected) {
      return reply.send(await buildCartResponse(request, full));
    }

    const selectedKeys = new Set(selected.split(","));
    const filteredCart = full.validCart.filter((c) => selectedKeys.has(lineKey(c)));
    const filtered = await hydrateCart(filteredCart);
    return reply.send(await buildCartResponse(request, filtered, { subset: true, heldLines: full.heldLines }));
  });

  app.post("/cart/items", { preHandler: app.csrfProtection }, async (request, reply) => {
    const { mode, ...input } = addToCartSchema.parse(request.body);
    const lineCheck = await validateCartLine(input);
    if (lineCheck !== "ok") {
      return reply.status(lineCheck === "not_found" ? 404 : 400).send({ error: { code: lineCheck, message: CART_LINE_ERRORS[lineCheck] } });
    }
    try {
      request.session.cart = addToCart(request.session.cart ?? [], input, mode ?? "add");
    } catch (err) {
      if (err instanceof CartLineLimitError) return cartLineLimitReply(reply);
      throw err;
    }
    syncCartProductIndex(app.redis, request.session.sessionId, request.session.cart.map((c) => c.productId)).catch(() => {});
    recordContentEvent("product", input.productId, "cart_add", input.quantity).catch(() => {});

    // Ateşle-unut - event yayını cevabı asla bekletmez.
    findProductCategoryVendor(input.productId)
      .then((info) => {
        emitBehavioralEvent(app, {
          type: "cart_add",
          customerId: request.session.customerId,
          productId: input.productId,
          vendorId: info?.vendorId,
          categoryId: info?.categoryId,
        });
      })
      .catch(() => {});

    const added = await persistHydratedCart(request, request.session.cart);
    return reply.send(await buildCartResponse(request, added));
  });

  app.patch("/cart/items", { preHandler: app.csrfProtection }, async (request, reply) => {
    const input = updateCartItemSchema.parse(request.body);
    // PATCH sepette olmayan satırı da ekleyebilir; aynı PF-5 kuralı geçerli.
    if (input.quantity > 0 && !(request.session.cart ?? []).some((c) => lineKey(c) === lineKey(input))) {
      const lineCheck = await validateCartLine(input);
      if (lineCheck !== "ok") {
        return reply.status(lineCheck === "not_found" ? 404 : 400).send({ error: { code: lineCheck, message: CART_LINE_ERRORS[lineCheck] } });
      }
    }
    try {
      request.session.cart = updateCartItem(request.session.cart ?? [], input);
    } catch (err) {
      if (err instanceof CartLineLimitError) return cartLineLimitReply(reply);
      throw err;
    }
    syncCartProductIndex(app.redis, request.session.sessionId, request.session.cart.map((c) => c.productId)).catch(() => {});
    const updated = await persistHydratedCart(request, request.session.cart);
    return reply.send(await buildCartResponse(request, updated));
  });

  app.delete("/cart/items", { preHandler: app.csrfProtection }, async (request, reply) => {
    const input = removeCartItemSchema.parse(request.body);
    request.session.cart = removeCartItem(request.session.cart ?? [], input);
    syncCartProductIndex(app.redis, request.session.sessionId, request.session.cart.map((c) => c.productId)).catch(() => {});
    const removed = await persistHydratedCart(request, request.session.cart);
    return reply.send(await buildCartResponse(request, removed));
  });

  // Kupon kodu doğrulanır ve session'a yazılır (bkz. session.ts couponCode
  // yorumu) - sepetin kendisi değişmez, sadece uygulanan kod hatırlanır.
  // bkz. satın alma denetimi PF-13: oturum + IP başına deneme sınırı.
  app.post("/cart/coupon", { preHandler: [couponRateLimit, app.csrfProtection] }, async (request, reply) => {
    const { code } = applyCouponSchema.parse(request.body);
    const hydrated = await persistHydratedCart(request, request.session.cart ?? []);
    try {
      await validateAndComputeDiscount(code, request.session.customerId, Number(hydrated.subtotal));
    } catch (err) {
      return reply.status(400).send({ error: { message: couponErrorMessage(err) } });
    }
    request.session.couponCode = code.trim().toUpperCase();
    return reply.send(await buildCartResponse(request, hydrated));
  });

  app.delete("/cart/coupon", { preHandler: app.csrfProtection }, async (request, reply) => {
    request.session.couponCode = undefined;
    const hydrated = await persistHydratedCart(request, request.session.cart ?? []);
    return reply.send(await buildCartResponse(request, hydrated));
  });
};

function couponErrorMessage(err: unknown): string {
  if (err instanceof Error) {
    switch (err.constructor.name) {
      case "CouponNotFoundError":
        return "Geçersiz kupon kodu";
      case "CouponExpiredError":
        return "Bu kuponun süresi dolmuş";
      case "CouponMinOrderError":
        return "Bu kupon için minimum sepet tutarına ulaşılmadı";
      case "CouponUsageLimitError":
        return "Bu kuponun kullanım limitine ulaşıldı";
      case "CouponMembersOnlyError":
        return "Kuponlar yalnız üyelerimize özeldir; kupon kullanmak için giriş yapın veya üye olun.";
    }
  }
  return "Kupon uygulanamadı";
}

export default cartRoutes;
