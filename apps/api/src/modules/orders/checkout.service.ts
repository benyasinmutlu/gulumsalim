import { hostedUrl, readPresentation } from "./checkout-presentation";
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
import type { BillingAddress, ShippingAddress } from "./checkout.schemas";
import { renderDistanceSalesContract, type ContractVendorBlock } from "./contract-template";
import { classifyCheckoutFormResult, initializeCheckoutForm, retrieveCheckoutForm, verifyCheckoutFormSignature } from "./iyzico.client";
import { findCampaignNameById } from "./campaign.repository";
import { toKurus } from "../accounting/accounting-money";
import {
  createOrder,
  fetchProductsForCheckout,
  fetchVendorsForCheckout,
  findOrderByCheckoutIdempotencyKey,
  findOrderByPaymentRef,
  findOrderItemsForDetail,
  findOrderItemsForPayment,
  findOrderItemsWithProductInfo,
  findShippingChargesForPayment,
  InsufficientStockError,
  markOrderPaid,
  markOrderPaymentFailed,
  setOrderCheckoutPaymentData,
} from "./order.repository";
import { isVerifiedSuccessfulPayment, verifyPaymentBasketTransactions } from "./order-security";
import { recordCouponRedemption } from "./coupon.repository";
import { findRewardCouponForOrder } from "./reward-coupon";
import { absolutizeContractLinks, buyerContractCopy } from "./contract-copy";
import { createOrderAccessToken } from "./order-access-token";
import { resolveCheckoutTotals, type ResolvedCheckoutTotals } from "./checkout-totals";
import { buildPaymentBasketV2, NonPositiveBasketItemError, PAYMENT_BASKET_VERSION_V2, shippingBasketItemRef } from "./payment-basket";
import {
  checkoutPayloadDigest,
  createContractAcceptanceToken,
  readContractAcceptanceDigest,
  verifyContractAcceptanceToken,
} from "./checkout-security";

export { InsufficientStockError };
// Ödeme sepeti v2: indirim bir kalemi 0 TL'ye düşürdü (iyzico 0 TL kalem
// kabul etmez); checkout sipariş açılmadan reddedilir (bkz. payment-basket.ts).
export { NonPositiveBasketItemError as UnpayableBasketItemError };

export class EmptyCartError extends Error {}
export class UnavailableItemsError extends Error {}
export class PaymentInitError extends Error {
  constructor(message: string, readonly reason = "transport") { super(message); }
}
export class GuestEmailRequiredError extends Error {}
export class EmailBelongsToAccountError extends Error {}
export class InvalidContractAcceptanceError extends Error {}
export class IdempotencyConflictError extends Error {}
export class CheckoutInProgressError extends Error {}
// bkz. satın alma denetimi PF-3: aynı anahtarla açılmış deneme artık ödenmiş,
// kapanmış ya da iyzico formunun ömrü dolmuş - istemci yeni anahtar üretir.
export class CheckoutAttemptClosedError extends Error {}
// bkz. satın alma denetimi PF-19: 0 TL'lik tutar iyzico'ya gönderilemez.
export class ZeroTotalCheckoutError extends Error {}

// bkz. satın alma denetimi PF-3: iyzico Checkout Form token'ı ~30 dk
// geçerli. Bu pencereden eski bir denemenin formu yeniden döndürülmez
// (müşteriye ölü bir ödeme formu göstermemek için).
export const CHECKOUT_FORM_RESUME_WINDOW_MS = 25 * 60 * 1000;

export interface CheckoutPricingOptions {
  // bkz. satın alma denetimi PF-18: sepetin bir alt kümesi ödenirken o
  // kümeye uymayan session kuponu hata vermez, yalnız uygulanmaz (session'dan
  // da silinmez). Sepet, ödeme özeti, sözleşme ve checkout aynı kuralı izler.
  ignoreInvalidCoupon?: boolean;
}

export interface CheckoutOptions extends CheckoutPricingOptions {
  // bkz. satın alma denetimi PF-8: sözleşmeyi kabul eden isteğin
  // User-Agent'ı; IP startCheckout'un buyerIp parametresidir (request.ip).
  billingAddress?: BillingAddress;
  acceptanceUserAgent?: string;
}

// Sözleşme kabul delili için User-Agent: kontrol karakterleri temizlenir,
// en fazla 512 karakter saklanır; boşsa hiç yazılmaz.
export function normalizeAcceptanceUserAgent(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  // eslint-disable-next-line no-control-regex
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  return cleaned ? cleaned.slice(0, 512) : undefined;
}

function assertPayableTotal(total: number) {
  const kurus = toKurus(total.toFixed(2));
  if (kurus === null || kurus <= 0n) throw new ZeroTotalCheckoutError();
}

