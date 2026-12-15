import { ClientApiError } from "@/lib/client-api";
import { hardNavigateInternal } from "@/lib/navigation";

// Satıcı paneli ve satıcı kayıt/giriş formlarının ortak hata/slug yardımcıları.

const SIZE_UNITS: Record<string, string> = {
  characters: "karakter",
  items: "öğe",
  bytes: "bayt",
  entries: "kayıt",
};

function adjustBound(op: string, raw: string): number {
  const n = Number(raw);
  if (op === ">") return n + 1;
  if (op === "<") return n - 1;
  return n;
}

// bkz. mağaza UI denetimi VU-14: API'den gelen alan adının (ClientApiError.
// field) kullanıcıya gösterilen Türkçe karşılığı. Listede olmayan alanlarda
// önek eklenmez (genel mesaj yine gösterilir).
const FIELD_LABELS: Record<string, string> = {
  storeName: "Mağaza adı",
  storeSlug: "Mağaza adresi",
  fullName: "Ad soyad",
  email: "E-posta",
  phone: "Telefon",
  contactPhone: "İletişim telefonu",
  contactEmail: "İletişim e-postası",
  password: "Şifre",
  currentPassword: "Mevcut şifre",
  newPassword: "Yeni şifre",
  taxId: "Vergi / T.C. kimlik no",
  taxOffice: "Vergi dairesi",
  companyName: "Şirket unvanı",
  legalAddress: "Yasal adres",
  legalCity: "Fatura ili",
  legalDistrict: "Fatura ilçesi",
  bankIban: "IBAN",
  bankAccountHolder: "Hesap sahibi",
  bankName: "Banka",
  description: "Açıklama",
  name: "Ad",
  slug: "Adres (kısa ad)",
  title: "Başlık",
  subtitle: "Alt başlık",
  city: "İl",
  district: "İlçe",
  address: "Adres",
  addressLine: "Adres",
  postalCode: "Posta kodu",
  website: "Web sitesi",
  instagram: "Instagram",
  facebook: "Facebook",
  twitter: "X (Twitter)",
  youtube: "YouTube",
  tiktok: "TikTok",
  basePrice: "Fiyat",
  compareAtPrice: "Eski fiyat",
  priceOverride: "Seçenek fiyatı",
  stock: "Stok",
  sku: "Stok kodu",
  brand: "Marka",
  message: "Mesaj",
  body: "Mesaj",
  note: "Not",
  linkUrl: "Bağlantı",
  buttonText: "Buton metni",
  url: "Bağlantı",
  apiKey: "API anahtarı",
  apiSecret: "API gizli anahtarı",
  supplierId: "Satıcı ID",
  clientId: "Client ID",
  clientSecret: "Client secret",
};

// bkz. mağaza UI denetimi VU-14: API Zod doğrulama hatasında ilk alan
// mesajını döndürüyor (bkz. lib/client-api.ts firstValidationError) ve özel
// mesajı olmayan alanlarda bu Zod'un İngilizce varsayılanı oluyor ("Too
// small: expected string to have >=2 characters"). Bilinen kalıplar Türkçe
// genel bir mesaja çevrilir; Türkçe (özel) mesajlar olduğu gibi kalır.
// `field` verilirse (API details'inden) genel mesajın başına alanın Türkçe
// adı eklenir: "Mağaza adı: Bu alan en az 2 karakter olmalıdır."
export function translateValidationMessage(message: string, field?: string): string {
  const translated = translateZodDefault(message);
  const label = field ? FIELD_LABELS[field] : undefined;
  return translated !== message && label ? `${label}: ${translated}` : translated;
}

