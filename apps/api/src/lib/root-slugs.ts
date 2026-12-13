// bkz. mağaza denetimi VB-2 / VU-3: kök seviyedeki /{slug} adresi CMS
// sayfaları, mağazalar, anasayfa bölümleri ve kategoriler arasında PAYLAŞILAN
// tek bir ad alanı (apps/web/src/app/(site)/[slug]/page.tsx). Next'in statik
// üst seviye rotaları ([slug] yakalayıcısından ÖNCE eşleşir) ve nginx/Next
// yönlendirmeleri bu ad alanını ayrıca gölgeler: "sepet" adlı bir mağaza hiç
// açılmaz, "elbiseler" adlı bir mağaza ise eski kategori yönlendirmesinin
// (apps/web/src/lib/category-redirects.ts) arkasında kalır.
//
// Liste apps/web/src/app ve apps/web/src/app/(site) altındaki dinamik
// ([..]) ve grup ((..)) olmayan tüm üst seviye klasörlerden üretildi; yeni
// bir üst seviye rota eklendiğinde root-slugs.test.ts bu listeyi
// güncellemeyi hatırlatır.
const NEXT_APP_ROUTE_SEGMENTS = [
  // apps/web/src/app
  "admin",
  "e-posta-dogrulama",
  "giris",
  "kayit",
  "onizleme",
  "sanal-deneme",
  "satici",
  "sifre-sifirla",
  "sifremi-unuttum",
  "uyelik-tamamla",
  // apps/web/src/app/(site)
  "arama",
  "hesabim",
  "kampanyalar",
  "kategori",
  "koleksiyonlar",
  "magaza",
  "magazalar",
  "odeme",
  "sana-ozel",
  "sepet",
  "seckiler",
  "siparis-sonucu",
  "siparis-takip",
  "urun",
  "urunler",
  "yardim",
] as const;

// nginx (infra/nginx) ve Next (next.config.ts rewrites, metadata dosyaları)
// tarafından yakalanan ya da ileride yakalanması muhtemel kök yollar.
const INFRA_ROOT_SEGMENTS = [
  "api",
  "uploads",
  "_next",
  "static",
  "public",
  "favicon",
  "robots",
  "sitemap",
] as const;

// apps/web/src/lib/category-redirects.ts LEGACY_CATEGORY_REDIRECTS anahtarları -
// [slug] sayfası bunları her şeyden önce kalıcı olarak yönlendirir.
const LEGACY_CATEGORY_KEYS = [
  "ayakkabi-canta",
  "elbiseler",
  "bluzlar",
  "pantolonlar",
  "etekler",
  "ceketler",
  "aksesuarlar",
  // RETIRED_CATEGORY_SLUGS: kaldırılan kategoriler (anasayfaya yönlenir).
  "ev-yasam",
] as const;

export const RESERVED_ROOT_SLUGS: ReadonlySet<string> = new Set<string>([
  ...NEXT_APP_ROUTE_SEGMENTS,
  ...INFRA_ROOT_SEGMENTS,
  ...LEGACY_CATEGORY_KEYS,
]);

export function isRootSlugReserved(slug: string): boolean {
  return RESERVED_ROOT_SLUGS.has(slug.trim().toLowerCase());
}
