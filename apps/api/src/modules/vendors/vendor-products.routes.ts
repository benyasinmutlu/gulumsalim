import { FastifyPluginAsync } from "fastify";
import { removeProductFromIndex, syncProductToIndex, syncProductToIndexInBackground } from "../catalog/search-index.service";
import { MAX_TRENDYOL_IMAGE_SLOTS } from "./trendyol-import-media";
import { InvalidImageError, saveProductImage } from "./image-upload.service";
import { InvalidVideoError, saveVideo } from "../../lib/video-upload";
import { deleteObject } from "../../lib/storage";
import { deleteUnreferencedMedia, productMediaPrefixes } from "../../lib/media-references";
import { getCartCounts } from "../../lib/cart-product-index";
import { findVendorById } from "./vendor.repository";
import { notifyFavoritersOfPriceDrop, notifyFollowersOfNewProduct } from "../notifications/product-notification-triggers";
import { cleanDescription, normalizeBrand, normalizeTitle } from "../product-intelligence/normalize/text";
import { z } from "zod";
import { normalizeProductInput } from "../product-intelligence/normalize/index";
import { enrichProduct } from "../product-intelligence/enrichment/pipeline";
import { resolveCategoryValue } from "../product-intelligence/category-resolver";
import { assertProductReadyForPublication, ProductNotReadyError } from "../catalog/product-readiness.repository";
import { isProductUnderAdminTakedown } from "../catalog/product-moderation.repository";
import { assertSelectableCategory, CategoryNotSelectableError } from "../catalog/category-guard";
import { productFingerprint } from "../product-intelligence/dedupe/fingerprint";
import { compareAtPriceProblem } from "../product-intelligence/normalize/discount";
import {
  hasVariantIdentity,
  isProductSlugUniqueViolation,
  pickAvailableProductSlug,
  productImageCap,
  productSlugBase,
  variantPriceProblem,
  withSlugSuffix,
} from "./vendor-products.rules";
import {
  DuplicateVariantError,
  deleteProductImageById,
  deleteProductVariant,
  deleteVendorProduct,
  duplicateVendorProduct,
  findProductBySlugAnyVendor,
  findVendorProductFingerprints,
  findProductImageOwnedByVendor,
  findVariantOwnedByVendor,
  findVendorProduct,
  getVendorProductDetail,
  hasDefectPhoto,
  insertProductImageWithinCap,
  insertProductVariant,
  insertVendorProduct,
  listProductImages,
  recordProductSlugChange,
  reorderVendorProductImages,
  listProductVariants,
  listVendorProductPicker,
  listVendorProducts,
  listVendorProductsPage,
  setPrimaryProductImage,
  setVendorProductVideo,
  updateProductVariant,
  updateVendorProduct,
  updateVendorProductWithReview,
  type LockedProduct,
} from "./vendor-products.repository";
import { moderatedChangeReasons, reReviewResponseFields, reReviewStatus, type ModeratedProductPatch, type VendorType } from "./vendor-products.review";
import {
  bulkProductStatusSchema,
  createProductSchema,
  createVariantSchema,
  productIdParamsSchema,
  productImageParamsSchema,
  productImageUploadQuerySchema,
  productListQuerySchema,
  productPickerQuerySchema,
  productVariantParamsSchema,
  updateProductSchema,
  updateVariantSchema,
} from "./vendor-products.schemas";

// bkz. kullanıcı isteği (2026-08-02): "kullanıcıların şikayet ettiklerini
// araştır, o özellikler bizde de olsun" - araştırma, Türkiye pazaryerlerinde
// "eski fiyatın" satıştan hemen önce yapay olarak şişirilip sahte büyük
// indirim gösterilmesinin en yaygın/kanıtlanmış şikayet olduğunu ve
// Ticaret Bakanlığı'nın 2026-08-01'de bu "aldatıcı indirim" uygulamasını
// yönetmelikle yasakladığını ortaya koydu. Önceki halde compareAtPrice için
// basePrice'a göre HİÇBİR sınır yoktu (bir satıcı 10 TL'lik ürüne 10.000 TL
// "eski fiyat" yazıp "%99 indirim" gösterebilirdi). MAX_DISCOUNT_MULTIPLE
// gerçekçi bir tavan koyuyor (~%80 indirime kadar meşru, ötesi güven
// sorunu) - bu hem yasal uyum hem de platformun "sahte indirim yok" güven
// vaadinin (bkz. anasayfa "Neden Gülüm Şalım" bölümü) teknik güvencesi.
// bkz. listeleme denetimi PL-15: tavan artık toplu yükleme ve feed ile
// ortak (product-intelligence/normalize/discount.ts MAX_DISCOUNT_MULTIPLE).
function validateDiscountPricing(basePrice: number, compareAtPrice: number | null | undefined): string | null {
  const problem = compareAtPriceProblem(basePrice, compareAtPrice);
  // bkz. listeleme denetimi PL-12: mesajlar arayüzdeki "Eski Fiyat (üstü
  // çizili)" etiketiyle aynı dili kullanır ve indirimin nasıl kaldırılacağını söyler.
  if (problem === "not_higher") {
    return "Eski (üstü çizili) fiyat, satış fiyatından yüksek olmalı. İndirimi kaldırmak için Eski Fiyat alanını boş bırakın.";
  }
  if (problem === "too_high") {
    return "Eski (üstü çizili) fiyat gerçekçi olmayan şekilde yüksek görünüyor - lütfen ürünün gerçek eski satış fiyatını girin.";
  }
  return null;
}

// bkz. listeleme denetimi PL-8: kategori var ve aktif olmalı (eksik id
// önceden FK hatasıyla 500 veriyordu). Hata yoksa null.
async function selectableCategoryError(categoryId: number): Promise<string | null> {
  try {
    await assertSelectableCategory(categoryId);
    return null;
  } catch (err) {
    if (err instanceof CategoryNotSelectableError) return err.message;
    throw err;
  }
}

const MAX_IMAGE_UPLOAD_BYTES = 12 * 1024 * 1024;

function dimensionPatch(value: number | null | undefined): string | null | undefined {
  return value === null ? null : value?.toFixed(1);
}

type RouteProblem = { statusCode: number; error: { code?: string; message: string; details?: unknown } };