function translateZodDefault(message: string): string {
  const sized = /^Too (small|big): expected \w+ to have (>=|>|<=|<|exactly )(\d+) (\w+)$/.exec(message);
  if (sized) {
    const [, kind, op, raw, unit] = sized;
    const n = adjustBound(op, raw);
    const u = SIZE_UNITS[unit] ?? "karakter";
    if (op === "exactly ") return `Bu alan tam olarak ${n} ${u} olmalıdır.`;
    return kind === "small" ? `Bu alan en az ${n} ${u} olmalıdır.` : `Bu alan en fazla ${n} ${u} olabilir.`;
  }
  const valued = /^Too (small|big): expected \w+ to be (>=|>|<=|<|exactly )(-?[\d.]+)$/.exec(message);
  if (valued) {
    const [, kind, op, raw] = valued;
    if (op === "exactly ") return `Değer tam olarak ${raw} olmalıdır.`;
    if (op === ">") return `Değer ${raw} değerinden büyük olmalıdır.`;
    if (op === "<") return `Değer ${raw} değerinden küçük olmalıdır.`;
    return kind === "small" ? `Değer en az ${raw} olmalıdır.` : `Değer en fazla ${raw} olabilir.`;
  }
  if (/^Invalid string: must match pattern/.test(message)) {
    return "Geçersiz biçim: yalnızca küçük harf, rakam ve tire kullanın.";
  }
  if (message === "Invalid email address") return "Geçerli bir e-posta adresi girin.";
  if (message === "Invalid URL") return "Geçerli bir bağlantı girin (https:// ile başlamalı).";
  if (/^Invalid input: expected \w+, received undefined$/.test(message)) return "Zorunlu bir alan boş bırakılmış.";
  if (/^(Invalid|Unrecognized key)/.test(message)) return "Girilen bilgilerden biri geçersiz. Lütfen alanları kontrol edin.";
  return message;
}

export function isUnauthorized(err: unknown): boolean {
  return err instanceof ClientApiError && err.status === 401;
}

// bkz. mağaza UI denetimi VU-5: oturum süresi dolduğunda panel istekleri 401
// döner; kullanıcı sessizce takılı kalmak yerine giriş sayfasına alınır.
export function redirectToVendorLogin() {
  hardNavigateInternal("/satici/giris");
}

// Panel içi istek hatalarını kullanıcıya gösterilecek Türkçe mesaja çevirir.
// 401'de ayrıca /satici/giris'e yönlendirir (bkz. mağaza UI denetimi VU-5).
// bkz. mağaza denetimi VB-6: kilitli yasal kimlik alanlarının altındaki açıklama.
export const LEGAL_IDENTITY_LOCKED_NOTE =
  "Onaylanmış hesaplarda bu bilgi sözleşme ve faturalarda kullanıldığı için panelden değiştirilemez. Değişiklik için destek ekibimizle iletişime geçin.";

export function handleVendorApiError(err: unknown, fallback: string): string {
  if (err instanceof ClientApiError) {
    if (err.status === 401) {
      redirectToVendorLogin();
      return "Oturumunuzun süresi doldu, giriş sayfasına yönlendiriliyorsunuz…";
    }
    return translateValidationMessage(err.message, err.field) || fallback;
  }
  return fallback;
}

// Giriş/kayıt gibi oturum gerektirmeyen formlar için: yönlendirme yapmaz.
export function formErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof ClientApiError) return translateValidationMessage(err.message, err.field) || fallback;
  return fallback;
}

function asciiLower(value: string) {
  return value
    .toLocaleLowerCase("tr-TR")
    .replace(/ç/g, "c")
    .replace(/ğ/g, "g")
    .replace(/ı/g, "i")
    .replace(/ö/g, "o")
    .replace(/ş/g, "s")
    .replace(/ü/g, "u");
}

export function slugify(value: string) {
  return asciiLower(value)
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "");
}

// bkz. mağaza UI denetimi VU-20: yazarken her tuşta slugify() sondaki tireyi
// sildiği için "moda-evi" yazılamıyordu. Yazma sırasında sondaki tire korunur;
// blur/submit'te slugify() ile normalize edilir.
export function slugifyDraft(value: string) {
  return asciiLower(value)
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "");
}
