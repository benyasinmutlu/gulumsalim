import { z } from "zod";
import { isShoutingTitle } from "../product-intelligence/normalize/text";
import { queryBooleanSchema } from "../catalog/catalog.schemas";

const slugPattern = /^[a-z0-9]+(-[a-z0-9]+)*$/;

// bkz. denetim raporu madde 5: "Ürün başlığı standardizasyonu" - karakter
// sınırı (normalizeTitle'daki NAME_MAX ile aynı) + tamamen büyük harfli
// spam başlık reddi. Fazla boşluk/kontrol karakteri temizliği zaten
// normalizeTitle() ile route katmanında yapılıyor (bkz. vendor-products.routes.ts).
const productNameSchema = z
  .string()
  .min(2)
  .max(200, "Ürün adı en fazla 200 karakter olabilir")
  .refine((value) => !isShoutingTitle(value), "Ürün adını tamamen büyük harfle yazmayın");

// bkz. denetim raporu madde 1: "Ürün kondisyonu zorunlu olmalı".
export const productConditionValues = ["new_with_tags", "new_without_tags", "very_good", "good", "used"] as const;
const productConditionSchema = z.enum(productConditionValues);

// bkz. denetim raporu madde 2: "Kusur/deformasyon sistemi" - "evet" ise
// açıklama zorunlu (fotoğraf zorunluluğu, ürünü onaya/aktife gönderirken
// ayrıca kontrol edilir, bkz. vendor-products.routes.ts PATCH).
const defectFields = {
  hasDefect: z.coerce.boolean().optional(),
  defectDescription: z.string().trim().max(500).optional(),
};
function refineDefect(data: { hasDefect?: boolean; defectDescription?: string }, ctx: z.RefinementCtx) {
  if (data.hasDefect && (!data.defectDescription || data.defectDescription.trim().length < 5)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["defectDescription"], message: "Kusuru en az birkaç kelimeyle açıklayın" });
  }
}

const measure = z.coerce.number().min(30).max(200);
const sizeChartSchema = z
  .record(
    z.string().trim().min(1).max(6),
    z.object({ bust: measure.optional(), waist: measure.optional(), hip: measure.optional() }),
  )
  .optional();

// bkz. kargo/PTT denetim raporu Faz 1 (2026-09-10): ürün/varyant fiziksel
// kargo verisi - üst sınırlar DB check constraint'leriyle (catalog.ts)
// birebir aynı (50kg / 500cm). Opsiyonel: satıcı doldurmazsa null kalır,
// mevcut ürünlere geriye dönük hiçbir değer zorlanmaz.
const weightGramsSchema = z.coerce
  .number({ message: "Ağırlık sayı olmalıdır" })
  .int("Ağırlık tam sayı (gram) olmalıdır")
  .min(0, "Ağırlık negatif olamaz")
  .max(50_000, "Ağırlık en fazla 50.000 gram olabilir");
const dimensionCmSchema = z.coerce
  .number({ message: "Ölçü sayı olmalıdır" })
  .min(0, "Ölçü negatif olamaz")
  .max(500, "Ölçü en fazla 500 cm olabilir");
const shippingDimensionFields = {
  weightGrams: weightGramsSchema.optional(),
  widthCm: dimensionCmSchema.optional(),
  heightCm: dimensionCmSchema.optional(),
  lengthCm: dimensionCmSchema.optional(),
};
// bkz. satıcı paneli denetimi M8: düzenlemede null = alanı temizle (önceden
// boşaltılan ağırlık/ölçü hiç gönderilmiyor, eski değer sonsuza dek kalıyordu).
const clearableShippingDimensionFields = {
  weightGrams: weightGramsSchema.nullable().optional(),
  widthCm: dimensionCmSchema.nullable().optional(),
  heightCm: dimensionCmSchema.nullable().optional(),
  lengthCm: dimensionCmSchema.nullable().optional(),
};