// Ürün durum değişikliğinin (taslak/onaya/aktif/pasif) iş kuralları. PATCH ve
// toplu durum ucu (bkz. satıcı paneli denetimi I3) aynı kuralları kullanır;
// sorun yoksa null döner.
async function statusChangeProblem(input: {
  productId: number;
  current: LockedProduct;
  vendorType: VendorType | undefined;
  status: "draft" | "pending" | "active" | "inactive";
  stock?: number;
  hasDefect?: boolean;
}): Promise<RouteProblem | null> {
  const { productId: id, current, vendorType, status } = input;
  // bkz. vendor-products.review.ts: bireysel satıcı yalnız yayındaki
  // (onaylanmış) bir ürünü durdurabilir. Önceden taslak/onay bekleyen ürün
  // "pasif"e alınıp oradan onaysız "aktif"e çekilebiliyordu (pasiften
  // aktife dönüş istisnası yalnız daha önce onaylanmış ürün içindir).
  if (status === "inactive" && current.status !== "active" && current.status !== "inactive" && vendorType === "individual") {
    return {
      statusCode: 403,
      error: { code: "individual_pause_requires_live", message: "Yalnızca yayındaki bir ürünü pasife alabilirsiniz. Ürünü yayına almak için 'Onaya Gönder'i kullanın." },
    };
  }
  if (status !== "active" && status !== "pending") return null;

  // bkz. olay: 2026-08-02 - bireysel satıcı bir ürünü taslak/reddedildi/
  // onay bekliyor durumundan doğrudan "aktif"e çekemez, admin onayından
  // geçmesi gerekir. Daha önce onaylanmış (yani "inactive"ten geliyor -
  // satıcı kendi durdurmuştu) bir ürünü yeniden aktif etmek istisna.
  //
  // bkz. güvenlik denetimi M2: admin'in "Pasife Al"/"Reddet" kararı
  // (bkz. product-moderation.repository.ts) satıcı tarafından - kurumsal
  // ya da bireysel - doğrudan "aktif"e çekilerek geri alınamaz; ürün
  // ancak "Onaya Gönder" ile yeniden admin incelemesine girebilir.
  if (status === "active" && current.status !== "active" && (await isProductUnderAdminTakedown(id))) {
    return {
      statusCode: 403,
      error: { code: "admin_takedown", message: "Bu ürün yönetici tarafından yayından kaldırıldı. Düzenleyip 'Onaya Gönder' ile yeniden incelemeye gönderebilirsiniz." },
    };
  }
  if (status === "active" && current.status !== "inactive" && vendorType === "individual") {
    return { statusCode: 403, error: { message: "Ürününüz yayınlanmadan önce admin onayından geçmesi gerekiyor. Önce 'Onaya Gönder'i kullanın." } };
  }
  // bkz. kullanıcı isteği (2026-08-03): "kurumsal satıcıların stokları
  // zorunlu olarak girilmeli" - varyantsız ürün stok girilmeden aktife
  // çekilemez (varyantı varsa stok variant seviyesinde tutulur).
  if (status === "active" && vendorType !== "individual") {
    const variants = await listProductVariants(id);
    const effectiveStock = input.stock ?? current.stock;
    if (variants.length === 0 && effectiveStock <= 0) {
      return { statusCode: 400, error: { message: "Ürünü yayınlamadan önce stok adedi girmelisiniz." } };
    }
  }
  // bkz. denetim raporu madde 2: "kusur ise fotoğraf zorunlu olsun".
  const effectiveHasDefect = input.hasDefect ?? current.hasDefect;
  if (effectiveHasDefect && !(await hasDefectPhoto(id))) {
    return { statusCode: 400, error: { message: "Kusur/deformasyon fotoğrafı yüklemeden ürün yayınlanamaz." } };
  }
  try {
    // bkz. listeleme denetimi PL-24: bireysel satıcının stock alanı
    // yoksayıldığı için hazırlık kontrolünde de kullanılmaz.
    await assertProductReadyForPublication(id, {
      stock: vendorType === "individual" ? undefined : input.stock,
      hasDefect: input.hasDefect,
    });
  } catch (err) {
    if (err instanceof ProductNotReadyError) {
      return { statusCode: 400, error: { code: "product_incomplete", message: err.message, details: { issues: err.issues } } };
    }
    throw err;
  }
  return null;
}

// Sayfa/süzgeç parametresi olmayan GET /vendor/products istekleri (dağıtım
// anında açık kalmış eski panel sekmeleri) eski dizi yanıtını almaya devam eder.
const PRODUCT_LIST_QUERY_KEYS = ["page", "pageSize", "search", "status", "stock", "sort"];

