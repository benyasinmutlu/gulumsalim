import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import type { FastifyInstance } from "fastify";
import { env } from "../../config/env";
import { emitBehavioralEvent } from "../analytics/events.client";
import { recordContentEvent } from "../analytics/content-analytics.repository";
import { createGuestCustomer, findCustomerByEmail, findCustomerById, updateGuestCustomerContact } from "../auth/auth.repository";
import { createAddress, listAddressesByCustomer } from "../customers/customer-addresses.repository";
import { hydrateCart } from "../cart/cart.service";
import { createNotification } from "../notifications/notifications.repository";
import { recordOrphanedPayment } from "../accounting/accounting-outbox.repository";
import { emailButton, emailDivider, emailHeading, emailProductRow, renderEmailLayout, sendMail } from "../../lib/mailer";
import { escapeHtml } from "../../lib/escape-html";
import type { CartLine } from "../cart/cart.types";
import type { ShippingAddress } from "./checkout.schemas";
import { renderDistanceSalesContract, type ContractVendorBlock } from "./contract-template";
import { initializeCheckoutForm, retrieveCheckoutForm, verifyCheckoutFormSignature } from "./iyzico.client";
import {
  createOrder,
  fetchProductsForCheckout,
  fetchVendorsForCheckout,
  findOrderByCheckoutIdempotencyKey,
  findOrderByPaymentRef,
  findOrderItemsForDetail,
  findOrderItemsForPayment,
  findOrderItemsWithProductInfo,
  InsufficientStockError,
  markOrderPaid,
  markOrderPaymentFailed,
  setOrderCheckoutPaymentData,
} from "./order.repository";
import { isVerifiedSuccessfulPayment, verifyPaymentItemTransactions } from "./order-security";
import { recordCouponRedemption } from "./coupon.repository";
import { createOrderAccessToken } from "./order-access-token";
import { resolveCheckoutTotals } from "./checkout-totals";
import { checkoutPayloadDigest, createContractAcceptanceToken, verifyContractAcceptanceToken } from "./checkout-security";

export { InsufficientStockError };

export class EmptyCartError extends Error {}
export class UnavailableItemsError extends Error {}
export class PaymentInitError extends Error {}
export class GuestEmailRequiredError extends Error {}
export class EmailBelongsToAccountError extends Error {}
export class InvalidContractAcceptanceError extends Error {}
export class IdempotencyConflictError extends Error {}
export class CheckoutInProgressError extends Error {}

function contractAcceptanceState(input: {
  sessionBinding: string;
  identityNumber: string;
  cartLines: Array<{ productId: number; variantId: number | null; quantity: number }>;
  buyer: { fullName: string; phone: string; email: string; city: string; district: string; addressLine: string; zipCode?: string };
  vendorBlocks: ContractVendorBlock[];
  subtotal: string;
  shippingFee: string;
  couponCode?: string | null;
  discountAmount: string;
  total: string;
}) {
  return {
    version: 1,
    sessionBinding: input.sessionBinding,
    identityNumber: input.identityNumber,
    cartLines: input.cartLines,
    buyer: input.buyer,
    vendorBlocks: input.vendorBlocks,
    subtotal: input.subtotal,
    shippingFee: input.shippingFee,
    couponCode: input.couponCode ?? null,
    discountAmount: input.discountAmount,
    total: input.total,
  };
}

function cartAcceptanceLines(cart: CartLine[]) {
  return cart
    .map((line) => ({
      productId: line.productId,
      variantId: line.variantId ?? null,
      quantity: line.quantity,
    }))
    .sort((left, right) =>
      left.productId - right.productId
      || (left.variantId ?? 0) - (right.variantId ?? 0),
    );
}

async function resolveCheckoutCustomerContext(sessionCustomerId: number | undefined, email: string | undefined) {
  if (sessionCustomerId) {
    const customer = await findCustomerById(sessionCustomerId);
    if (!customer) throw new Error("Müşteri bulunamadı");
    return { email: customer.email, customerIdForTotals: customer.id };
  }
  if (!email) throw new GuestEmailRequiredError();

  const existing = await findCustomerByEmail(email);
  if (existing && !existing.isGuest) throw new EmailBelongsToAccountError();
  return { email: existing?.email ?? email, customerIdForTotals: existing?.id };
}