// Ödeme sepeti v2: kargo ücreti > 0 olan her satıcı için ayrı kargo kalemi
// (bkz. payment-basket.ts, order_shipping_charges). Tutar, sepet/sözleşme ile
// AYNI fiyat motorunun (resolveCheckoutTotals) satıcı kırılımından gelir.
export function paymentShippingCharges(
  orderNumber: string,
  vendorShipping: Array<{ vendorId: number; storeName?: string; fee: number }>,
) {
  return vendorShipping
    .filter((row) => (toKurus(row.fee.toFixed(2)) ?? 0n) > 0n)
    .map((row) => ({
      vendorId: row.vendorId,
      storeName: row.storeName ?? null,
      amount: row.fee.toFixed(2),
      paymentItemRef: shippingBasketItemRef(orderNumber, row.vendorId),
    }));
}

// Sözleşme önizlemesinde de aynı sepet kurulur: 0 TL'ye düşen kalem
// (ör. %100 kupon) müşteriye ödeme adımından ÖNCE bildirilir.
function assertPayableBasket(
  items: Array<{ productName: string; lineTotal: string }>,
  totals: Pick<ResolvedCheckoutTotals, "total" | "vendorFundedItemDiscounts" | "platformFundedItemDiscounts" | "vendorShipping">,
) {
  buildPaymentBasketV2({
    total: totals.total.toFixed(2),
    items: items.map((item, index) => ({
      paymentItemRef: `preview-${index}`,
      name: item.productName,
      total: item.lineTotal,
      campaignDiscount: (totals.vendorFundedItemDiscounts?.[index] ?? 0).toFixed(2),
      platformDiscount: (totals.platformFundedItemDiscounts?.[index] ?? 0).toFixed(2),
    })),
    shipping: paymentShippingCharges("preview", totals.vendorShipping ?? []),
  });
}

// bkz. satın alma denetimi PF-3: idempotency isteği özeti, imzalı sözleşme
// kabul durumunun özetine (token digest'i) ve sipariş notuna bağlanır. Böylece
// aynı anahtarla gelen tekrar sepeti yeniden hesaplamadan doğrulanabilir.
// Yeni siparişte digest, doğrulanmış acceptanceState'ten hesaplanır (token
// zaten bu duruma bağlı olduğu için ikisi aynı değerdir).
function checkoutRequestHash(acceptanceDigest: string, orderNote: string | undefined, billing?: BillingAddress) {
  if (billing) return checkoutPayloadDigest({ version: 3, acceptanceDigest, billing, orderNote: orderNote?.trim() || null });
  return checkoutPayloadDigest({ version: 2, acceptanceDigest, orderNote: orderNote?.trim() || null });
}

// bkz. satın alma denetimi PF-2: bireysel satıcının TCKN'si önizlemede
// yalnız ilk 3 ve son 2 hanesiyle gösterilir.
export function maskIdentityNumber(value: string | null): string | null {
  if (!value) return value;
  const trimmed = value.trim();
  if (trimmed.length <= 5) return "*".repeat(trimmed.length);
  return `${trimmed.slice(0, 3)}${"*".repeat(trimmed.length - 5)}${trimmed.slice(-2)}`;
}

