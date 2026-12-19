import "dotenv/config";
import { z } from "zod";

// "true"/"false" gibi açık/kapalı env değerleri. z.coerce.boolean() "false"
// string'ini true sayacağı için kullanılmaz; tanımsız/boş değer varsayılana düşer.
function envFlag(defaultValue: boolean) {
  return z
    .preprocess(
      (value) => (value === undefined || value === "" ? undefined : String(value).trim().toLowerCase()),
      z.enum(["true", "false", "1", "0", "yes", "no", "on", "off"]).optional(),
    )
    .transform((value) => (value === undefined ? defaultValue : ["true", "1", "yes", "on"].includes(value)));
}

// Boş string'i "tanımsız" sayan opsiyonel alan (systemd EnvironmentFile'da
// "MIKRO_API_KEY=" gibi boş satırlar boot'u kırmasın).
function optionalEnv<T extends z.ZodTypeAny>(schema: T) {
  return z.preprocess((value) => (value === undefined || value === "" ? undefined : value), schema.optional());
}

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  PORT: z.coerce.number().int().positive().default(3000),

  DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().url(),

  SESSION_SECRET: z.string().min(32),
  // Admin TOTP sırları ve kurtarma kodu doğrulama anahtarı. Opsiyonel parse
  // edilir; MFA uçları değer yoksa fail-closed davranır. Production'da ayrı,
  // rastgele en az 32 karakterlik bir secret olarak tanımlanır.
  MFA_ENC_KEY: z.string().min(32).optional(),

  MEILISEARCH_URL: z.string().url(),
  MEILISEARCH_API_KEY: z.string().min(1),

  DISCOVERY_SERVICE_URL: z.string().url(),
  DISCOVERY_SERVICE_SECRET: z.string().min(1),

  IYZICO_API_KEY: z.string().min(1),
  IYZICO_SECRET_KEY: z.string().min(1),
  IYZICO_SANDBOX_REFUND_IP: z.ipv4().optional(),
  IYZICO_BASE_URL: z.string().url(),
  IYZICO_SANDBOX_SELLERS: optionalEnv(z.string().max(50000)),

  // iyzico'nun ödeme sonucu POST-back yapacağı, dışarıdan erişilebilir tam
  // origin (örn. https://www.gulumsalim.com). Callback URL'i bunu kullanır.
  SITE_URL: z.string().url(),

  // Virgülle ayrılmış ek web origin'leri. Kimlik bilgili CORS yalnız SITE_URL
  // ve bu allowlist için açılır; boş bırakıldığında canonical site yeterlidir.
  CORS_ALLOWED_ORIGINS: z.string().optional(),

  UPLOADS_DIR: z.string().default("./uploads"),

  // Görsel/video deposu. Varsayılan "local" (UPLOADS_DIR'e yazar, /uploads/..
  // döner). "s3" seçilirse aşağıdaki S3_* değerleri kullanılır (lib/storage.ts).
  // S3'e geçiş SADECE bu env'lerle olur - uygulama kodu değişmeden.
  STORAGE_DRIVER: z.enum(["local", "s3"]).default("local"),
  S3_BUCKET: z.string().optional(),
  S3_REGION: z.string().optional(),
  AWS_ACCESS_KEY_ID: z.string().optional(),
  AWS_SECRET_ACCESS_KEY: z.string().optional(),
  S3_PUBLIC_URL: z.string().url().optional(),

  // Tum transactional e-postalar (sifremi unuttum, siparis onayi, kargo
  // durumu, sepet hatirlatma, kisiye ozel oneriler) Resend API'si uzerinden
  // gonderiliyor - bkz. lib/mailer.ts. SMTP_FROM adi "Ad <email>" formatinda
  // (orn. "Gulum Salim <info@gulumsalim.com>") - gonderen domain Resend
  // panelinde dogrulanmis olmali, aksi halde gonderim reddedilir.
  RESEND_API_KEY: z.string().min(1),
  SMTP_FROM: z.string().min(1),

  // "Google ile giriş yap" (bkz. auth.service.ts loginWithGoogle/registerWithGoogle).
  // Optional - diğer required env'lerin aksine boşsa uygulama açılmayı
  // reddetmez, sadece /auth/google/* uçları 503 döner (bkz. auth.routes.ts) ve
  // google-signin-button.tsx NEXT_PUBLIC_GOOGLE_CLIENT_ID yoksa butonu hiç
  // göstermez - özellik yapılandırılmamışken sessizce devre dışı kalır.
  GOOGLE_CLIENT_ID: z.string().optional(),

  // Resmi XML/CSV/JSON feed worker kapasitesi. DB lease/fencing birden fazla
  // API instance'inda da ayni kaynagin iki kez calismasini engeller.
  MERCHANT_FEED_POLL_INTERVAL_MS: z.coerce.number().int().min(5_000).max(300_000).default(15_000),
  MERCHANT_FEED_BATCH_SIZE: z.coerce.number().int().min(1).max(10).default(4),

  // PTT Kargo SOAP entegrasyonu. Kimlik bilgileri opsiyoneldir: boşsa API
  // ayağa kalkar ancak PTT uçları güvenli biçimde 503 döner. Böylece secret
  // hiçbir zaman repoya yazılmaz ve yalnız sunucu ortamından enjekte edilir.
  PTT_ENV: z.enum(["test", "production"]).default("test"),
  PTT_CUSTOMER_ID: z.preprocess((value) => value === "" ? undefined : value, z.string().regex(/^\d{9,10}$/).optional()),
  PTT_PASSWORD: z.preprocess((value) => value === "" ? undefined : value, z.string().min(1).optional()),
  PTT_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(60_000).default(15_000),
  PTT_TRACKING_POLL_INTERVAL_MS: z.coerce.number().int().min(60_000).max(86_400_000).default(900_000),
  // PTT dışı kargolarda (satıcının elle girdiği firma + takip no) müşteri
  // "Teslim aldım" demezse kalem, kargoya verilişten bu kadar gün sonra
  // otomatik teslim sayılır (bkz. vendors/delivery-confirmation.ts).
  DELIVERY_AUTO_CONFIRM_DAYS: z.coerce.number().int().min(3).max(60).default(10),

  // Dış muhasebe/e-belge entegrasyonu (bkz. docs/ACCOUNTING_INTEGRATION_RUNBOOK.md).
  // Finansal olaylar accounting_outbox'a bu değerlerden BAĞIMSIZ olarak her zaman
  // yazılır; buradaki değerler yalnız outbox'ı sağlayıcıya boşaltan worker'ı
  // yönetir. Hiçbiri tanımlı değilse API ayağa kalkar, worker kapalı kalır.
  // Sağlayıcı secret'ları seçildiğinde ACCOUNTING_* olarak buraya eklenir.
  ACCOUNTING_ENABLED: envFlag(false),
  ACCOUNTING_PROVIDER: z.preprocess(
    (value) => (value === undefined || value === "" ? undefined : String(value).trim().toLowerCase()),
    z.string().regex(/^[a-z0-9_-]{1,40}$/).optional(),
  ),
  ACCOUNTING_DRY_RUN: envFlag(true),
  ACCOUNTING_POLL_INTERVAL_MS: z.coerce.number().int().min(5_000).max(3_600_000).default(15_000),
  ACCOUNTING_BATCH_SIZE: z.coerce.number().int().min(1).max(100).default(25),
  // Mikro Jump (MikroAPI, şirket içi kurulum) muhasebe adapter'ı - bkz.
  // docs/MIKRO_INTEGRATION.md. ACCOUNTING_PROVIDER=mikro iken kullanılır;
  // zorunlu alanlardan biri eksikse worker başlamaz (uyarı loglanır), API
  // yine açılır. Şifre ve API anahtarı ASLA loglanmaz.
  MIKRO_API_URL: optionalEnv(z.string().url()),
  MIKRO_API_KEY: optionalEnv(z.string().min(1)),
  MIKRO_FIRMA_KODU: optionalEnv(z.string().trim().min(1).max(50)),
  MIKRO_KULLANICI_KODU: optionalEnv(z.string().trim().min(1).max(50)),
  MIKRO_SIFRE: optionalEnv(z.string().min(1)),
  MIKRO_FIRMA_NO: z.coerce.number().int().min(0).max(9999).default(0),
  MIKRO_SUBE_NO: z.coerce.number().int().min(0).max(9999).default(0),
  MIKRO_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(20_000),
  // Satıcı carileri (muhasebeci, 2026-12-15): harfli kod = önek + unvanın baş
  // harfi + satıcı no (en az 3 hane), ör. Ferhat Taşkın #17 -> 120.01.F017
  // (müşteri: komisyon faturası) ve 320.01.F017 (tedarikçi: hakediş ödemesi).
  // İlk açılan kod saklanır; unvan değişse de aynı cari kullanılır.
  MIKRO_CARI_MUSTERI_ONEKI: z.string().trim().regex(/^[A-Za-z0-9._-]{1,15}$/).default("120.01."),
  MIKRO_CARI_TEDARIKCI_ONEKI: z.string().trim().regex(/^[A-Za-z0-9._-]{1,15}$/).default("320.01."),
  // Fatura serisi satıcının e-Fatura mükellefiyetine göre seçilir (Mikro
  // EMukellefSorgulamaV2): mükellefse e-Fatura serisi, değilse e-Arşiv serisi.
  MIKRO_SERI_EFATURA: z.string().trim().regex(/^[A-Za-z0-9]{1,10}$/).default("SYA"),
  MIKRO_SERI_EARSIV: z.string().trim().regex(/^[A-Za-z0-9]{1,10}$/).default("SYE"),
  MIKRO_KDV_ORANI: z.coerce.number().int().min(0).max(100).default(20),
  // Mikro vergi pointer'ı (VergiListesiV2 ile doğrulanır; %20 genelde 4).
  MIKRO_KDV_PNTR: z.coerce.number().int().min(0).max(20).default(4),
  // Platform tutarları (komisyon, AI ücreti, ceza) KDV dahil mi?
  MIKRO_TUTARLAR_KDV_DAHIL: envFlag(true),
  // Mikro'daki hizmet kartı kodları (kartlar Mikro'da bu kodlarla açılır; kart
  // yoksa fatura yazılmaz, olay sonra tekrar denenir).
  MIKRO_HIZMET_KOMISYON: z.string().trim().regex(/^[A-Za-z0-9._-]{1,25}$/).default("GS.KOMISYON"),
  MIKRO_HIZMET_YAPAY_ZEKA: z.string().trim().regex(/^[A-Za-z0-9._-]{1,25}$/).default("GS.YAPAYZEKA"),
  MIKRO_HIZMET_CEZA: z.string().trim().regex(/^[A-Za-z0-9._-]{1,25}$/).default("GS.CEZA"),
  // Muhasebeci kararları (bkz. runbook açık sorular). DİKKAT: siparişe bağlı
  // bir olay needs_review'a düşerse aynı siparişin sonraki olayları (ör.
  // komisyon faturası) da bekler; bu yüzden varsayılanlar "gönderme"dir ve
  // olay outbox'ta "skipped" + gerekçeyle kalır (sonradan aktarılabilir).
  // ceza: "fatura" = MIKRO_HIZMET_CEZA ile hizmet faturası; "gonderme" = Mikro'ya yazılmaz.
  MIKRO_CEZA_MODU: z.enum(["fatura", "gonderme"]).default("gonderme"),
  // ürün satışı/iptal/iade: "satici_keser" = ürün faturasını satıcı keser
  // (sözleşme §2.2), Mikro'ya gönderilmez; "inceleme" = karar verilene kadar
  // bekletilir (sipariş olaylarını durdurur!).
  MIKRO_URUN_SATIS_MODU: z.enum(["satici_keser", "inceleme"]).default("satici_keser"),
  // satıcıya yapılan dönemsel ödeme: "gonderme" = muhasebeci banka hareketinden
  // işler; "inceleme" = her ödeme admin listesinde beklesin.
  MIKRO_ODEME_MODU: z.enum(["gonderme", "inceleme"]).default("gonderme"),
  // Fatura şablonu (JSON dosyası yolu). Boşsa yerleşik FaturaKaydetV3 hizmet
  // faturası şablonu kullanılır (bkz. providers/mikro.template.ts).
  MIKRO_FATURA_SABLONU_DOSYASI: optionalEnv(z.string().min(1)),
  // Geç kargo cezasının yürürlük anı (bu andan önce ödenen siparişlere ceza
  // yazılmaz). Boşsa vendors/late-shipment-penalty.ts varsayılanı (2026-12-01).
  LATE_SHIPMENT_PENALTY_EFFECTIVE_FROM: z.preprocess((value) => (value === "" ? undefined : value), z.coerce.date().optional()),

  // Satıcıya kullandıkça öde yapay zekâ video üretimi (fal.ai, bkz.
  // modules/ai-media). FAL_KEY ve FAL_MAGI_PRICE_USD_PER_SECOND birlikte
  // tanımlı değilse özellik kapalıdır. Anahtar ASLA loglanmaz.
  FAL_KEY: z.preprocess((value) => (value === "" ? undefined : value), z.string().min(10).optional()),
  FAL_MAGI_ENDPOINT: z.string().trim().regex(/^[a-z0-9-]+\/[a-z0-9._\/-]+$/).default("fal-ai/magi-2/image-to-video"),
  // fal fiyatı (USD / saniye video). fal yanıtı maliyet döndürmediği için
  // satıcıdan alınan tutar bu değerden hesaplanır; fal faturasıyla düzenli
  // karşılaştırılmalı (admin "Yapay Zekâ" ekranı maliyet/tahsilat gösterir).
  FAL_MAGI_PRICE_USD_PER_SECOND: z.preprocess((value) => (value === "" ? undefined : value), z.coerce.number().positive().max(10).optional()),
  FAL_MAGI_DURATION_SECONDS: z.coerce.number().int().min(1).max(30).default(5),
  // Model girdisine eklenecek ek alanlar (JSON nesnesi), ör. {"resolution":"720p"}.
  FAL_MAGI_EXTRA_INPUT: z.preprocess((value) => (value === "" ? undefined : value), z.string().max(2000).optional()),
  FX_USD_TRY_FALLBACK: z.preprocess((value) => (value === "" ? undefined : value), z.coerce.number().positive().max(10_000).optional()),
  AI_CHARGE_MARKUP: z.coerce.number().min(1).max(10).default(1.5),
  AI_VENDOR_MONTHLY_CAP_TRY: z.coerce.number().min(0).max(1_000_000).default(300),
  AI_VENDOR_MAX_ACTIVE_JOBS: z.coerce.number().int().min(1).max(10).default(2),
  AI_PLATFORM_DAILY_JOB_CAP: z.coerce.number().int().min(0).max(100_000).default(100),
}).superRefine((value, ctx) => {
  const sandbox = value.IYZICO_BASE_URL.replace(/\/$/,"")==="https://sandbox-api.iyzipay.com";
  if((value.IYZICO_SANDBOX_SELLERS || value.IYZICO_SANDBOX_REFUND_IP) && (!sandbox || value.NODE_ENV==="production")){
    ctx.addIssue({code:"custom",path:["IYZICO_SANDBOX_SELLERS"],message:"Test satıcıları yalnız izole iyzico sandbox ortamında kullanılabilir."});
  }
  if(value.NODE_ENV==="production" && !/^https:\/\/api\.iyzipay\.com\/?$/.test(value.IYZICO_BASE_URL)){
    ctx.addIssue({code:"custom",path:["IYZICO_BASE_URL"],message:"Canlı iyzico adresi geçersiz."});
  }
  if(Boolean(value.PTT_PASSWORD)!==Boolean(value.PTT_CUSTOMER_ID)){
    ctx.addIssue({code:"custom",path:["PTT_CUSTOMER_ID"],message:"PTT müşteri bilgileri birlikte tanımlanmalıdır."});
  }
  if (value.NODE_ENV === "production" && !value.MFA_ENC_KEY) {
    ctx.addIssue({
      code: "custom",
      path: ["MFA_ENC_KEY"],
      message: "MFA_ENC_KEY production ortamında zorunludur",
    });
  }
});

// Parsed once at boot. Fails fast with a readable error if the environment
// is misconfigured, instead of surfacing as a confusing runtime error later.
export const env = envSchema.parse(process.env);
export type Env = typeof env;