function replayExistingCheckout(
  existing: Awaited<ReturnType<typeof findOrderByCheckoutIdempotencyKey>>,
  customerId: number,
  requestHash: string,
) {
  if (!existing) return null;
  if (existing.customerId !== customerId || existing.checkoutRequestHash !== requestHash) {
    throw new IdempotencyConflictError();
  }
  if (existing.checkoutFormContent) {
    return { orderNumber: existing.orderNumber, checkoutFormContent: existing.checkoutFormContent };
  }
  if (existing.paymentStatus === "pending") throw new CheckoutInProgressError();
  throw new IdempotencyConflictError();
}

// checkout.php'deki misafir sipariş akışının karşılığı - oturum açmış
// müşteride sessionCustomerId zaten var, aksi halde e-posta zorunlu ve bu
// e-postayla ya var olan bir misafir kaydı güncellenir ya da yenisi
// oluşturulur. E-posta gerçek (üye) bir hesaba aitse, o hesabın siparişi
// "çalınmasın" diye giriş yapması istenir.
async function resolveCustomerId(sessionCustomerId: number | undefined, email: string | undefined, shippingAddress: ShippingAddress): Promise<number> {
  if (sessionCustomerId) return sessionCustomerId;
  if (!email) throw new GuestEmailRequiredError();

  const existing = await findCustomerByEmail(email);
  if (existing) {
    if (!existing.isGuest) throw new EmailBelongsToAccountError();
    const updated = await updateGuestCustomerContact(existing.id, { fullName: shippingAddress.fullName, phone: shippingAddress.phone });
    return updated.id;
  }

  const passwordHash = await bcrypt.hash(randomUUID(), 12);
  const guest = await createGuestCustomer({ email, passwordHash, fullName: shippingAddress.fullName, phone: shippingAddress.phone });
  return guest.id;
}

// Sepetten Mesafeli Satış Sözleşmesi için satıcı bloklarını üretir - hem
// gerçek checkout hem önizleme (previewContract) AYNI fonksiyonu kullanır,
// böylece gösterilenle DB'ye yazılan snapshot birebir aynı olur.
async function buildContractVendorBlocks(
  items: Array<{ vendorId: number; productNameSnapshot: string; unitPrice: string; quantity: number; total: string }>,
): Promise<ContractVendorBlock[]> {
  const vendorIds = [...new Set(items.map((i) => i.vendorId))];
  const vendorRows = await fetchVendorsForCheckout(vendorIds);
  const vendorMap = new Map(vendorRows.map((v) => [v.id, v]));
  return vendorIds.map((vendorId) => {
    const vendorItems = items.filter((i) => i.vendorId === vendorId);
    const vendor = vendorMap.get(vendorId);
    const lineTotal = vendorItems.reduce((sum, i) => sum + Number(i.total), 0).toFixed(2);
    return {
      vendorId,
      storeName: vendor?.storeName ?? "—",
      legalName: vendor ? (vendor.vendorType === "individual" ? vendor.fullName : vendor.storeName) : "—",
      taxId: vendor?.taxId ?? null,
      legalAddress: vendor?.legalAddress ?? null,
      items: vendorItems.map((i) => ({
        productNameSnapshot: i.productNameSnapshot,
        unitPrice: i.unitPrice,
        quantity: i.quantity,
        total: i.total,
      })),
      lineTotal,
    };
  });
}