function contractAcceptanceState(input: {
  billingAddress?: BillingAddress;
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
    ...(input.billingAddress ? { billingAddress: input.billingAddress } : {}),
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
  now = Date.now(),
) {
  if (!existing) return null;
  if (existing.customerId !== customerId || existing.checkoutRequestHash !== requestHash) {
    throw new IdempotencyConflictError();
  }
  // bkz. satın alma denetimi PF-3: ödenmiş/başarısız bir denemenin formu
  // tekrar verilmez (başarısız siparişin hâlâ açık iyzico formuyla ödeme
  // alınırsa para "eşleşmeyen ödeme"ye düşerdi); ömrü dolmuş form da öyle.
  if (existing.paymentStatus !== "pending") throw new CheckoutAttemptClosedError();
  if (existing.checkoutFormContent) {
    if (now - existing.createdAt.getTime() > CHECKOUT_FORM_RESUME_WINDOW_MS) throw new CheckoutAttemptClosedError();
    const paymentPageUrl = readPresentation(existing.checkoutFormContent, existing.paymentRef);
    if (!paymentPageUrl) throw new PaymentInitError("Bu oturumda yönlendirme bağlantısı yok. Sipariş durumunu kontrol edin.", "legacy");
    return { orderNumber: existing.orderNumber, paymentPageUrl };
  }
  throw new CheckoutInProgressError();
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
// gerçek checkout hem önizleme (previewContract) AYNI fonksiyonu kullanır;
// sözleşme kabul token'ı her zaman tam (maskesiz) bloklara bağlanır.
//
// bkz. satın alma denetimi PF-2: önizleme girişsiz ziyaretçiye de açık.
// Bireysel satıcının TCKN'si maskelenir, ev adresi yerine yalnız il/ilçe
// gösterilir (previewVendorBlocks). Siparişe yazılan sözleşme metni
// (contractSnapshot) DEĞİŞMEDİ - tam metnin içeriği hukuk kararını bekliyor.
async function buildContractVendorBlocks(
  items: Array<{ vendorId: number; productNameSnapshot: string; variantLabel?: string; unitPrice: string; quantity: number; total: string }>,
): Promise<{ vendorBlocks: ContractVendorBlock[]; previewVendorBlocks: ContractVendorBlock[] }> {
  const vendorIds = [...new Set(items.map((i) => i.vendorId))];
  const vendorRows = await fetchVendorsForCheckout(vendorIds);
  const vendorMap = new Map(vendorRows.map((v) => [v.id, v]));
  const vendorBlocks: ContractVendorBlock[] = [];
  const previewVendorBlocks: ContractVendorBlock[] = [];
  for (const vendorId of vendorIds) {
    const vendorItems = items.filter((i) => i.vendorId === vendorId);
    const vendor = vendorMap.get(vendorId);
    const lineTotal = vendorItems.reduce((sum, i) => sum + Number(i.total), 0).toFixed(2);
    const block: ContractVendorBlock = {
      vendorId,
      storeName: vendor?.storeName ?? "—",
      legalName: vendor ? (vendor.vendorType === "individual" ? vendor.fullName : vendor.storeName) : "—",
      taxId: vendor?.taxId ?? null,
      legalAddress: vendor?.legalAddress ?? null,
      items: vendorItems.map((i) => ({
        productNameSnapshot: i.productNameSnapshot,
        // bkz. satın alma denetimi PF-12: beden/renk sözleşmede de görünür.
        ...(i.variantLabel ? { variantLabel: i.variantLabel } : {}),
        unitPrice: i.unitPrice,
        quantity: i.quantity,
        total: i.total,
      })),
      lineTotal,
    };
    vendorBlocks.push(block);
    if (vendor?.vendorType === "individual") {
      const location = [vendor.shippingDistrict, vendor.shippingCity ?? vendor.city]
        .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
        .join(" / ");
      previewVendorBlocks.push({
        ...block,
        taxId: maskIdentityNumber(block.taxId),
        legalAddress: `${location || "—"} (açık adres gizlilik nedeniyle gösterilmez; talep halinde Platform tarafından iletilir)`,
      });
    } else {
      previewVendorBlocks.push(block);
    }
  }
  return { vendorBlocks, previewVendorBlocks };
}

// bkz. satın alma denetimi PF-6: kampanya indirimi sözleşmede adıyla görünür.
async function campaignNameFor(campaignId: number | null): Promise<string | null> {
  if (!campaignId) return null;
  return findCampaignNameById(campaignId).catch(() => null);
}

// Sepet + adres bilgisiyle, sipariş oluşturmadan Mesafeli Satış Sözleşmesi
// önizlemesi üretir. ÖNEMLİ: resolveCustomerId'yi ÇAĞIRMAZ - o fonksiyon
// misafir akışında createGuestCustomer ile DB'ye yazıyor (satır ~50); bu
// önizleme her açılışta çalıştığı için (kullanıcı formu açıp kapatabilir,
// henüz sipariş vermemiş olabilir) o yan etkiyi tetiklerse boş misafir
// hesapları birikir. Bunun yerine oturum açıksa var olan müşterinin
// e-postasını salt-okunur okur, değilse body'deki email'i doğrudan
// görüntüleme metnine koyar.
function contractVariantLabel(item: { variantLabel?: string; packageUnits?: number }) {
  return [item.variantLabel, (item.packageUnits ?? 1) > 1 ? `${item.packageUnits} parçalı paket` : undefined].filter(Boolean).join(" · ") || undefined;
}

export async function previewContract(
  sessionCustomerId: number | undefined,
  cart: CartLine[],
  shippingAddress: ShippingAddress,
  identityNumber: string,
  sessionBinding: string,
  email?: string,
  couponCode?: string,
  options: CheckoutOptions = {},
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

  const totals = await resolveCheckoutTotals(hydrated.items, productMap, couponCode, customerContext.customerIdForTotals, options);
  assertPayableTotal(totals.total);
  assertPayableBasket(hydrated.items, totals);

  const items = hydrated.items.map((item) => {
    const product = productMap.get(item.productId);
    if (!product) throw new UnavailableItemsError();
    return {
      vendorId: product.vendorId,
      productNameSnapshot: item.productName,
      ...(item.packageUnits ? { packageUnits: item.packageUnits } : {}),
      variantLabel: contractVariantLabel(item),
      unitPrice: item.unitPrice,
      quantity: item.quantity,
      total: item.lineTotal,
    };
  });

  const { vendorBlocks, previewVendorBlocks } = await buildContractVendorBlocks(items);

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
    billingAddress: options.billingAddress,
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
      vendorBlocks: previewVendorBlocks,
      campaignName: await campaignNameFor(totals.campaignId),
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
  options: CheckoutOptions = {},
) {
  if (cart.length === 0) throw new EmptyCartError();
  const customerContext = await resolveCheckoutCustomerContext(sessionCustomerId, email);
  if (!checkoutIdempotencyKey) throw new IdempotencyConflictError();

  // bkz. satın alma denetimi PF-3: sayfa yenilenince/geri gelinince istemci
  // aynı anahtarı (sessionStorage) tekrar gönderir. İlk denemenin stok
  // rezervasyonu stok-1 ürünü "pasif" yaptığı için sepet artık
  // hesaplanamaz; tekrar bu yüzden sepet hydrate EDİLMEDEN, imzalı sözleşme
  // özeti + not + müşteri eşleşmesiyle doğrulanır ve kayıtlı iyzico formu
  // döndürülür (yeni sipariş/rezervasyon açılmaz).
  const replayDigest = contractAccepted ? readContractAcceptanceDigest(contractAcceptanceToken) : null;
  if (replayDigest && customerContext.customerIdForTotals !== undefined) {
    const replay = replayExistingCheckout(
      await findOrderByCheckoutIdempotencyKey(checkoutIdempotencyKey),
      customerContext.customerIdForTotals,
      checkoutRequestHash(replayDigest, orderNote, options.billingAddress),
    );
    if (replay) return replay;
  }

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

  const {
    subtotal, shippingFee, discountAmount, total, couponId, couponCode: appliedCouponCode, campaignId,
    vendorFundedItemDiscounts = [], platformFundedItemDiscounts = [], vendorShipping = [],
  } = await resolveCheckoutTotals(hydrated.items, productMap, couponCode, customerContext.customerIdForTotals, options);
  assertPayableTotal(total);
  const orderNumber = `GS${Date.now()}${Math.floor(Math.random() * 1000)}`;

  const items = hydrated.items.map((item, index) => {
    const product = productMap.get(item.productId);
    if (!product) throw new UnavailableItemsError();
    return {
      vendorId: product.vendorId,
      productId: item.productId,
      // Satıcı finansmanlı kampanyanın bu kaleme düşen payı (hakediş brütünden düşülür).
      campaignDiscount: (vendorFundedItemDiscounts[index] ?? 0).toFixed(2),
      // Platform finansmanlı indirimin (kupon/platform kampanyası) kalem payı.
      platformDiscount: (platformFundedItemDiscounts[index] ?? 0).toFixed(2),
      paymentItemRef: randomUUID(),
      variantId: item.variantId,
      productNameSnapshot: item.productName,
      ...(item.packageUnits ? { packageUnits: item.packageUnits } : {}),
      // bkz. satın alma denetimi PF-12: beden/renk sipariş kalemine donmuş
      // kopya olarak yazılır (order_items.variant_label) ve sözleşmeye girer.
      variantLabel: contractVariantLabel(item),
      unitPrice: item.unitPrice,
      quantity: item.quantity,
      total: item.lineTotal,
    };
  });

  // Ödeme sepeti v2 (bkz. payment-basket.ts): net kalemler + satıcı başına
  // kargo kalemi, price = paidPrice = toplam. Sipariş/stok rezervasyonu
  // açılmadan önce kurulur: 0 TL'ye düşen kalem varsa checkout burada durur.
  const shippingCharges = paymentShippingCharges(orderNumber, vendorShipping);
  const paymentBasket = buildPaymentBasketV2({
    total: total.toFixed(2),
    items: items.map((item) => ({
      paymentItemRef: item.paymentItemRef,
      name: item.productNameSnapshot,
      total: item.total,
      campaignDiscount: item.campaignDiscount,
      platformDiscount: item.platformDiscount,
    })),
    shipping: shippingCharges,
  });

  const { vendorBlocks, previewVendorBlocks } = await buildContractVendorBlocks(items);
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
    billingAddress: options.billingAddress,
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

  const requestHash = checkoutRequestHash(checkoutPayloadDigest(acceptanceState), orderNote, options.billingAddress);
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

  const contractInput = {
    billingAddress: options.billingAddress,
    buyer: {
      fullName: shippingAddress.fullName,
      phone: shippingAddress.phone,
      email: customer.email,
      city: shippingAddress.city,
      district: shippingAddress.district,
      addressLine: shippingAddress.addressLine,
    },
    subtotal: subtotal.toFixed(2),
    shippingFee: shippingFee.toFixed(2),
    couponCode: appliedCouponCode,
    campaignName: await campaignNameFor(campaignId),
    discountAmount: discountAmount.toFixed(2),
    total: total.toFixed(2),
    orderNumber,
    date: new Date(),
  };
  const contractSnapshot = renderDistanceSalesContract({ ...contractInput, vendorBlocks });
  // bkz. PF-8: alıcıya e-postayla gönderilen ve "Sözleşmeyi görüntüle"de
  // gösterilen kopya - aynı an ve içerik, bireysel satıcının TCKN'si maskeli
  // ve ev adresi yerine il/ilçe (önizlemedeki bloklarla aynı).
  const contractBuyerCopy = renderDistanceSalesContract({ ...contractInput, vendorBlocks: previewVendorBlocks });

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
      contractBuyerCopy,
      contractAcceptedAt: new Date(),
      // bkz. satın alma denetimi PF-8: kabul delili (müşteriye dönmez).
      contractAcceptedIp: buyerIp?.slice(0, 64),
      contractAcceptedUserAgent: normalizeAcceptanceUserAgent(options.acceptanceUserAgent),
      checkoutIdempotencyKey,
      billingAddress: options.billingAddress ?? shippingAddress,
      checkoutRequestHash: requestHash,
      paymentBasketVersion: PAYMENT_BASKET_VERSION_V2,
      shippingCharges: shippingCharges.map(({ vendorId, amount, paymentItemRef }) => ({ vendorId, amount, paymentItemRef })),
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
  const bill = options.billingAddress ?? shippingAddress;
  let iyzicoResult;
  try {
    iyzicoResult = await initializeCheckoutForm({
      locale: "tr",
      conversationId: randomUUID(),
      // Sepet v2: price = paidPrice = Σ basketItems = sipariş toplamı.
      price: paymentBasket.price,
      paidPrice: paymentBasket.paidPrice,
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
        contactName: options.billingAddress?.company?.name ?? bill.fullName,
        city: bill.city,
        country: "Turkey",
        address: `${bill.district}, ${bill.addressLine}`,
      },
      basketItems: paymentBasket.basketItems,
    });
  } catch {
    await markOrderPaymentFailed(order.id);
    throw new PaymentInitError("Ödeme sağlayıcısına ulaşılamadı, lütfen birazdan tekrar deneyin");
  }

  const paymentPageUrl = hostedUrl(iyzicoResult?.paymentPageUrl, iyzicoResult?.token);
  if (iyzicoResult?.status !== "success" || !paymentPageUrl) {
    await markOrderPaymentFailed(order.id);
    const code = String(iyzicoResult?.errorCode ?? "");
    const reason = iyzicoResult?.status !== "success" ? (/^\d{1,8}$/.test(code) ? "provider_"+code : "provider_error")
      : !iyzicoResult.token ? "missing_token" : "invalid_hosted_url";
    throw new PaymentInitError("iyzico ödeme sayfası başlatılamadı. Lütfen tekrar deneyin.", reason);
  }
  await setOrderCheckoutPaymentData(order.id, iyzicoResult.token,
    JSON.stringify({ checkoutFormContent: "", paymentPageUrl }));
  return { orderNumber: order.orderNumber, paymentPageUrl };
}

// bkz. satın alma denetimi PF-1: ödeme sonucu üç durumludur. "pending",
// iyzico'nun kesin bir cevap vermediği (hata gövdesi, HTML/5xx, eksik
// paymentStatus, 3-D Secure sürüyor, doğrulama uyuşmazlığı, fraudStatus 0)
// durumdur: sipariş "pending" kalır, stok/kupon serbest BIRAKILMAZ,
// mutabakat (order-reconciliation.service.ts) tekrar sorar.
// "orphaned": iyzico'dan doğrulanmış (imza/tutar/kalem) başarılı ödeme geldi
// ama sipariş o sırada zaten "failed" (ör. mutabakat PAYMENT_ABANDON_MS
// sonrasında kapattı). Para çekildi, sipariş yeniden açılmaz/iade otomatik
// yapılmaz; "payment.orphaned" olayı admin incelemesine düşer. Müşteriye
// "başarısız, tekrar deneyin" DENMEZ - ikinci kez ödemeye itilirdi.
export type PaymentCallbackOutcome = "paid" | "failed" | "pending" | "orphaned";

// /siparis-sonucu yönlendirmesindeki success= değeri. true/false/pending eski
// bağlantılarla geriye dönük uyumludur; "review" yalnız orphaned içindir.
export type PaymentResultQueryState = "true" | "false" | "pending" | "review";

export function paymentResultQueryState(outcome: PaymentCallbackOutcome): PaymentResultQueryState {
  switch (outcome) {
    case "paid":
      return "true";
    case "pending":
      return "pending";
    case "orphaned":
      return "review";
    default:
      return "false";
  }
}

export interface PaymentCallbackResult {
  orderNumber: string;
  // Geriye dönük uyumluluk: yalnız outcome "paid" iken true.
  success: boolean;
  outcome: PaymentCallbackOutcome;
  pending?: true;
  // iyzico "SUCCESS" dedi ama sipariş doğrulanamadı (imza/tutar/kalem
  // uyuşmazlığı ya da fraudStatus 0 = inceleme). Para çekilmiş olabilir:
  // mutabakat bu siparişi yaş eşiğinde bile KAPATMAZ, insan incelemesi ister.
  providerReportedSuccess?: true;
  purchasedLines?: Array<{ productId: number; variantId?: number }>;
}

export interface PaymentCallbackOptions {
  // Tarayıcı dönüşünde (callback) kesin FAILURE siparişi hemen kapatır.
  // Mutabakat false geçer: alıcı açık formda yeniden deneyebileceği için
  // kapatma kararı PAYMENT_ABANDON_MS sonrasına bırakılır.
  closeOnDefinitiveFailure?: boolean;
  // Çağıran siparişi zaten token'la bulduysa tekrar sorgulanmaz.
  order?: Awaited<ReturnType<typeof findOrderByPaymentRef>>;
}

type PaidOrderRow = NonNullable<Awaited<ReturnType<typeof findOrderByPaymentRef>>>;

// Owner kuralı: üyenin bir sonraki alışverişine özel %5 kuponu e-postada.
export function rewardCouponEmailBlock(coupon: { code: string; value: string; usable: boolean } | null): string {
  if (!coupon?.usable) return "";
  return emailDivider()
    + `<p style="font-size:15px;"><strong>Bir sonraki alışverişine özel %${Number(coupon.value)} kuponun:</strong></p>`
    + `<p style="font-size:20px;font-weight:700;letter-spacing:2px;">${escapeHtml(coupon.code)}</p>`
    + `<p style="font-size:13px;">Süresi yoktur, tek kullanımlıktır ve yalnız hesabınla kullanılabilir. Kampanyalı ürünlerde kampanya ile birleştirilmez; sepette en avantajlı indirim uygulanır.</p>`;
}

function formatTl(value: string): string {
  return `${Number(value).toLocaleString("tr-TR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ₺`;
}

// bkz. kullanıcı isteği: "kargo sipariş şifre ... gibi mailler
// gönderelim" - ödeme gerçekten başarılı olunca müşteriye sipariş
// onayı e-postası gider. bkz. satın alma denetimi PF-4: çağıran bunu
// BEKLEMEZ (ateşle-unut), Resend takılsa da ödeme dönüşü gecikmez.
// PF-6/PF-12: indirim satırı ve beden/renk e-postada da görünür; tutarlar
// siparişte saklanan değerlerden gelir (yeniden hesaplanmaz).
async function sendOrderConfirmationEmail(order: PaidOrderRow) {
  const orderCustomer = await findCustomerById(order.customerId);
  if (!orderCustomer) return;
  const orderItemsDetail = await findOrderItemsForDetail(order.id);
  const itemsHtml = orderItemsDetail
    .map((i) =>
      emailProductRow({
        image: i.productImage,
        name: i.productNameSnapshot,
        meta: [i.vendorStoreName, i.variantLabel, `${i.quantity} adet`].filter(Boolean).join(" · "),
        priceHtml: `<strong>${formatTl(i.total)}</strong>`,
        href: `/urun/${i.productSlug}`,
      }),
    )
    .join("");
  const hasDiscount = (toKurus(order.discountAmount) ?? 0n) > 0n;
  const discountLabel = order.couponId ? "Kupon indirimi" : "Kampanya indirimi";
  const shippingText = (toKurus(order.shippingFee) ?? 0n) > 0n ? formatTl(order.shippingFee) : "Ücretsiz";
  const summaryRow = (label: string, value: string, strong = false) =>
    `<tr><td style="font-size:14px;padding:2px 0;${strong ? "font-weight:700;font-size:16px;" : ""}">${label}</td><td style="font-size:14px;padding:2px 0;text-align:right;${strong ? "font-weight:700;font-size:16px;" : ""}">${value}</td></tr>`;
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
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0">` +
    summaryRow("Ara Toplam", formatTl(order.subtotal)) +
    (hasDiscount ? summaryRow(discountLabel, `-${formatTl(order.discountAmount)}`) : "") +
    summaryRow("Kargo", shippingText) +
    summaryRow("Toplam", formatTl(order.total), true) +
    `</table>` +
    rewardCouponEmailBlock(await findRewardCouponForOrder(order.id)) +
    emailButton(trackHref, "Siparişimi Takip Et");
  await sendMail(orderCustomer.email, `Siparişiniz Alındı - #${order.orderNumber}`, renderEmailLayout(`Siparişiniz onaylandı - #${order.orderNumber}`, body));
  await sendContractCopyEmail(orderCustomer.email, order, orderCustomer.isGuest ? null : `${env.SITE_URL}/hesabim/siparisler/${order.orderNumber}/sozlesme`);
}

// bkz. satın alma denetimi PF-8: kabul edilen Mesafeli Satış Sözleşmesi ve Ön
// Bilgilendirme Formu alıcıya kalıcı veri saklayıcısıyla (e-posta) iletilir.
// Gövde, siparişte saklanan alıcı kopyasıdır (bireysel satıcı kimliği maskeli).
export function contractCopyEmailBody(contractHtml: string, orderNumber: string, viewHref: string | null): string {
  return emailHeading("Sözleşmeniz ve Ön Bilgilendirme Formunuz")
    + `<p><strong>#${escapeHtml(orderNumber)}</strong> numaralı siparişiniz için onayladığınız Mesafeli Satış Sözleşmesi ve Ön Bilgilendirme Formu aşağıdadır. Lütfen bu e-postayı saklayın.</p>`
    + emailDivider()
    + absolutizeContractLinks(contractHtml, env.SITE_URL)
    + (viewHref ? emailDivider() + emailButton(viewHref, "Sözleşmeyi Görüntüle") : "");
}

async function sendContractCopyEmail(to: string, order: PaidOrderRow, viewHref: string | null) {
  const html = buyerContractCopy(order);
  if (!html) return;
  await sendMail(
    to,
    `Mesafeli Satış Sözleşmeniz - #${order.orderNumber}`,
    renderEmailLayout(`Sözleşmeniz ve ön bilgilendirme formunuz - #${order.orderNumber}`, contractCopyEmailBody(html, order.orderNumber, viewHref)),
  );
}

export async function handlePaymentCallback(
  app: FastifyInstance,
  token: string,
  options: PaymentCallbackOptions = {},
): Promise<PaymentCallbackResult | null> {
  const { closeOnDefinitiveFailure = true } = options;
  // bkz. satın alma denetimi PF-4 / güvenlik denetimi L1: sipariş token'la
  // ÖNCE bulunur - bilinmeyen token iyzico çağrısı harcatmaz, zaten ödenmiş
  // siparişte iyzico'ya hiç gidilmez.
  const order = options.order !== undefined ? options.order : await findOrderByPaymentRef(token);
  if (!order) return null;
  const pendingResult = (): PaymentCallbackResult => ({ orderNumber: order.orderNumber, success: false, outcome: "pending", pending: true });
  const failedResult = (): PaymentCallbackResult => ({ orderNumber: order.orderNumber, success: false, outcome: "failed" });
  const orphanedResult = (): PaymentCallbackResult => ({ orderNumber: order.orderNumber, success: false, outcome: "orphaned" });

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
    return { orderNumber: order.orderNumber, success: true, outcome: "paid", purchasedLines: await getPurchasedLines(order.id) };
  }

  const result = await retrieveCheckoutForm(token);
  const classification = classifyCheckoutFormResult(result, { token, basketId: order.orderNumber });

  if (classification === "success") {
    // Callback tutar + token doğrulaması: iyzico'dan server-to-server alınan
    // sonuç, siparişin paymentRef'i/numarası ve tutarlarıyla (BigInt kuruş)
    // birebir eşleşmeli. Tamper edilmiş/yanlış-tutarlı "success" reddedilir.
    // bkz. satın alma denetimi PF-1/PF-4: uyuşmazlık (fraudStatus 0 = para
    // çekildi ama incelemede dahil) "başarısız" DEĞİL "pending"dir - müşteri
    // "tekrar deneyin" görüp ikinci kez ödemesin.
    // Sepet v1: kalemler = sipariş kalemleri; v2: + satıcı başına kargo
    // kalemleri (order_shipping_charges). Tutar kuralı sürüme göre
    // (isVerifiedSuccessfulPayment), kalem kümesi kayıtlı satırlara göre.
    const paymentBasket = verifyPaymentBasketTransactions(
      result.itemTransactions,
      await findOrderItemsForPayment(order.id),
      await findShippingChargesForPayment(order.id),
    );
    if (!verifyCheckoutFormSignature(result) || !paymentBasket || !isVerifiedSuccessfulPayment(result, order)) {
      app.log.error(
        { orderId: order.id, orderNumber: order.orderNumber, fraudStatus: result.fraudStatus, paymentId: result.paymentId },
        "Ödeme sağlayıcı sonucu bekleyen siparişle doğrulanamadı; sipariş bekletiliyor, inceleme gerekli",
      );
      return { ...pendingResult(), providerReportedSuccess: true };
    }

    // Koşullu geçiş (pending -> paid) yalnız BİR çağrıda başarılı olur;
    // event/bildirim üretimi buna bağlanır → eşzamanlı/tekrarlı callback'te
    // satın alma event'leri ve satıcı bildirimleri tekrar üretilmez.
    const transitioned = await markOrderPaid(order.id, result.paymentId, paymentBasket.items, paymentBasket.shipping);
    if (!transitioned) {
      const current = await findOrderByPaymentRef(token);
      if (current?.paymentStatus === "paid") {
        return { orderNumber: order.orderNumber, success: true, outcome: "paid", purchasedLines: await getPurchasedLines(order.id) };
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
        // Müşteriye "ödeme alındı, inceleniyor; tekrar ödemeyin" gösterilir
        // (bkz. checkout.routes.ts success=review). Aynı callback'in tekrarı
        // da buraya düşer; outbox kaydı idempotencyKey ile tekildir.
        return orphanedResult();
      }
      app.log.warn({ orderId: order.id, paymentStatus: current?.paymentStatus }, "Ödeme başarı geçişi başka bir durum tarafından kazanıldı");
      return pendingResult();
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
      try {
        emitBehavioralEvent(app, {
          type: "purchase",
          customerId: order.customerId,
          productId: item.productId,
          vendorId: item.vendorId,
          categoryId: item.categoryId,
        });
      } catch (err) {
        app.log.warn({ err, orderId: order.id }, "Satın alma event'i yayınlanamadı");
      }
      recordContentEvent("product", item.productId, "purchase", item.quantity).catch(() => {});
    }

    // bkz. satın alma denetimi PF-4: sipariş "paid" olarak commit edildi;
    // e-posta ve satıcı bildirimleri yanıtı BEKLETMEZ (ateşle-unut, hata
    // loglanır). Aksi halde Resend/DB takılması ödemesi alınmış müşteriye
    // 500/504 gösterip ikinci ödemeye itiyordu.
    void sendOrderConfirmationEmail(order).catch((err) =>
      app.log.warn({ err, orderId: order.id }, "Sipariş onayı e-postası gönderilemedi"),
    );

    // Her satıcıya (bir sipariş birden fazla satıcıya yayılabildiği için
    // tekilleştirilmiş) yeni sipariş bildirimi düşer.
    const vendorIds = [...new Set(items.map((i) => i.vendorId))];
    void Promise.allSettled(
      vendorIds.map((vendorId) =>
        createNotification(vendorId, "new_order", "Yeni Sipariş", `#${order.orderNumber} numaralı yeni bir siparişiniz var.`, "/satici/panel/siparisler"),
      ),
    ).then((results) => {
      for (const failed of results.filter((r): r is PromiseRejectedResult => r.status === "rejected")) {
        app.log.warn({ err: failed.reason, orderId: order.id }, "Satıcıya yeni sipariş bildirimi yazılamadı");
      }
    });

    return {
      orderNumber: order.orderNumber,
      success: true,
      outcome: "paid",
      purchasedLines: items.map((i) => ({ productId: i.productId, variantId: i.variantId ?? undefined })),
    };
  }

  // Sipariş zaten kapanmış (failed/refunded) ve iyzico başarı demiyor:
  // yapılacak bir şey yok.
  if (order.paymentStatus !== "pending") return failedResult();

  if (classification === "failure") {
    if (!closeOnDefinitiveFailure) return failedResult();
    await markOrderPaymentFailed(order.id);
    return failedResult();
  }

  // Kesin olmayan cevap: sipariş "pending" kalır. Tarayıcı dönüşünde error
  // seviyesinde loglanır (para çekilmiş olabilir); mutabakat her turda
  // tekrar sorduğu için orada warn yeterli.
  const raw = (result && typeof result === "object" ? result : {}) as Partial<CheckoutFormRetrieveSummary>;
  app.log[closeOnDefinitiveFailure ? "error" : "warn"](
    {
      orderId: order.id,
      orderNumber: order.orderNumber,
      providerStatus: raw.status,
      paymentStatus: raw.paymentStatus,
      errorCode: raw.errorCode,
      errorMessage: raw.errorMessage,
      responseType: typeof result,
    },
    "iyzico ödeme sonucu kesin değil; sipariş bekletiliyor (başarısız sayılmadı)",
  );
  return pendingResult();
}

interface CheckoutFormRetrieveSummary {
  status: string;
  paymentStatus: string;
  errorCode: string;
  errorMessage: string;
}