const optionalQueryText = z.preprocess(
  (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
  z.string().trim().max(100).optional(),
);

// bkz. satıcı paneli denetimi M1: boş değer (ör. temizlenen kategori özelliği)
// artık "bu özelliği sil" demek - önceden İngilizce bir Zod hatasıyla tüm
// kayıt reddediliyordu. Anahtar/değer hataları Türkçe.
const attributesSchema = z
  .record(
    z.string().trim().min(1, "Özellik adı boş olamaz").max(40, "Özellik adı en fazla 40 karakter olabilir"),
    z.string().trim().max(240, "Özellik değeri en fazla 240 karakter olabilir"),
  )
  .transform((attributes) => Object.fromEntries(Object.entries(attributes).filter(([, value]) => value !== "")))
  .refine((attributes) => Object.keys(attributes).length <= 20, "En fazla 20 ürün özelliği eklenebilir")
  .optional();

// Satış fiyatı (basePrice / varyant priceOverride) kuruş hassasiyetindedir:
// en fazla 2 ondalık ve en az 0,01 TL. Daha fazla ondalık (ör. 19.999)
// numeric(10,2)'ye yuvarlanarak sessizce değişiyor, sepet/ödeme toplamlarında
// kuruş farkı doğuruyordu.
export function hasAtMostTwoDecimals(value: number): boolean {
  return Number.isFinite(value) && Math.abs(value * 100 - Math.round(value * 100)) < 1e-6;
}

// bkz. satıcı paneli denetimi M8: fiyat sütunları numeric(10,2) - 100 milyon
// TL ve üstü önceden veritabanında taşıp 500 veriyordu.
export const MAX_PRICE = 99_999_999.99;
const salePriceSchema = z.coerce
  .number({ message: "Fiyat sayı olmalıdır" })
  .min(0.01, "Fiyat en az 0,01 TL olmalıdır")
  .max(MAX_PRICE, "Fiyat en fazla 99.999.999,99 TL olabilir")
  .refine(hasAtMostTwoDecimals, "Fiyat en fazla 2 ondalık basamak (kuruş) içerebilir");
const compareAtPriceSchema = z.coerce
  .number({ message: "Eski fiyat sayı olmalıdır" })
  .positive("Eski fiyat sıfırdan büyük olmalıdır")
  .max(MAX_PRICE, "Eski fiyat en fazla 99.999.999,99 TL olabilir");

const optionalQueryEnum = <const T extends readonly [string, ...string[]]>(values: T) =>
  z.preprocess((value) => (value === "" ? undefined : value), z.enum(values).optional());

// bkz. satıcı paneli denetimi I4: GET /vendor/products sayfalı/aranabilir.
export const VENDOR_PRODUCT_PAGE_SIZE_MAX = 100;
export const productListQuerySchema = z.object({
  search: optionalQueryText,
  status: optionalQueryEnum(["draft", "pending", "active", "inactive", "rejected"]),
  stock: optionalQueryEnum(["in_stock", "low", "out_of_stock"]),
  sort: z.preprocess(
    (value) => (value === "" || value == null ? "newest" : value),
    z.enum(["newest", "oldest", "updated", "price_asc", "price_desc", "stock_asc", "stock_desc", "name"]),
  ),
  page: z.preprocess((value) => (value === "" || value == null ? 1 : value), z.coerce.number().int().min(1).max(10_000)),
  pageSize: z.preprocess((value) => (value === "" || value == null ? 25 : value), z.coerce.number().int().min(1).max(VENDOR_PRODUCT_PAGE_SIZE_MAX)),
});

// Açılır listeler (kanal eşleme, koleksiyon) için hafif ürün listesi.
export const productPickerQuerySchema = z.object({
  search: optionalQueryText,
  limit: z.preprocess((value) => (value === "" || value == null ? 200 : value), z.coerce.number().int().min(1).max(500)),
  ids: z.preprocess(
    (value) => (typeof value === "string" && value.trim() !== "" ? value.split(",") : undefined),
    z.array(z.coerce.number().int().positive()).max(200).optional(),
  ),
});

// bkz. satıcı paneli denetimi I3: ürün listesinde çoklu seçim + toplu yayına
// alma/durdurma tek istekte; ürün bazında başarısızlıklar ayrı raporlanır.
export const bulkProductStatusSchema = z.object({
  productIds: z
    .array(z.number().int().positive())
    .min(1, "En az bir ürün seçin")
    .max(200, "Tek seferde en fazla 200 ürün seçebilirsiniz")
    .transform((ids) => [...new Set(ids)]),
  status: z.enum(["active", "inactive", "pending"], { message: "Geçersiz ürün durumu" }),
});

export const createProductSchema = z
  .object({
    categoryId: z.number().int().positive(),
    name: productNameSchema,
    // bkz. listeleme denetimi PL-10: istemcinin adresi yalnız ÖNERİ - sunucu
    // slugify eder, boşsa üründen türetir, doluysa son ek ekler (bkz.
    // vendor-products.rules.ts productSlugBase/pickAvailableProductSlug).
    slug: z.string().trim().max(200).optional(),
    description: z.string().optional(),
    attributes: attributesSchema,
    brand: z.string().min(1).optional(),
    // bkz. denetim raporu madde 1: her yeni ürün için zorunlu.
    condition: productConditionSchema,
    basePrice: salePriceSchema,
    compareAtPrice: compareAtPriceSchema.optional(),
    // bkz. kullanıcı isteği: "bireysel olarak ... 2. el ürün letgo dolap
    // gibi" ve sonrasında "normal kurumsal satıcılar için 2.el seçeneği
    // olmasın" - şema seviyesinde her iki tip de gönderebilir, ama route
    // katmanı (vendor-products.routes.ts) kurumsal satıcı için bunu her
    // zaman false'a zorlar.
    isSecondHand: z.coerce.boolean().optional(),
    // bkz. kullanıcı isteği: "kurumsal satıcıların stokları zorunlu olarak
    // girilmeli" - sadece varyantsız (renk/beden eklenmemiş) ürünlerde
    // kullanılır, route katmanında zorunlu kılınır (bireysel satıcıda
    // yoksayılıp hep 1'e zorlanır, bkz. vendor-products.routes.ts).
    stock: z.coerce.number().int().min(0).max(1_000_000).optional(),
    sizeChart: sizeChartSchema,
    packageUnits: z.coerce.number().int().min(1).max(100).optional(),
    ...defectFields,
    ...shippingDimensionFields,
  })
  .superRefine(refineDefect);

// "rejected" durumu kasıtlı olarak dışarıda bırakıldı - bir ürünü
// reddetmek admin'in yetkisinde (Faz 3), satıcı kendi ürününü sadece
// taslak/aktif/pasif arasında değiştirebilir. "pending" bireysel satıcının
// onaya gönder eylemi için (bkz. olay: 2026-08-02, vendor-auth.service.ts
// aynı isimli yorum) - route katmanında vendorType'a göre ayrıca
// kısıtlanır (bkz. vendor-products.routes.ts).
export const updateProductSchema = z
  .object({
    categoryId: z.number().int().positive().optional(),
    name: productNameSchema.optional(),
    slug: z.string().min(2).regex(slugPattern).optional(),
    description: z.string().optional(),
    attributes: attributesSchema,
    brand: z.string().min(1).optional(),
    condition: productConditionSchema.optional(),
    basePrice: salePriceSchema.optional(),
    // bkz. listeleme denetimi PL-5: null = eski (üstü çizili) fiyatı kaldır.
    // Önceden alan boşaltılınca hiçbir şey gönderilmiyordu ve indirim
    // sonsuza dek kalıyordu; satıcı sahte bir eski fiyat yazmaya itiliyordu.
    compareAtPrice: compareAtPriceSchema.nullable().optional(),
    status: z.enum(["draft", "pending", "active", "inactive"]).optional(),
    freeShipping: z.coerce.boolean().optional(),
    isSecondHand: z.coerce.boolean().optional(),
    stock: z.coerce.number().int().min(0).max(1_000_000).optional(),
    // bkz. satıcı paneli denetimi M8: beden tablosu oluşturduktan sonra da
    // düzenlenebilir; null = tabloyu kaldır.
    sizeChart: sizeChartSchema.nullable(),
    packageUnits: z.coerce.number().int().min(1).max(100).optional(),
    ...defectFields,
    ...clearableShippingDimensionFields,
  })
  .superRefine(refineDefect);

export const productIdParamsSchema = z.object({
  id: z.coerce.number().int().positive(),
});

// bkz. denetim raporu madde 2: kusur fotoğrafı, genel görsel yükleme
// ucuna (POST /vendor/products/:id/images) bir sorgu parametresiyle
// işaretlenir - ayrı bir endpoint gerekmedi (bkz. vendor-products.routes.ts).
export const productImageUploadQuerySchema = z.object({
  // bkz. listeleme denetimi PL-19: "?isDefectPhoto=false" önceden true sayılıyordu.
  isDefectPhoto: queryBooleanSchema,
});

export const productImageParamsSchema = z.object({
  id: z.coerce.number().int().positive(),
  imageId: z.coerce.number().int().positive(),
});

// bkz. kullanıcı isteği: "sku'yu otomatik oluştursun sistem" - satıcı
// isterse kendi SKU'sunu girebilir (entegrasyon/etiketleme ihtiyacı olabilir),
// ama varsayılan akış boş bırakılırsa sunucu otomatik ve benzersiz bir SKU
// üretir (bkz. vendor-products.repository.ts generateVariantSku).
export const createVariantSchema = z.object({
  sku: z.string().min(1).optional(),
  size: z.string().min(1).optional(),
  color: z.string().min(1).optional(),
  priceOverride: salePriceSchema.optional(),
  stock: z.coerce.number().int().min(0).max(1_000_000).default(0),
  ...shippingDimensionFields,
});

export const updateVariantSchema = z.object({
  sku: z.string().min(1).optional(),
  size: z.string().min(1).optional(),
  color: z.string().min(1).optional(),
  priceOverride: salePriceSchema.nullable().optional(),
  stock: z.coerce.number().int().min(0).max(1_000_000).optional(),
  ...clearableShippingDimensionFields,
});

export const productVariantParamsSchema = z.object({
  id: z.coerce.number().int().positive(),
  variantId: z.coerce.number().int().positive(),
});