// Sepet + adres bilgisiyle, sipariş oluşturmadan Mesafeli Satış Sözleşmesi
// önizlemesi üretir. ÖNEMLİ: resolveCustomerId'yi ÇAĞIRMAZ - o fonksiyon
// misafir akışında createGuestCustomer ile DB'ye yazıyor (satır ~50); bu
// önizleme her açılışta çalıştığı için (kullanıcı formu açıp kapatabilir,
// henüz sipariş vermemiş olabilir) o yan etkiyi tetiklerse boş misafir
// hesapları birikir. Bunun yerine oturum açıksa var olan müşterinin
// e-postasını salt-okunur okur, değilse body'deki email'i doğrudan
// görüntüleme metnine koyar.
export async function previewContract(
  sessionCustomerId: number | undefined,
  cart: CartLine[],
  shippingAddress: ShippingAddress,
  identityNumber: string,
  sessionBinding: string,
  email?: string,
  couponCode?: string,
) {
  if (cart.length === 0) throw new EmptyCartError();
  const customerContext = await resolveCheckoutCustomerContext(sessionCustomerId, email);

  const hydrated = await hydrateCart(cart);
  if (hydrated.items.length === 0 || hydrated.items.length !== cart.length) {
    throw new UnavailableItemsError();
  }

  const productIds = [...new Set(cart.map((c) => c.productId))];
  const productRows = await fetchProductsForCheckout(productIds);
  const productMap = new Map(productRows.map((p) => [p.id, p]));

  const totals = await resolveCheckoutTotals(hydrated.items, productMap, couponCode, customerContext.customerIdForTotals);

  const items = hydrated.items.map((item) => {
    const product = productMap.get(item.productId);
    if (!product) throw new UnavailableItemsError();
    return {
      vendorId: product.vendorId,
      productNameSnapshot: item.productName,
      unitPrice: item.unitPrice,
      quantity: item.quantity,
      total: item.lineTotal,
    };
  });

  const vendorBlocks = await buildContractVendorBlocks(items);

  const buyer = {
    fullName: shippingAddress.fullName,
    phone: shippingAddress.phone,
    email: customerContext.email,
    city: shippingAddress.city,
    district: shippingAddress.district,
    addressLine: shippingAddress.addressLine,
    zipCode: shippingAddress.zipCode,
  };
  const contractData = {
    buyer,
    vendorBlocks,
    subtotal: totals.subtotal.toFixed(2),
    shippingFee: totals.shippingFee.toFixed(2),
    couponCode: totals.couponCode,
    discountAmount: totals.discountAmount.toFixed(2),
    total: totals.total.toFixed(2),
  };
  const acceptanceState = contractAcceptanceState({
    ...contractData,
    identityNumber,
    sessionBinding,
    cartLines: cartAcceptanceLines(cart),
  });

  return {
    html: renderDistanceSalesContract({
      ...contractData,
      buyer: {
        fullName: buyer.fullName,
        phone: buyer.phone,
        email: buyer.email,
        city: buyer.city,
        district: buyer.district,
        addressLine: buyer.addressLine,
      },
      date: new Date(),
    }),
    contractAcceptanceToken: createContractAcceptanceToken(acceptanceState),
  };
}