const vendorProductsRoutes: FastifyPluginAsync = async (app) => {
  // bkz. satıcı paneli denetimi I4: sayfalı, aranabilir, duruma göre
  // süzülebilir liste ({ items, total, page, pageSize, counts }).
  app.get("/vendor/products", { preHandler: app.requireVendor }, async (request, reply) => {
    const vendorId = request.session.vendorId!;
    const rawQuery = (request.query ?? {}) as Record<string, unknown>;
    if (!PRODUCT_LIST_QUERY_KEYS.some((key) => rawQuery[key] !== undefined)) {
      const rows = await listVendorProducts(vendorId);
      const cartCounts = await getCartCounts(app.redis, rows.map((r) => r.id));
      return reply.send(rows.map((r) => ({ ...r, cartCount: cartCounts.get(r.id) ?? 0 })));
    }
    const query = productListQuerySchema.parse(rawQuery);
    const page = await listVendorProductsPage(vendorId, query);
    const cartCounts = await getCartCounts(app.redis, page.items.map((r) => r.id));
    return reply.send({ ...page, items: page.items.map((r) => ({ ...r, cartCount: cartCounts.get(r.id) ?? 0 })) });
  });

  // Açılır listeler için hafif liste (kanal eşleme, koleksiyon ekranları).
  app.get("/vendor/products/picker", { preHandler: app.requireVendor }, async (request, reply) => {
    const query = productPickerQuerySchema.parse(request.query ?? {});
    const items = await listVendorProductPicker(request.session.vendorId!, query);
    return reply.send({ items });
  });

  // bkz. satıcı paneli denetimi I4/I7: düzenleme sayfası tek ürünü ister
  // (önceden bütün listeyi indirip içinde arıyordu).
  app.get("/vendor/products/:id", { preHandler: app.requireVendor }, async (request, reply) => {
    const { id } = productIdParamsSchema.parse(request.params);
    const product = await getVendorProductDetail(request.session.vendorId!, id);
    if (!product) return reply.status(404).send({ error: { message: "Ürün bulunamadı" } });
    const cartCounts = await getCartCounts(app.redis, [product.id]);
    return reply.send({ ...product, cartCount: cartCounts.get(product.id) ?? 0 });
  });

  // bkz. satıcı paneli denetimi I3: toplu yayına alma / durdurma / onaya
  // gönderme. Her ürün tekil PATCH ile AYNI kurallardan geçer; başarısız
  // olanlar (ör. fotoğrafsız taslak) ürün bazında Türkçe gerekçeyle döner.
  app.post("/vendor/products/bulk-status", { preHandler: [app.requireVendor, app.csrfProtection] }, async (request, reply) => {
    const vendorId = request.session.vendorId!;
    const { productIds, status } = bulkProductStatusSchema.parse(request.body);
    const vendor = await findVendorById(vendorId);
    const vendorType = vendor?.vendorType;
    const results: { id: number; name?: string; ok: boolean; status?: string; message?: string; issues?: unknown }[] = [];
    let followerNotified = false;
    for (const id of productIds) {
      const current = await findVendorProduct(vendorId, id);
      if (!current) {
        results.push({ id, ok: false, message: "Ürün bulunamadı" });
        continue;
      }
      if (current.status === status) {
        results.push({ id, name: current.name, ok: true, status });
        continue;
      }
      if (current.status === "pending" && status !== "pending") {
        results.push({ id, name: current.name, ok: false, message: "Ürün yönetici onayını bekliyor; onaylanınca durumu değiştirebilirsiniz." });
        continue;
      }
      const problem = await statusChangeProblem({ productId: id, current, vendorType, status });
      if (problem) {
        const issues = (problem.error.details as { issues?: unknown } | undefined)?.issues;
        results.push({ id, name: current.name, ok: false, message: problem.error.message, ...(issues ? { issues } : {}) });
        continue;
      }
      const updated = await updateVendorProduct(vendorId, id, { status });
      if (!updated) {
        results.push({ id, name: current.name, ok: false, message: "Ürün bulunamadı" });
        continue;
      }
      syncProductToIndex(id).catch(() => {});
      // Takipçilere toplu yayında tek bildirim gider (100 ürünlük bir
      // içe aktarmayı yayına almak 100 bildirim üretmesin).
      if (!followerNotified && status === "active" && (current.status === "draft" || current.status === "pending") && vendor) {
        followerNotified = true;
        notifyFollowersOfNewProduct(vendor.id, vendor.storeName, updated.name, updated.slug).catch(() => {});
      }
      results.push({ id, name: updated.name, ok: true, status: updated.status });
    }
    const updatedCount = results.filter((result) => result.ok).length;
    return reply.send({ results, updated: updatedCount, failed: results.length - updatedCount });
  });

  app.post("/vendor/products", { preHandler: [app.requireVendor, app.csrfProtection] }, async (request, reply) => {
    const input = createProductSchema.parse(request.body);

    const pricingError = validateDiscountPricing(input.basePrice, input.compareAtPrice);
    if (pricingError) {
      return reply.status(400).send({ error: { message: pricingError } });
    }

    const categoryProblem = await selectableCategoryError(input.categoryId);
    if (categoryProblem) {
      return reply.status(400).send({ error: { code: "category_not_selectable", message: categoryProblem } });
    }

    // bkz. olay: 2026-08-02 "bireysel satıcıların ürünleri yayınlanması için
    // onaylanması gerekiyor adminden ... en son adım yayınlaya basınca onay
    // sürecine gitmeli" - sihirbazın son adımı ürünü ancak Yayınla'ya
    // basılınca oluşturduğu için (bkz. new-product-form.tsx), bireysel
    // satıcıda bu an "pending" (onay bekliyor) demek. Kurumsal satıcıda
    // davranış değişmedi (draft, kendisi aktif eder).
    const vendor = await findVendorById(request.session.vendorId!);
    // Medya ve varyantlar ayrı isteklerle yüklendiği için temel kayıt her
    // zaman güvenli taslak başlar. Sihirbaz bütün zorunlu parçalar başarılı
    // olduktan sonra bireysel ürünü ayrıca onaya gönderir.
    const initialStatus = undefined;

    // Metin alanlarını ortak normalizasyon motorundan geçir (kopyala-yapıştırdan
    // gelen zero-width/kontrol karakterlerini temizler, boşlukları sadeleştirir).
    // Temizlik alanı boşaltırsa orijinale düşülür (güvenli, veri kaybı yok).
    const cleanName = normalizeTitle(input.name).value ?? input.name;
    const cleanDesc = cleanDescription(input.description ?? "").value ?? input.description;
    const cleanBrand = normalizeBrand(input.brand ?? "").value ?? input.brand;

    // Kopya uyarısı: aynı satıcıda aynı ad+kategori (parmak izi) zaten varsa
    // engelle (kaza eseri aynı ürünü ikinci kez eklemeyi önler).
    const fingerprint = productFingerprint(request.session.vendorId!, cleanName, { category: String(input.categoryId) });
    const vendorFingerprints = await findVendorProductFingerprints(request.session.vendorId!);
    if (vendorFingerprints.has(fingerprint)) {
      return reply.status(409).send({ error: { message: "Bu ürünü zaten eklemişsiniz (aynı ad ve kategori). Farklı bir ad deneyin." } });
    }

    // bkz. listeleme denetimi PL-10: adres doluysa 409 yerine kısa son ek.
    const slugBase = productSlugBase(input.slug, cleanName);
    const slug = await pickAvailableProductSlug(slugBase, async (candidate) => Boolean(await findProductBySlugAnyVendor(candidate)));
    if (!slug) {
      return reply.status(409).send({ error: { message: "Ürün için benzersiz bir adres üretilemedi, lütfen tekrar deneyin." } });
    }

    const productData = {
      categoryId: input.categoryId,
      name: cleanName,
      description: cleanDesc,
      attributes: input.attributes,
      brand: cleanBrand,
      basePrice: input.basePrice.toFixed(2),
      fingerprint,
      compareAtPrice: input.compareAtPrice?.toFixed(2),
      // bkz. kullanıcı isteği: "normal kurumsal satıcılar için 2.el seçeneği
      // olmasın" - istemci arayüzü kurumsal satıcıda bu seçeneği zaten
      // göstermiyor, ama doğrudan API isteğiyle atlatılamasın diye burada da
      // zorlanıyor.
      isSecondHand: vendor?.vendorType === "individual" ? input.isSecondHand : false,
      condition: input.condition,
      hasDefect: input.hasDefect,
      defectDescription: input.hasDefect ? input.defectDescription : undefined,
      status: initialStatus,
      // bkz. kullanıcı isteği (2026-08-03): "kurumsal satıcıların stokları
      // zorunlu olarak girilmeli bireysel satıcıların ise ... stoğu 1
      // olacak" - bireysel satıcıda istemciden ne gelirse gelsin hep 1'e
      // zorlanır (tek parça satılıyor, bkz. şema yorumuna). Kurumsal
      // satıcıda istemcinin girdiği stok aynen kullanılır - varyant
      // eklenecekse (renk/beden satırları) bu 0 kalabilir, o durumda gerçek
      // stok kaynağı variant toplamıdır (bkz. listVendorProducts
      // totalStock); ürünü aktife çekerken varyantsız + stok=0 ise PATCH
      // route'u reddeder (bkz. aşağıdaki "active" kontrolü).
      stock: vendor?.vendorType === "individual" ? 1 : (input.stock ?? 0),
      sizeChart: input.sizeChart,
      packageUnits: vendor?.vendorType === "business" ? input.packageUnits : undefined,
      weightGrams: input.weightGrams,
      widthCm: input.widthCm?.toFixed(1),
      heightCm: input.heightCm?.toFixed(1),
      lengthCm: input.lengthCm?.toFixed(1),
    };
    let product;
    try {
      product = await insertVendorProduct(request.session.vendorId!, { ...productData, slug });
    } catch (err) {
      // Kontrol ile INSERT arasında aynı adresi başka bir istek aldıysa (yarış)
      // 500 yerine bir kez yeni son ekle denenir.
      if (!isProductSlugUniqueViolation(err)) throw err;
      product = await insertVendorProduct(request.session.vendorId!, { ...productData, slug: withSlugSuffix(slugBase) });
    }
    syncProductToIndex(product.id).catch(() => {});
    return reply.status(201).send(product);
  });

  // Ürün-zeka ÖNERİ ucu (satıcı panelindeki "✨ Doldur" için). Girdiyi normalize
  // eder + enrichment cascade'i (rule/ml/ai) çalıştırıp öneri döner. HİÇBİR ŞEY
  // KAYDETMEZ - satıcı önerileri görüp düzenleyip normal kayıt akışını kullanır.
  // AI kapalıyken rule katmanı önerir (kategori/nitelik/şablon açıklama).
  app.post("/vendor/products/:id/duplicate", { preHandler: [app.requireVendor, app.csrfProtection] }, async (request, reply) => {
    const vendorId = request.session.vendorId!;
    const vendor = await findVendorById(vendorId);
    if (!vendor || vendor.vendorType === "individual") {
      return reply.status(403).send({ error: { message: "Taslak çoğaltma kurumsal satıcılara açıktır." } });
    }
    const { id } = productIdParamsSchema.parse(request.params);
    const { requestId } = z.object({ requestId: z.uuid() }).parse(request.body);
    // Admin'in reddettiği ya da yayından kaldırdığı (bkz. güvenlik denetimi
    // M2) bir ürünün kopyası, moderasyon kararını taşımayan yeni bir taslak
    // olarak yeniden yayına gönderilebiliyordu - kopyalama kaynağı bu
    // durumdaysa reddedilir.
    const source = await findVendorProduct(vendorId, id);
    if (!source) return reply.status(404).send({ error: { message: "Ürün bulunamadı" } });
    if (source.status === "rejected" || (await isProductUnderAdminTakedown(id))) {
      return reply.status(409).send({
        error: { code: "admin_takedown", message: "Yönetici tarafından reddedilen ya da yayından kaldırılan bir ürün kopyalanamaz. Ürünü düzenleyip 'Onaya Gönder' ile yeniden incelemeye gönderebilirsiniz." },
      });
    }
    const copy = await duplicateVendorProduct(vendorId, id, requestId);
    if (!copy) return reply.status(404).send({ error: { message: "Ürün bulunamadı" } });
    return reply.status(201).send(copy);
  });

  app.post("/vendor/products/enrich", { preHandler: [app.requireVendor, app.csrfProtection] }, async (request, reply) => {
    // Pahalı dış servis çağrısını yanlışlıkla çift tıklama/bot trafiğine karşı
    // satıcı başına sınırla. Redis geçici olarak yoksa ürün girişi bloklanmaz.
    try {
      const key = `ai-enrich:vendor:${request.session.vendorId}:${Math.floor(Date.now() / 60_000)}`;
      const count = await app.redis.incr(key);
      if (count === 1) await app.redis.expire(key, 70);
      if (count > 12) return reply.status(429).send({ error: { message: "AI yardımını çok sık kullandınız, lütfen bir dakika sonra tekrar deneyin" } });
    } catch {
      // fail-open: Redis arızası normal ürün girişini bozmasın
    }

    const factValue = z.string().trim().max(240);
    const body = z
      .object({
        name: z.string().trim().min(1).max(160),
        description: z.string().trim().max(2000).optional(),
        brand: z.string().trim().max(100).optional(),
        category: z.string().trim().max(100).optional(),
        sizes: z.string().trim().max(500).optional(),
        facts: z.object({
          condition: factValue.optional(),
          usage: factValue.optional(),
          defects: factValue.optional(),
          color: factValue.optional(),
          material: factValue.optional(),
          pattern: factValue.optional(),
          fit: factValue.optional(),
          collection: factValue.optional(),
          care: factValue.optional(),
          productType: factValue.optional(),
          targetAudience: factValue.optional(),
          notableFeatures: factValue.optional(),
        }).strict().optional(),
      })
      .strict()
      .parse(request.body);

    const vendor = await findVendorById(request.session.vendorId!);
    const ctx = {
      vendorId: request.session.vendorId!,
      sellerType: vendor?.vendorType,
      facts: Object.fromEntries(Object.entries(body.facts ?? {}).filter((entry): entry is [string, string] => Boolean(entry[1]))),
      resolveCategory: resolveCategoryValue,
    };
    const normalized = await normalizeProductInput(
      { name: body.name, description: body.description, brand: body.brand, category: body.category, sizes: body.sizes },
      { resolveCategory: resolveCategoryValue },
    );
    const enrichment = await enrichProduct(normalized, ctx);

    return reply.send({
      normalized: {
        name: normalized.name.value,
        description: normalized.description.value,
        brand: normalized.brand.value,
        categoryId: normalized.categoryId.value,
        sizes: normalized.sizes,
      },
      suggestions: {
        title: enrichment.title?.value ?? null,
        categoryId: enrichment.category?.value ?? null,
        description: enrichment.description?.value ?? null,
        attributes: enrichment.attributes ?? {},
      },
      guidance: enrichment.guidance ?? { missingInformation: [], warnings: [] },
      sources: enrichment.sources,
      issues: normalized.issues,
    });
  });

  app.patch("/vendor/products/:id", { preHandler: [app.requireVendor, app.csrfProtection] }, async (request, reply) => {
    const { id } = productIdParamsSchema.parse(request.params);
    const input = updateProductSchema.parse(request.body);

    // bkz. denetim raporu madde 17: fiyat düşüşü/ilk yayın bildirimlerinin
    // "öncesi" durumla kıyaslanması gerekiyor - aşağıdaki kontrol bloklarının
    // tekrar tekrar aynı ürünü çekmesini önlemek için burada bir kez alınır.
    const current = await findVendorProduct(request.session.vendorId!, id);
    // bkz. listeleme denetimi PL-23: sahiplik bilinmeden yayın-hazırlık
    // kontrolü çalışıp BAŞKA satıcının ürününün eksiklerini (görsel/stok)
    // 400 mesajında sızdırıyordu - ürün bu satıcının değilse hemen 404.
    if (!current) {
      return reply.status(404).send({ error: { message: "Ürün bulunamadı" } });
    }

    if (input.packageUnits !== undefined && input.packageUnits !== current.packageUnits) {
      const vendor = await findVendorById(request.session.vendorId!);
      if (vendor?.vendorType !== "business" || current.status !== "draft" || current.firstPublishedAt !== null) {
        return reply.status(409).send({ error: { message: "Paket içeriği yalnızca ilk yayından önce kurumsal taslaklarda değiştirilebilir." } });
      }
    }

    // bkz. listeleme denetimi PL-10: istenen adres başka üründeyse 409 yerine
    // kısa son ek eklenir (yanıttaki slug gerçek adrestir).
    let slugPatch: string | undefined;
    if (current && input.slug && input.slug !== current.slug) {
      const picked = await pickAvailableProductSlug(input.slug, async (candidate) => {
        const existing = await findProductBySlugAnyVendor(candidate);
        return Boolean(existing && existing.id !== id);
      });
      if (!picked) {
        return reply.status(409).send({ error: { message: "Ürün için benzersiz bir adres üretilemedi, lütfen tekrar deneyin." } });
      }
      slugPatch = picked;
    }

    // bkz. listeleme denetimi PL-8: yalnız kategori DEĞİŞİYORSA kontrol edilir
    // - pasifleşmiş bir kategoride kalmış ürünün diğer alanları yine
    // kaydedilebilsin (düzenleme formu kategori seçimini zorunlu tutar).
    if (current && input.categoryId !== undefined && input.categoryId !== current.categoryId) {
      const categoryProblem = await selectableCategoryError(input.categoryId);
      if (categoryProblem) {
        return reply.status(400).send({ error: { code: "category_not_selectable", message: categoryProblem } });
      }
    }


    if (input.status !== undefined) {
      const vendorType = (await findVendorById(request.session.vendorId!))?.vendorType;
      const problem = await statusChangeProblem({
        productId: id,
        current,
        vendorType,
        status: input.status,
        stock: input.stock,
        hasDefect: input.hasDefect,
      });
      if (problem) return reply.status(problem.statusCode).send({ error: problem.error });
    }

    if (input.basePrice !== undefined || input.compareAtPrice !== undefined) {
      if (current) {
        const effectiveBasePrice = input.basePrice ?? Number(current.basePrice);
        // bkz. listeleme denetimi PL-5: null açıkça "indirimi kaldır" demek -
        // eski değerle kıyaslanmaz.
        const effectiveCompareAtPrice =
          input.compareAtPrice === null
            ? null
            : (input.compareAtPrice ?? (current.compareAtPrice ? Number(current.compareAtPrice) : undefined));
        const pricingError = validateDiscountPricing(effectiveBasePrice, effectiveCompareAtPrice);
        if (pricingError) {
          return reply.status(400).send({ error: { message: pricingError } });
        }
      }
    }

    // bkz. POST handler'daki aynı gerekçe - kurumsal satıcı isSecondHand'i
    // doğrudan API isteğiyle de set edemesin.
    let isSecondHandOverride: boolean | undefined;
    if (input.isSecondHand !== undefined) {
      const vendor = await findVendorById(request.session.vendorId!);
      isSecondHandOverride = vendor?.vendorType === "individual" ? input.isSecondHand : false;
    }

    // bkz. yukarıdaki gerekçe - bireysel satıcının stoğu (hep 1, satılınca
    // sistem otomatik düşürür) doğrudan API isteğiyle değiştirilemesin, bu
    // yüzden onlarda gelen stock alanı sessizce yoksayılır (aşağıda ...input
    // yayılımından ÖNCE çıkarılır).
    const { stock: inputStock, ...restInput } = input;
    let stockPatch: number | undefined;
    if (inputStock !== undefined) {
      const vendor = await findVendorById(request.session.vendorId!);
      if (vendor?.vendorType !== "individual") stockPatch = inputStock;
    }

    // bkz. denetim raporu madde 5: create'te (normalizeTitle/cleanDescription/
    // normalizeBrand) uygulanan metin temizliği PATCH'te hiç yapılmıyordu -
    // bir satıcı düzenlemede fazla boşluk/kontrol karakteri eklerse temiz
    // kalmıyordu.
    const cleanName = restInput.name !== undefined ? (normalizeTitle(restInput.name).value ?? restInput.name) : undefined;
    const cleanDesc = restInput.description !== undefined ? (cleanDescription(restInput.description).value ?? restInput.description) : undefined;
    const cleanBrand = restInput.brand !== undefined ? (normalizeBrand(restInput.brand).value ?? restInput.brand) : undefined;

    const productPatch = {
      ...restInput,
      ...(cleanName !== undefined ? { name: cleanName } : {}),
      ...(cleanDesc !== undefined ? { description: cleanDesc } : {}),
      ...(cleanBrand !== undefined ? { brand: cleanBrand } : {}),
      slug: slugPatch,
      basePrice: input.basePrice?.toFixed(2),
      packageUnits: input.packageUnits,
      compareAtPrice: input.compareAtPrice === null ? null : input.compareAtPrice?.toFixed(2),
      defectDescription: input.hasDefect === false ? undefined : restInput.defectDescription,
      ...(isSecondHandOverride !== undefined ? { isSecondHand: isSecondHandOverride } : {}),
      ...(stockPatch !== undefined ? { stock: stockPatch } : {}),
      // bkz. satıcı paneli denetimi M8: null = temizle (kargo ölçüleri,
      // beden tablosu); undefined = değiştirme.
      sizeChart: input.sizeChart === null ? null : input.sizeChart,
      weightGrams: input.weightGrams,
      widthCm: dimensionPatch(input.widthCm),
      heightCm: dimensionPatch(input.heightCm),
      lengthCm: dimensionPatch(input.lengthCm),
    };
    // bkz. vendor-products.review.ts: bireysel satıcıda onaylanmış ürünün
    // denetlenen içeriği değişirse ürün, değişiklikle aynı UPDATE'te yeniden
    // incelemeye düşer. Karar, kilitli (güncel) satıra göre verilir.
    const vendorType = (await findVendorById(request.session.vendorId!))?.vendorType;
    const moderatedPatch: ModeratedProductPatch = {
      name: cleanName,
      brand: cleanBrand,
      categoryId: input.categoryId,
      description: cleanDesc,
      attributes: input.attributes,
      condition: input.condition,
      isSecondHand: isSecondHandOverride,
      hasDefect: input.hasDefect,
      defectDescription: productPatch.defectDescription,
      basePrice: input.basePrice,
      compareAtPrice: input.compareAtPrice,
    };
    const writeProduct = async (patch: typeof productPatch) => {
      if (vendorType !== "individual") {
        const row = await updateVendorProduct(request.session.vendorId!, id, patch);
        return row ? { product: row, reReviewStatus: null } : null;
      }
      return updateVendorProductWithReview(request.session.vendorId!, id, patch, (locked) =>
        reReviewStatus({
          vendorType,
          currentStatus: locked.status,
          requestedStatus: input.status,
          reasons: moderatedChangeReasons(locked, { ...moderatedPatch, slug: patch.slug }),
        }),
      );
    };
    let written;
    try {
      written = await writeProduct(productPatch);
    } catch (err) {
      // bkz. PL-10: kontrol ile UPDATE arasındaki yarışta bir kez yeni son ek.
      if (!slugPatch || !isProductSlugUniqueViolation(err)) throw err;
      slugPatch = withSlugSuffix(input.slug!);
      written = await writeProduct({ ...productPatch, slug: slugPatch });
    }
    if (!written) {
      return reply.status(404).send({ error: { message: "Ürün bulunamadı" } });
    }
    const { product: updated, reReviewStatus: reReview } = written;
    // bkz. denetim raporu: "301 yönlendirmeleri" - eski bağlantı kırılmasın.
    // (Kayıt artık güncelleme BAŞARILI olduktan sonra yazılır; önceden
    // reddedilen bir PATCH bile slug geçmişine satır ekleyebiliyordu.)
    if (current && slugPatch && current.slug !== slugPatch) {
      recordProductSlugChange(id, current.slug).catch(() => {});
    }
    syncProductToIndex(id).catch(() => {});

    // bkz. denetim raporu madde 17: "Favori ürün fiyat düştüğünde bildirim" -
    // yanıt süresini etkilemesin diye await edilmez (ateşle-unut, bkz.
    // incrementProductViewCount ile aynı desen).
    // Yeniden incelemeye düşen ürün sitede görünmüyor - bildirim linki boşa çıkardı.
    if (current && !reReview && updated.status === "active" && input.basePrice !== undefined && input.basePrice < Number(current.basePrice)) {
      notifyFavoritersOfPriceDrop(id, updated.name, updated.slug).catch(() => {});
    }
    // bkz. denetim raporu madde 17: "Takip edilen mağaza yeni ürün
    // eklediğinde bildirim" - ürün oluşturulduğunda değil, GERÇEKTEN
    // yayına girdiğinde (draft/pending -> active) tetiklenir; aksi halde
    // takipçiye henüz görünmeyen/onay bekleyen bir ürün linki gönderilirdi.
    if (current && input.status === "active" && (current.status === "draft" || current.status === "pending")) {
      const vendor = await findVendorById(request.session.vendorId!);
      if (vendor) notifyFollowersOfNewProduct(vendor.id, vendor.storeName, updated.name, updated.slug).catch(() => {});
    }

    return reply.send({ ...updated, ...reReviewResponseFields(reReview) });
  });

  app.delete("/vendor/products/:id", { preHandler: [app.requireVendor, app.csrfProtection] }, async (request, reply) => {
    const { id } = productIdParamsSchema.parse(request.params);
    const result = await deleteVendorProduct(request.session.vendorId!, id);
    if (result.blockedByOrders) {
      return reply.status(409).send({
        error: { message: "Bu ürün daha önce sipariş edildiği için silinemez. Bunun yerine ürünü pasife alabilirsiniz." },
      });
    }
    // bkz. listeleme denetimi PL-9
    if (result.blockedByFeed) {
      return reply.status(409).send({
        error: { code: "feed_linked", message: "Bu ürün bir XML/feed kaynağından geliyor; önce kaynaktan kaldırın." },
      });
    }
    if (!result.deleted) {
      return reply.status(404).send({ error: { message: "Ürün bulunamadı" } });
    }
    removeProductFromIndex(id).catch(() => {});
    for (const url of result.imageUrls ?? []) {
      deleteObject(url).catch(() => {});
    }
    return reply.send({ ok: true });
  });

  app.get("/vendor/products/:id/images", { preHandler: app.requireVendor }, async (request, reply) => {
    const { id } = productIdParamsSchema.parse(request.params);
    const product = await findVendorProduct(request.session.vendorId!, id);
    if (!product) {
      return reply.status(404).send({ error: { message: "Ürün bulunamadı" } });
    }
    return reply.send(await listProductImages(id));
  });

  app.patch("/vendor/products/:id/images/order", { preHandler: [app.requireVendor, app.csrfProtection] }, async (request, reply) => {
    const { id } = productIdParamsSchema.parse(request.params);
    const { imageIds } = z.object({ imageIds: z.array(z.number().int().positive()).min(1).max(MAX_TRENDYOL_IMAGE_SLOTS) }).parse(request.body);
    const result = await reorderVendorProductImages(request.session.vendorId!, id, imageIds);
    if (result === "not_found") return reply.status(404).send({ error: { message: "Ürün bulunamadı" } });
    if (result === "changed") return reply.status(409).send({ error: { message: "Fotoğraf listesi değişti. Sayfayı yenileyip tekrar deneyin." } });
    return reply.send({ ok: true });
  });

  app.post("/vendor/products/:id/images", { preHandler: [app.requireVendor, app.csrfProtection] }, async (request, reply) => {
    const { id } = productIdParamsSchema.parse(request.params);
    const { isDefectPhoto } = productImageUploadQuerySchema.parse(request.query);
    const product = await findVendorProduct(request.session.vendorId!, id);
    if (!product) {
      return reply.status(404).send({ error: { message: "Ürün bulunamadı" } });
    }
    // bkz. satıcı paneli denetimi I8: galeri ve kusur fotoğrafları ayrı sınırlanır.
    const defect = isDefectPhoto ?? false;
    const cap = productImageCap(defect);
    const imageCapMessage = defect
      ? `Bir ürüne en fazla ${cap} kusur fotoğrafı eklenebilir. Yenisini eklemek için önce birini silin.`
      : `Bir ürüne en fazla ${cap} fotoğraf eklenebilir. Yenisini eklemek için önce birini silin.`;
    // bkz. listeleme denetimi PL-26: sınır dolmuşsa dosya hiç okunmaz/kaydedilmez.
    // Kesin kontrol aşağıda, kilit altında yapılır (eşzamanlı yüklemeler).
    const sameKind = (await listProductImages(id)).filter((image) => Boolean(image.isDefectPhoto) === defect).length;
    if (sameKind >= cap) {
      return reply.status(409).send({ error: { message: imageCapMessage } });
    }

    const file = await request.file({ limits: { fileSize: MAX_IMAGE_UPLOAD_BYTES, files: 1 } });
    if (!file) {
      return reply.status(400).send({ error: { message: "Dosya bulunamadı" } });
    }
    // bkz. satıcı paneli denetimi M3: sınırı aşan dosya önceden try dışında
    // okunduğu için İngilizce "request file too large" dönüyordu.
    let buffer: Buffer;
    try {
      buffer = await file.toBuffer();
    } catch (err) {
      if ((err as { code?: string })?.code === "FST_REQ_FILE_TOO_LARGE") {
        return reply.status(413).send({ error: { code: "image_too_large", message: "Fotoğraf en fazla 12 MB olabilir. Daha küçük bir fotoğraf seçin." } });
      }
      throw err;
    }

    let storedUrl: string | null = null;
    try {
      const url = await saveProductImage(request.session.vendorId!, buffer, file.mimetype);
      storedUrl = url;
      // bkz. vendor-products.review.ts: bireysel satıcıda yeni görsel ürünü
      // görselle aynı transaction'da yeniden incelemeye düşürür.
      const vendorType = (await findVendorById(request.session.vendorId!))?.vendorType;
      const inserted = await insertProductImageWithinCap(id, url, defect, { vendorType });
      if (!inserted) {
        await deleteObject(url);
        storedUrl = null;
        return reply.status(409).send({ error: { message: imageCapMessage } });
      }
      const { reReviewStatus: reReview, ...image } = inserted;
      // bkz. listeleme denetimi PL-7: arama dokümanındaki vitrin görseli tazelensin
      // (yeniden incelemeye düşen ürün aynı senkronla aramadan gizlenir).
      syncProductToIndexInBackground(id, "görsel yükleme");
      return reply.status(201).send({ ...image, ...reReviewResponseFields(reReview), ...(reReview ? { productStatus: reReview } : {}) });
    } catch (err) {
      if (storedUrl) await deleteObject(storedUrl);
      if (err instanceof InvalidImageError) {
        return reply.status(400).send({ error: { message: err.message } });
      }
      throw err;
    }
  });

  app.delete(
    "/vendor/products/:id/images/:imageId",
    { preHandler: [app.requireVendor, app.csrfProtection] },
    async (request, reply) => {
      const { id, imageId } = productImageParamsSchema.parse(request.params);
      const image = await findProductImageOwnedByVendor(request.session.vendorId!, imageId);
      if (!image || image.productId !== id) {
        return reply.status(404).send({ error: { message: "Görsel bulunamadı" } });
      }
      const product = await findVendorProduct(request.session.vendorId!, id);
      if (product && (product.status === "active" || product.status === "pending")) {
        const images = await listProductImages(id);
        const sameKindCount = images.filter((item) => item.isDefectPhoto === image.isDefectPhoto).length;
        if ((!image.isDefectPhoto && sameKindCount <= 1) || (image.isDefectPhoto && product.hasDefect && sameKindCount <= 1)) {
          return reply.status(409).send({
            error: { code: "published_media_required", message: "Yayındaki/onaydaki ürünün zorunlu son görseli silinemez. Önce ürünü taslağa veya pasife alın." },
          });
        }
      }
      // bkz. vendor-products.review.ts: bireysel satıcıda görsel silme ürünü
      // silmeyle aynı transaction'da yeniden incelemeye düşürür.
      const vendorType = (await findVendorById(request.session.vendorId!))?.vendorType;
      const reReview = await deleteProductImageById(image.id, { productId: id, vendorType });
      // bkz. listeleme denetimi PL-7: dosya aşağıda silindiği için arama
      // dokümanı eski URL'yi tutarsa küçük resim kırılıyordu.
      syncProductToIndexInBackground(id, "görsel silme");
      // S3/local orphan temizliği (best-effort) - bkz. güvenlik denetimi C1:
      // yalnızca bu satıcının yüklediği ve başka satırın kullanmadığı dosya.
      deleteUnreferencedMedia([image.url], productMediaPrefixes(request.session.vendorId!)).catch(() => {});
      return reply.send({ ok: true, ...reReviewResponseFields(reReview), ...(reReview ? { productStatus: reReview } : {}) });
    },
  );

  app.post(
    "/vendor/products/:id/images/:imageId/primary",
    { preHandler: [app.requireVendor, app.csrfProtection] },
    async (request, reply) => {
      const { id, imageId } = productImageParamsSchema.parse(request.params);
      const image = await findProductImageOwnedByVendor(request.session.vendorId!, imageId);
      if (!image || image.productId !== id) {
        return reply.status(404).send({ error: { message: "Görsel bulunamadı" } });
      }
      // bkz. listeleme denetimi PL-22: kusur fotoğrafı vitrin (kart) görseli olamaz.
      if (image.isDefectPhoto) {
        return reply.status(400).send({ error: { message: "Kusur fotoğrafı vitrin görseli yapılamaz; ürünün genel bir görselini seçin." } });
      }
      await setPrimaryProductImage(id, imageId);
      syncProductToIndexInBackground(id, "vitrin görseli");
      return reply.send({ ok: true });
    },
  );

  app.get("/vendor/products/:id/variants", { preHandler: app.requireVendor }, async (request, reply) => {
    const { id } = productIdParamsSchema.parse(request.params);
    const product = await findVendorProduct(request.session.vendorId!, id);
    if (!product) {
      return reply.status(404).send({ error: { message: "Ürün bulunamadı" } });
    }
    return reply.send(await listProductVariants(id));
  });

  // bkz. listeleme denetimi PL-16: bireysel satıcı "tek parça, stok 1"
  // modelindedir (arayüz varyant kartını hiç göstermiyor); varyant API'si bu
  // kuralı doğrudan istekle aşmanın tek yoluydu (stok 1.000.000'a kadar).
  const individualVariantMessage = "Bireysel satıcılar beden/renk seçeneği ekleyemez; ürününüz tek parça olarak satılır.";

  app.post("/vendor/products/:id/variants", { preHandler: [app.requireVendor, app.csrfProtection] }, async (request, reply) => {
    const { id } = productIdParamsSchema.parse(request.params);
    const product = await findVendorProduct(request.session.vendorId!, id);
    if (!product) {
      return reply.status(404).send({ error: { message: "Ürün bulunamadı" } });
    }
    const vendor = await findVendorById(request.session.vendorId!);
    if (vendor?.vendorType === "individual") {
      return reply.status(403).send({ error: { message: individualVariantMessage } });
    }
    const input = createVariantSchema.parse(request.body);
    // bkz. listeleme denetimi PL-11: ne beden ne renk olan seçenek anlamsız.
    if (!hasVariantIdentity(input.size, input.color)) {
      return reply.status(400).send({ error: { message: "Seçenek için beden veya renkten en az birini girin." } });
    }
    const priceError = variantPriceProblem(
      input.priceOverride,
      Number(product.basePrice),
      product.compareAtPrice !== null ? Number(product.compareAtPrice) : null,
    );
    if (priceError) {
      return reply.status(400).send({ error: { code: "variant_price", message: priceError } });
    }
    let variant;
    try {
      variant = await insertProductVariant(id, {
        sku: input.sku,
        size: input.size,
        color: input.color,
        priceOverride: input.priceOverride?.toFixed(2),
        stock: input.stock,
        weightGrams: input.weightGrams,
        widthCm: input.widthCm?.toFixed(1),
        heightCm: input.heightCm?.toFixed(1),
        lengthCm: input.lengthCm?.toFixed(1),
      });
    } catch (err) {
      if (err instanceof DuplicateVariantError) {
        return reply.status(409).send({ error: { message: "Bu beden/renk seçeneği zaten var; stoğunu tablodan güncelleyin." } });
      }
      throw err;
    }
    syncProductToIndex(id).catch(() => {});
    return reply.status(201).send(variant);
  });

  app.patch(
    "/vendor/products/:id/variants/:variantId",
    { preHandler: [app.requireVendor, app.csrfProtection] },
    async (request, reply) => {
      const { id, variantId } = productVariantParamsSchema.parse(request.params);
      const owned = await findVariantOwnedByVendor(request.session.vendorId!, variantId);
      // bkz. listeleme denetimi PL-26: varyant URL'deki ürüne ait olmalı.
      if (!owned || owned.productId !== id) {
        return reply.status(404).send({ error: { message: "Varyant bulunamadı" } });
      }
      const vendor = await findVendorById(request.session.vendorId!);
      if (vendor?.vendorType === "individual") {
        return reply.status(403).send({ error: { message: individualVariantMessage } });
      }
      const input = updateVariantSchema.parse(request.body);
      if (input.priceOverride != null) {
        const product = await findVendorProduct(request.session.vendorId!, id);
        if (!product) return reply.status(404).send({ error: { message: "Ürün bulunamadı" } });
        const priceError = variantPriceProblem(
          input.priceOverride,
          Number(product.basePrice),
          product.compareAtPrice !== null ? Number(product.compareAtPrice) : null,
        );
        if (priceError) {
          return reply.status(400).send({ error: { code: "variant_price", message: priceError } });
        }
      }
      let updated;
      try {
        updated = await updateProductVariant(variantId, {
          ...input,
          priceOverride: input.priceOverride === null ? null : input.priceOverride?.toFixed(2),
          widthCm: dimensionPatch(input.widthCm),
          heightCm: dimensionPatch(input.heightCm),
          lengthCm: dimensionPatch(input.lengthCm),
        });
      } catch (err) {
        if (err instanceof DuplicateVariantError) {
          return reply.status(409).send({ error: { message: "Bu ürünün aynı beden/renk seçeneği zaten var." } });
        }
        throw err;
      }
      syncProductToIndex(id).catch(() => {});
      return reply.send(updated);
    },
  );

  app.delete(
    "/vendor/products/:id/variants/:variantId",
    { preHandler: [app.requireVendor, app.csrfProtection] },
    async (request, reply) => {
      const { id, variantId } = productVariantParamsSchema.parse(request.params);
      const owned = await findVariantOwnedByVendor(request.session.vendorId!, variantId);
      // bkz. listeleme denetimi PL-26: varyant URL'deki ürüne ait olmalı.
      if (!owned || owned.productId !== id) {
        return reply.status(404).send({ error: { message: "Varyant bulunamadı" } });
      }
      // bkz. listeleme denetimi PL-9: bağımlı kayıt varsa 500 yerine açık 409.
      const result = await deleteProductVariant(variantId);
      if (result.status === "blocked") {
        const message =
          result.reason === "orders"
            ? "Bu seçenek daha önce sipariş edildiği için silinemez. Satıştan kaldırmak için stoğunu 0 yapın."
            : result.reason === "feed"
              ? "Bu seçenek bir XML/feed kaynağından geliyor; önce kaynaktan kaldırın ya da stoğunu 0 yapın."
              : "Bu seçenek bir pazaryeri kanal eşleşmesinde kullanılıyor; önce eşleşmeyi kaldırın ya da stoğunu 0 yapın.";
        return reply.status(409).send({ error: { code: `variant_in_use_${result.reason}`, message } });
      }
      syncProductToIndex(id).catch(() => {});
      return reply.send({ ok: true });
    },
  );
  // ---- Ürün tanıtım videosu ----
  // Satıcı ürününe tek bir video ekler (MP4/WebM/MOV, maks. 50MB). Görsellerle
  // aynı mülkiyet + CSRF koruması; video storage sürücüsüne (S3) gider,
  // products.video_url'e yazılır. Yeni yükleme öncekini mantıksal olarak
  // değiştirir (eski dosya S3'te orphan kalabilir - temizlik ayrı iş).
  app.post("/vendor/products/:id/video", { preHandler: [app.requireVendor, app.csrfProtection] }, async (request, reply) => {
    const { id } = productIdParamsSchema.parse(request.params);
    const product = await findVendorProduct(request.session.vendorId!, id);
    if (!product) {
      return reply.status(404).send({ error: { message: "Ürün bulunamadı" } });
    }
    const file = await request.file();
    if (!file) {
      return reply.status(400).send({ error: { message: "Dosya bulunamadı" } });
    }
    const previousVideo = product.videoUrl;
    let storedUrl: string | null = null;
    try {
      const buffer = await file.toBuffer();
      const url = await saveVideo(`videos/${request.session.vendorId}`, buffer, file.mimetype);
      storedUrl = url;
      // Elle yüklenen video yapay zekâ etiketi taşımaz (bkz. products.video_ai_generated).
      // bkz. vendor-products.review.ts: bireysel satıcıda yeni video ürünü
      // aynı transaction'da yeniden incelemeye düşürür.
      const vendorType = (await findVendorById(request.session.vendorId!))?.vendorType;
      const written = await setVendorProductVideo(request.session.vendorId!, id, url, vendorType);
      if (!written) {
        await deleteObject(url);
        storedUrl = null;
        return reply.status(404).send({ error: { message: "Ürün bulunamadı" } });
      }
      if (previousVideo && previousVideo !== url) deleteObject(previousVideo).catch(() => {}); // eski videoyu temizle
      if (written.reReviewStatus) syncProductToIndexInBackground(id, "video yükleme");
      return reply.status(201).send({ ...written.product, ...reReviewResponseFields(written.reReviewStatus) });
    } catch (err) {
      if (storedUrl) await deleteObject(storedUrl);
      if (err instanceof InvalidVideoError) {
        return reply.status(400).send({ error: { message: err.message } });
      }
      if ((err as { code?: string })?.code === "FST_REQ_FILE_TOO_LARGE") {
        return reply.status(413).send({ error: { message: "Video çok büyük (en fazla 50MB)" } });
      }
      throw err;
    }
  });

  app.delete("/vendor/products/:id/video", { preHandler: [app.requireVendor, app.csrfProtection] }, async (request, reply) => {
    const { id } = productIdParamsSchema.parse(request.params);
    const product = await findVendorProduct(request.session.vendorId!, id);
    if (!product) {
      return reply.status(404).send({ error: { message: "Ürün bulunamadı" } });
    }
    await updateVendorProduct(request.session.vendorId!, id, { videoUrl: null, videoAiGenerated: false });
    if (product.videoUrl) deleteObject(product.videoUrl).catch(() => {}); // videoyu depodan da sil
    return reply.send({ ok: true });
  });
};

export default vendorProductsRoutes;
