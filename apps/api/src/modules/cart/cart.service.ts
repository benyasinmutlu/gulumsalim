import { fetchPrimaryImages, fetchProductsForCart, fetchVariantsForCart } from "./cart.repository";
import { getShippingConfig, shippingProvider } from "../../lib/shipping";
import { listActiveCampaigns } from "../orders/campaign.repository";
import { computeCampaigns } from "../orders/campaign.service";
import type { CartLine } from "./cart.types";

export function lineKey(line: Pick<CartLine, "productId" | "variantId">): string {
  return `${line.productId}:${line.variantId ?? 0}`;
}

// bkz. satın alma denetimi PF-2: farklı satır sayısı sınırsızdı; tek bir
// sözleşme önizlemesiyle tüm bireysel satıcıların bilgileri toplanabiliyordu.
export const MAX_CART_LINES = 50;
export class CartLineLimitError extends Error {}

// mode "set" (bkz. satın alma denetimi PF-17, "Hemen Al"): satırın adedi
// toplanmaz, istenen adede eşitlenir - sepette zaten 2 adet varken 1 adet
// "Hemen Al" 3 adet tahsil etmesin.
export function addToCart(cart: CartLine[], line: CartLine, mode: "add" | "set" = "add"): CartLine[] {
  const key = lineKey(line);
  const existing = cart.find((c) => lineKey(c) === key);
  if (existing) {
    existing.quantity = mode === "set" ? Math.min(line.quantity, 20) : Math.min(existing.quantity + line.quantity, 20);
    return cart;
  }
  if (cart.length >= MAX_CART_LINES) throw new CartLineLimitError();
  return [...cart, line];
}

export function updateCartItem(cart: CartLine[], line: CartLine): CartLine[] {
  const key = lineKey(line);
  if (line.quantity === 0) {
    return cart.filter((c) => lineKey(c) !== key);
  }
  const existing = cart.find((c) => lineKey(c) === key);
  if (existing) {
    existing.quantity = line.quantity;
    return cart;
  }
  if (cart.length >= MAX_CART_LINES) throw new CartLineLimitError();
  return [...cart, line];
}

export type CartLineValidation = "ok" | "not_found" | "variant_required" | "variant_mismatch";

// bkz. satın alma denetimi PF-5: varyantlı ürün varyantsız satırla, ya da
// başka ürünün varyantıyla sepete eklenemez (yalnız elle hazırlanmış
// POST /cart/items ile mümkündü; web arayüzü zaten varyant seçtiriyor).
export async function validateCartLine(line: Pick<CartLine, "productId" | "variantId">): Promise<CartLineValidation> {
  const [productRows, variantRows] = await Promise.all([
    fetchProductsForCart([line.productId]),
    line.variantId ? fetchVariantsForCart([line.variantId]) : Promise.resolve([]),
  ]);
  const product = productRows[0];
  if (!product) return "not_found";
  if (line.variantId) {
    const variant = variantRows.find((v) => v.id === line.variantId);
    if (!variant || variant.productId !== line.productId) return "variant_mismatch";
    return "ok";
  }
  return product.hasVariants ? "variant_required" : "ok";
}

export function removeCartItem(cart: CartLine[], line: Pick<CartLine, "productId" | "variantId">): CartLine[] {
  const key = lineKey(line);
  return cart.filter((c) => lineKey(c) !== key);
}

// bkz. kullanıcı isteği: "Sepetinizdeki bazı ürünler artık uygun değil"
// uyarısı neden çıkıyor - kök neden: bu fonksiyon geçersiz (silinmiş/pasif
// ürün, silinmiş varyant) satırları sessizce ATLIYORDU ama session.cart'tan
// hiç SİLMİYORDU. Müşteri /sepet'i her ziyaret ettiğinde temiz bir liste
// görüyordu (hayalet satır hiç gösterilmiyordu, o yüzden düzeltecek bir şey
// yoktu), ama checkout.service.ts startCheckout içindeki
// `hydrated.items.length !== cart.length` kontrolü ham session.cart'ı
// kullandığı için HER denemede aynı hataya çarpıyordu - müşteri için
// çözümsüz görünen bir döngü. Artık geçerli satırlar da (`validCart`) ayrı
// döndürülüyor, çağıran taraf (cart.routes.ts) bunu session'a geri yazarak
// hayalet satırı gerçekten temizliyor.
// bkz. kullanıcı isteği: "kargo ücreti ne ise o yazsın" - sepet/ödeme
// sayfaları artık checkout ile TAMAMEN AYNI hesaplamayı (bkz. lib/shipping.ts)
// kullanarak gerçek kargo ücretini görüyor, önceden sadece checkout bunu
// biliyordu ve müşteriye hiç gösterilmiyordu.
// bkz. satın alma denetimi PF-3: `preserveLineKeys`, aynı müşterinin/
// oturumun AÇIK bekleyen siparişinin rezerve ettiği satırlardır (bkz.
// orders/own-pending-orders.ts). Bu satırlar kendi rezervasyonu yüzünden
// "pasif/tükendi" görünse de validCart'ta (session) KORUNUR, items'a girmez
// (şu an satın alınamaz) ve heldLines ile bildirilir. Sipariş ödenmeden
// kapanınca stok geri gelir ve satır kendiliğinden yeniden geçerli olur.
export interface HydrateCartOptions {
  preserveLineKeys?: Set<string>;
}