export async function startCheckout(
  sessionCustomerId: number | undefined,
  cart: CartLine[],
  shippingAddress: ShippingAddress,
  email?: string,
  orderNote?: string,
  contractAccepted?: boolean,
  couponCode?: string,
  identityNumber?: string,
  buyerIp?: string,
  contractAcceptanceToken?: string,
  sessionBinding?: string,
  checkoutIdempotencyKey?: string,
  reservePendingOrderSlot?: (customerId: number, orderNumber: string) => Promise<void>,
) {
  if (cart.length === 0) throw new EmptyCartError();
  const customerContext = await resolveCheckoutCustomerContext(sessionCustomerId, email);

  // hydrateCart zaten pasif/silinmiş ürünleri sessizce eler - eğer eledikten
  // sonra satır sayısı azaldıysa, kullanıcı hâlâ artık geçersiz bir ürünü
  // sepette sanıyor demektir; checkout'u burada durdurup ona haber veriyoruz.
  const hydrated = await hydrateCart(cart);
  if (hydrated.items.length === 0 || hydrated.items.length !== cart.length) {
    throw new UnavailableItemsError();
  }

  const productIds = [...new Set(cart.map((c) => c.productId))];
  const productRows = await fetchProductsForCheckout(productIds);
  const productMap = new Map(productRows.map((p) => [p.id, p]));

  const { subtotal, shippingFee, discountAmount, total, couponId, couponCode: appliedCouponCode, campaignId } =
    await resolveCheckoutTotals(hydrated.items, productMap, couponCode, customerContext.customerIdForTotals);
  const orderNumber = `GS${Date.now()}${Math.floor(Math.random() * 1000)}`;

  const items = hydrated.items.map((item) => {
    const product = productMap.get(item.productId);
    if (!product) throw new UnavailableItemsError();
    return {
      vendorId: product.vendorId,
      productId: item.productId,
      paymentItemRef: randomUUID(),
      variantId: item.variantId,
      productNameSnapshot: item.productName,
      unitPrice: item.unitPrice,
      quantity: item.quantity,
      total: item.lineTotal,
    };
  });

  const vendorBlocks = await buildContractVendorBlocks(items);
  const buyer = {
    fullName: shippingAddress.fullName,
    phone: shippingAddress.phone,
    email: customerContext.email,
    city: shippingAddress.city,
    district: shippingAddress.district,
    addressLine: shippingAddress.addressLine,
    zipCode: shippingAddress.zipCode,
  };
  const acceptanceState = contractAcceptanceState({
    sessionBinding: sessionBinding ?? "",
    identityNumber: identityNumber ?? "",
    cartLines: cartAcceptanceLines(cart),
    buyer,
    vendorBlocks,
    subtotal: subtotal.toFixed(2),
    shippingFee: shippingFee.toFixed(2),
    couponCode: appliedCouponCode,
    discountAmount: discountAmount.toFixed(2),
    total: total.toFixed(2),
  });
  if (!contractAccepted || !verifyContractAcceptanceToken(contractAcceptanceToken, acceptanceState)) {
    throw new InvalidContractAcceptanceError();
  }

  // Geçersiz/eskimiş bir sözleşme token'ı misafir müşteri kaydı oluşturmasın.
  // Yazma yapan müşteri çözümleme adımı yalnız imzalı kabul doğrulandıktan sonra çalışır.
  const customerId = await resolveCustomerId(sessionCustomerId, email, shippingAddress);
  const customer = await findCustomerById(customerId);
  if (!customer) throw new Error("Müşteri bulunamadı");

  const requestHash = checkoutPayloadDigest({ acceptanceState, orderNote: orderNote?.trim() || null });
  if (!checkoutIdempotencyKey) throw new IdempotencyConflictError();
  const existingCheckout = replayExistingCheckout(
    await findOrderByCheckoutIdempotencyKey(checkoutIdempotencyKey),
    customerId,
    requestHash,
  );
  if (existingCheckout) return existingCheckout;
  // bkz. checkout-capacity.ts (güvenlik denetimi H2): yeni bir bekleyen
  // sipariş (= stok rezervasyonu) açılmadan hemen önce sınır kontrol edilip
  // sipariş numarası takibe alınır; aynı idempotency anahtarıyla gelen
  // tekrar yukarıda döndüğü için sınıra takılmaz.
  if (reservePendingOrderSlot) await reservePendingOrderSlot(customerId, orderNumber);

  const contractSnapshot = renderDistanceSalesContract({
    buyer: {
      fullName: shippingAddress.fullName,
      phone: shippingAddress.phone,
      email: customer.email,
      city: shippingAddress.city,
      district: shippingAddress.district,
      addressLine: shippingAddress.addressLine,
    },
    vendorBlocks,
    subtotal: subtotal.toFixed(2),
    shippingFee: shippingFee.toFixed(2),
    couponCode: appliedCouponCode,
    discountAmount: discountAmount.toFixed(2),
    total: total.toFixed(2),
    orderNumber,
    date: new Date(),
  });

  let createdOrder: Awaited<ReturnType<typeof createOrder>>;
  try {
    createdOrder = await createOrder({
      customerId,
      orderNumber,
      subtotal: subtotal.toFixed(2),
      shippingFee: shippingFee.toFixed(2),
      couponId: couponId ?? undefined,
      campaignId: campaignId ?? undefined,
      discountAmount: discountAmount.toFixed(2),
      total: total.toFixed(2),
      shippingAddress,
      orderNote,
      items,
      contractSnapshot,
      contractAcceptedAt: new Date(),
      checkoutIdempotencyKey,
      checkoutRequestHash: requestHash,
    });
  } catch (err) {
    // İki aynı istek aynı milisaniyede gelirse unique anahtarı yalnız biri
    // kazanır. Kaybeden ikinci bir sipariş üretmez; kazananın sonucunu
    // döndürür veya ilk istek hâlâ iyzico cevabını yazıyorsa 409 verir.
    const winner = replayExistingCheckout(
      await findOrderByCheckoutIdempotencyKey(checkoutIdempotencyKey),
      customerId,
      requestHash,
    );
    if (winner) return winner;
    throw err;
  }
  const { order } = createdOrder;

  // bkz. kullanıcı isteği: "adres bilgisi yoksa oraya yazdığı adresi
  // kaydettirelim" - sadece GERÇEKTEN giriş yapmış hesaplar için (misafir
  // sipariş sırasında oluşturulan customerId'ler DEĞİL, bkz. resolveCustomerId),
  // ve sadece hiç kayıtlı adresi yoksa (varsa zaten ödeme sayfasında
  // ön-doluyor, tekrar yazıp adres çoğaltmamak için dokunulmuyor).
  if (sessionCustomerId) {
    listAddressesByCustomer(sessionCustomerId)
      .then((existing) => {
        if (existing.length === 0) {
          return createAddress(sessionCustomerId, { ...shippingAddress, isDefault: true });
        }
      })
      .catch(() => {});
  }

  const [firstName, ...rest] = shippingAddress.fullName.split(" ");

  // initializeCheckoutForm birkaç ağ denemesinden sonra da başarısız olursa
  // (ör. iyzico sandbox'ın ara sıra TLS bağlantısını sıfırlaması), sipariş
  // "pending" durumda askıda kalmasın diye burada da payment-failed olarak
  // işaretlenip müşteriye anlaşılır bir hata döndürülür - checkout.routes.ts
  // sadece PaymentInitError'ı 502 olarak yakalıyor, ham ağ hatası genel
  // "Sunucu hatası" 500'üne düşerdi.
  let iyzicoResult;
  try {
    iyzicoResult = await initializeCheckoutForm({
      locale: "tr",
      conversationId: randomUUID(),
      price: subtotal.toFixed(2),
      paidPrice: total.toFixed(2),
      currency: "TRY",
      basketId: order.orderNumber,
      paymentGroup: "PRODUCT",
      enabledInstallments: [1],
      callbackUrl: `${env.SITE_URL}/api/payment-callback`,
      buyer: {
        id: String(customer.id),
        name: firstName || shippingAddress.fullName,
        surname: rest.join(" ") || "-",
        gsmNumber: shippingAddress.phone,
        email: customer.email,
        identityNumber,
        registrationAddress: shippingAddress.addressLine,
        city: shippingAddress.city,
        country: "Turkey",
        ip: buyerIp,
      },
      shippingAddress: {
        contactName: shippingAddress.fullName,
        city: shippingAddress.city,
        country: "Turkey",
        address: `${shippingAddress.district}, ${shippingAddress.addressLine}`,
      },
      billingAddress: {
        contactName: shippingAddress.fullName,
        city: shippingAddress.city,
        country: "Turkey",
        address: `${shippingAddress.district}, ${shippingAddress.addressLine}`,
      },
      basketItems: items.map((item) => ({
        id: item.paymentItemRef,
        name: item.productNameSnapshot,
        category1: "Giyim",
        itemType: "PHYSICAL",
        price: item.total,
      })),
    });
  } catch {
    await markOrderPaymentFailed(order.id);
    throw new PaymentInitError("Ödeme sağlayıcısına ulaşılamadı, lütfen birazdan tekrar deneyin");
  }

  if (iyzicoResult.status !== "success") {
    await markOrderPaymentFailed(order.id);
    throw new PaymentInitError(iyzicoResult.errorMessage ?? "Ödeme başlatılamadı");
  }

  await setOrderCheckoutPaymentData(order.id, iyzicoResult.token, iyzicoResult.checkoutFormContent);

  return {
    orderNumber: order.orderNumber,
    checkoutFormContent: iyzicoResult.checkoutFormContent,
  };
}

export async function handlePaymentCallback(app: FastifyInstance, token: string) {
  const result = await retrieveCheckoutForm(token);
  const order = await findOrderByPaymentRef(token);
  if (!order) return null;

  // İdempotentlik: iyzico aynı token için callback'i birden fazla kez
  // tetikleyebilir (kullanıcı /siparis-sonucu'nu yenilerse tarayıcı formu
  // yeniden POST'layabilir de). Sipariş zaten "paid" ise satış event'lerini
  // ve satıcı bildirimlerini tekrar üretmeden doğrudan başarı dönülür -
  // markOrderPaymentFailed'daki aynı garantinin ödenmiş sipariş karşılığı.
  // bkz. kullanıcı isteği: "ödeme bekleniyor veya ödeme başarısız olunca
  // siparişlerde listeleme sepette kalmaya devam etsin ürünler" - sepetten
  // çıkarma artık burada (ödeme GERÇEKTEN başarılı olunca), checkout.routes.ts
  // POST /checkout'ta DEĞİL - önceden sipariş oluşturulur oluşturulmaz
  // (iyzico'ya daha gitmeden) sepet boşaltılıyordu, ödeme başarısız olsa
  // bile geri gelmiyordu. Satın alınan satırları tanımlamak için sipariş
  // kalemleri kullanılır (bkz. cart.service.ts lineKey ile aynı anahtar).
  async function getPurchasedLines(orderId: number) {
    const orderItemsList = await findOrderItemsWithProductInfo(orderId);
    return orderItemsList.map((i) => ({ productId: i.productId, variantId: i.variantId ?? undefined }));
  }

  if (order.paymentStatus === "paid") {
    return { orderNumber: order.orderNumber, success: true, purchasedLines: await getPurchasedLines(order.id) };
  }

  if (result.paymentStatus === "SUCCESS") {
    // Callback tutar + token doğrulaması: iyzico'dan server-to-server alınan
    // sonuç, siparişin paymentRef'i/numarası ve tutarlarıyla (BigInt kuruş)
    // birebir eşleşmeli. Tamper edilmiş/yanlış-tutarlı "success" reddedilir.
    const paymentItems = verifyPaymentItemTransactions(result.itemTransactions, await findOrderItemsForPayment(order.id));
    if (!verifyCheckoutFormSignature(result) || !paymentItems || !isVerifiedSuccessfulPayment(result, order)) {
      app.log.warn({ orderId: order.id }, "Ödeme sağlayıcı sonucu bekleyen siparişle eşleşmedi");
      return { orderNumber: order.orderNumber, success: false };
    }

    // Koşullu geçiş (pending -> paid) yalnız BİR çağrıda başarılı olur;
    // event/bildirim üretimi buna bağlanır → eşzamanlı/tekrarlı callback'te
    // satın alma event'leri ve satıcı bildirimleri tekrar üretilmez.
    const transitioned = await markOrderPaid(order.id, result.paymentId, paymentItems);
    if (!transitioned) {
      const current = await findOrderByPaymentRef(token);
      if (current?.paymentStatus === "paid") {
        return { orderNumber: order.orderNumber, success: true, purchasedLines: await getPurchasedLines(order.id) };
      }
      if (current?.paymentStatus === "failed") {
        // bkz. muhasebe denetim raporu H1: mutabakat siparişi "failed" yaptıktan
        // (stok/kupon serbest bırakıldıktan) SONRA gelen doğrulanmış başarılı
        // ödeme - müşteriden para çekildi ama sipariş iptal. failed->paid geçişi
        // ve otomatik iade BİLİNÇLİ OLARAK yapılmaz (stok başkasına satılmış
        // olabilir); olay needs_review olarak muhasebe outbox'ına yazılır ve
        // admin İadeler ekranında "Eşleşmeyen Ödemeler" uyarısı olarak görür.
        app.log.error(
          { orderId: order.id, orderNumber: order.orderNumber, paymentId: result.paymentId, paidPrice: result.paidPrice },
          "Başarısız işaretlenmiş siparişe geç gelen başarılı ödeme: para tahsil edildi, sipariş iptal; admin incelemesi gerekli",
        );
        await recordOrphanedPayment({
          orderId: order.id,
          orderNumber: order.orderNumber,
          paymentId: result.paymentId,
          paidPrice: result.paidPrice,
          price: result.price,
          orderPaymentStatus: current.paymentStatus,
          detectedAt: new Date(),
        }).catch((err) =>
          app.log.error({ err, orderId: order.id, paymentId: result.paymentId }, "Geç gelen ödeme muhasebe outbox'ına yazılamadı"),
        );
        return { orderNumber: order.orderNumber, success: false };
      }
      app.log.warn({ orderId: order.id, paymentStatus: current?.paymentStatus }, "Ödeme başarı geçişi başka bir durum tarafından kazanıldı");
      return { orderNumber: order.orderNumber, success: false };
    }

    // Kupon kullanımı SADECE ödeme gerçekten başarılı olunca sayılır (vendor
    // earnings/behavioral event'lerle aynı prensip) - ödeme başarısız/askıda
    // kalan bir siparişte müşterinin tek kullanımlık kuponu boşa yanmaz.
    if (order.couponId) {
      await recordCouponRedemption(order.couponId, order.customerId, order.id).catch((err) =>
        app.log.warn({ err, orderId: order.id }, "Kupon kullanım kaydı oluşturulamadı"),
      );
    }

    // Satın alma, en güçlü davranışsal sinyal (bkz. discovery servisi
    // ağırlıkları) - her sipariş kalemi için ayrı bir event yayınlanır,
    // genel bir "sipariş tamamlandı" event'i yerine (plan §4).
    const items = await findOrderItemsWithProductInfo(order.id);
    for (const item of items) {
      emitBehavioralEvent(app, {
        type: "purchase",
        customerId: order.customerId,
        productId: item.productId,
        vendorId: item.vendorId,
        categoryId: item.categoryId,
      });
      recordContentEvent("product", item.productId, "purchase", item.quantity).catch(() => {});
    }

    // bkz. kullanıcı isteği: "kargo sipariş şifre ... gibi mailler
    // gönderelim" - ödeme gerçekten başarılı olunca müşteriye sipariş
    // onayı e-postası gider. E-posta gönderimi başarısız olursa (ör. geçici
    // Resend hatası) ödeme akışını bozmasın diye hata yutulur, sadece
    // loglanır - sipariş zaten "paid" olarak işaretlendi.
    const orderCustomer = await findCustomerById(order.customerId);
    if (orderCustomer) {
      const orderItemsDetail = await findOrderItemsForDetail(order.id);
      const itemsHtml = orderItemsDetail
        .map((i) =>
          emailProductRow({
            image: i.productImage,
            name: i.productNameSnapshot,
            meta: `${i.vendorStoreName} · ${i.quantity} adet`,
            priceHtml: `<strong>${Number(i.total).toLocaleString("tr-TR", { minimumFractionDigits: 2 })} ₺</strong>`,
            href: `/urun/${i.productSlug}`,
          }),
        )
        .join("");
      const trackHref = orderCustomer.isGuest
        ? `${env.SITE_URL}/siparis-sonucu?order=${encodeURIComponent(order.orderNumber)}&success=true&access=${createOrderAccessToken(order.orderNumber)}`
        : `${env.SITE_URL}/hesabim/siparisler/${order.orderNumber}`;
      const body =
        emailHeading("Siparişiniz Alındı! 🎉") +
        `<p>Merhaba ${escapeHtml(orderCustomer.fullName)},</p>` +
        `<p><strong>#${escapeHtml(order.orderNumber)}</strong> numaralı siparişiniz alındı ve ödemeniz onaylandı. Ürünleriniz en kısa sürede hazırlanıp kargoya verilecek.</p>` +
        emailDivider() +
        itemsHtml +
        emailDivider() +
        `<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td style="font-size:16px;font-weight:700;text-align:right;">Toplam: ${Number(order.total).toLocaleString("tr-TR", { minimumFractionDigits: 2 })} ₺</td></tr></table>` +
        emailButton(trackHref, "Siparişimi Takip Et");
      await sendMail(orderCustomer.email, `Siparişiniz Alındı - #${order.orderNumber}`, renderEmailLayout(`Siparişiniz onaylandı - #${order.orderNumber}`, body)).catch(
        (err) => app.log.warn({ err, orderId: order.id }, "Sipariş onayı e-postası gönderilemedi"),
      );
    }

    // Her satıcıya (bir sipariş birden fazla satıcıya yayılabildiği için
    // tekilleştirilmiş) yeni sipariş bildirimi düşer.
    const vendorIds = [...new Set(items.map((i) => i.vendorId))];
    await Promise.all(
      vendorIds.map((vendorId) =>
        createNotification(vendorId, "new_order", "Yeni Sipariş", `#${order.orderNumber} numaralı yeni bir siparişiniz var.`, "/satici/panel/siparisler"),
      ),
    );

    return { orderNumber: order.orderNumber, success: true, purchasedLines: items.map((i) => ({ productId: i.productId, variantId: i.variantId ?? undefined })) };
  }
  await markOrderPaymentFailed(order.id);
  return { orderNumber: order.orderNumber, success: false };
}