export interface HeldCartLine {
  productId: number;
  variantId?: number;
  productName: string;
}

export async function hydrateCart(cart: CartLine[], options: HydrateCartOptions = {}) {
  if (cart.length === 0) {
    const { freeShippingThreshold } = await getShippingConfig();
    return { items: [], subtotal: "0.00", validCart: [] as CartLine[], shippingFee: "0.00", shippingBreakdown: [], freeShippingThreshold, stockNotices: [], heldLines: [] as HeldCartLine[] };
  }

  const productIds = [...new Set(cart.map((c) => c.productId))];
  const variantIds = [...new Set(cart.map((c) => c.variantId).filter((id): id is number => id !== undefined))];

  const [productRows, variantRows, imageRows] = await Promise.all([
    fetchProductsForCart(productIds),
    fetchVariantsForCart(variantIds),
    fetchPrimaryImages(productIds),
  ]);

  const productMap = new Map(productRows.map((p) => [p.id, p]));
  const variantMap = new Map(variantRows.map((v) => [v.id, v]));
  const imageMap = new Map(imageRows.map((i) => [i.productId, i.url]));

  let subtotal = 0;
  const items: Array<{
    productId: number;
    productName: string;
    productSlug: string;
    vendorId: number; storeName: string; storeSlug?: string; compareAtPrice?: string;
    variantId?: number;
    variantLabel?: string;
    image: string | null;
    unitPrice: string;
    packageUnits?: number;
    quantity: number;
    lineTotal: string;
    availableStock?: number;
  }> = [];
  const validCart: CartLine[] = [];
  // bkz. kullanıcı isteği: "stok durumu sürekli kontrol ettirilmeli hem
  // sepette hemde ödeme yapılırken 14 tane şort etek var 30 tane
  // alabiliyorum bu olmamalı" - kök neden: sepete ekleme/güncelleme
  // miktarı hiçbir yerde variant.stock'a göre sınırlanmıyordu (sadece
  // sabit 20 üst sınırı vardı). GET/POST/PATCH /cart HER ZAMAN bu
  // fonksiyondan geçtiği için buradaki kırpma tüm giriş noktalarını tek
  // seferde kapsıyor - hem miktar gerçek stoğa indirilir hem de session'a
  // (validCart) düzeltilmiş haliyle geri yazılır.
  // bkz. kullanıcı isteği (2026-08-03): "kurumsal satıcıların stokları
  // zorunlu olarak girilmeli bireysel satıcıların ise stoğu 1 olacak" -
  // varyantsız ürünlerde de artık gerçek bir stok var (products.stock,
  // bkz. order.repository.ts decrementOrderItemStock aynı kural), o yüzden
  // onlar da aynı şekilde sınırlanır.
  const stockNotices: { productName: string; variantLabel?: string; availableStock: number }[] = [];
  const heldLines: HeldCartLine[] = [];
  const preserveIfHeld = (line: CartLine, productName: string) => {
    if (!options.preserveLineKeys?.has(lineKey(line))) return;
    validCart.push(line);
    heldLines.push({ productId: line.productId, variantId: line.variantId, productName });
  };

  for (const line of cart) {
    const product = productMap.get(line.productId);
    // Ürün silinmiş ya da satıcı askıya alınmışsa sepette sessizce görünmez
    // olur - checkout aşamasında zaten yeniden doğrulanır.
    if (!product || product.vendorStatus !== "active") continue;
    // Pasif ürün: bireysel satıcının tek parçası kendi bekleyen siparişimizce
    // rezerve edilmişse satır korunur (PF-3), aksi halde düşer.
    if (product.status !== "active") {
      preserveIfHeld(line, product.name);
      continue;
    }

    const variant = line.variantId ? variantMap.get(line.variantId) : undefined;
    if (line.variantId && !variant) continue;
    // bkz. satın alma denetimi PF-5: varyant bu ürüne ait olmalı; varyantlı
    // ürün varyantsız satırla (basePrice + bayat ürün stoğu) alınamaz.
    if (variant && variant.productId !== line.productId) continue;
    if (!variant && product.hasVariants) continue;

    const variantLabel = variant ? [variant.size, variant.color].filter(Boolean).join(" / ") : undefined;
    const availableStock = variant ? variant.stock : product.stock;
    let quantity = line.quantity;
    if (availableStock <= 0 && options.preserveLineKeys?.has(lineKey(line))) {
      // Stok kendi bekleyen siparişimizin rezervasyonuyla tükenmiş: satır
      // korunur, uyarı yerine heldLines ile bildirilir (PF-3).
      preserveIfHeld(line, product.name);
      continue;
    }
    if (quantity > availableStock) {
      stockNotices.push({ productName: product.name, variantLabel, availableStock });
      quantity = availableStock;
    }
    if (quantity <= 0) continue; // stok tükenmiş - satır sessizce düşer

    const unitPrice = variant?.priceOverride ?? product.basePrice;
    const lineTotal = Math.round(Number(unitPrice) * 100) * quantity;
    subtotal += lineTotal;

    items.push({
      productId: product.id,
      productName: product.name,
      productSlug: product.slug,
      vendorId: product.vendorId, storeName: product.storeName, storeSlug: product.storeSlug,
      compareAtPrice: product.compareAtPrice && Number(product.compareAtPrice) > Number(unitPrice) ? product.compareAtPrice : undefined,
      variantId: variant?.id,
      variantLabel,
      image: imageMap.get(product.id) ?? null,
      unitPrice,
      ...((product.packageUnits ?? 1) > 1 ? { packageUnits: product.packageUnits } : {}),
      quantity,
      lineTotal: (lineTotal / 100).toFixed(2),
      availableStock,
    });
    validCart.push({ ...line, quantity });
  }

  const { shippingFee: baseShippingFee, freeShippingThreshold } = await getShippingConfig();
  // bkz. kargo/PTT denetim raporu Faz 3.1 (2026-09-10): "Sepet ile checkout
  // aynı shipping business rule'larını kullanmalı" tespiti - checkout-totals.ts
  // resolveCheckoutTotals() kampanya kaynaklı ücretsiz kargoyu (free_shipping
  // tipi kampanyalar) computeVendorShipping girdisine dahil ediyordu, burası
  // ETMİYORDU (sadece ürünün kendi freeShipping bayrağına bakıyordu). computeCampaigns
  // ZATEN tek/paylaşılan business rule (campaign.service.ts) - burada YENİDEN
  // YAZILMADI, checkout ile AYNI fonksiyon AYNI şekilde çağrılıyor.
  const campaigns = computeCampaigns(
    await listActiveCampaigns(),
    items.map((item) => {
      const product = productMap.get(item.productId);
      return {
        productId: item.productId,
        vendorId: product?.vendorId ?? 0,
        categoryId: product?.categoryId ?? 0,
        lineTotal: Number(item.lineTotal),
      };
    }),
  );
  const freeShippingVendors = new Set(campaigns.freeShippingVendorIds);
  // Satıcı-bazlı kargo (bkz. lib/shipping.ts computeVendorShipping): her satıcı
  // için ayrı ücret, o satıcının toplamı eşiği geçince/tümü ücretsizse sıfır.
  // Checkout toplamla BİREBİR aynı hesabı kullanır; burada ayrıca müşteriye
  // gösterilecek satıcı kırılımı da üretilir.
  const shippingLines = items.map((item) => {
    const p = productMap.get(item.productId);
    return {
      vendorId: p?.vendorId ?? 0,
      storeName: p?.storeName ?? "Mağaza",
      lineTotal: Number(item.lineTotal),
      freeShipping: p?.freeShipping === true || (p ? freeShippingVendors.has(p.vendorId) : false),
    };
  });
  // bkz. kargo/PTT denetim raporu Faz 3 (2026-09-10): checkout ile AYNI
  // provider'dan geçer (ManualShippingProvider = computeVendorShipping()'in
  // abstraction arkasına taşınmış hali, davranış birebir aynı) - sepet/
  // checkout arasında hesap driftini engelleyen kural (bkz. yukarıdaki
  // yorum) böylece korunmuş oluyor.
  const { total: shippingFee, breakdown } = await shippingProvider.calculateQuote(shippingLines, baseShippingFee, freeShippingThreshold);
  const shippingBreakdown = breakdown.map((b) => ({ storeName: b.storeName ?? "Mağaza", fee: b.fee.toFixed(2), free: b.free }));

  return { items, subtotal: (subtotal / 100).toFixed(2), validCart, shippingFee: shippingFee.toFixed(2), shippingBreakdown, freeShippingThreshold, stockNotices, heldLines };
}
