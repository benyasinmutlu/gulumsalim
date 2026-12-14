// Müşteri-satıcı serbest metin alanlarında (mesaj, soru/cevap, yorum, şikayet)
// IBAN/telefon/e-posta/sosyal medya gibi iletişim bilgisi paylaşımını
// engellemek için kullanılır - platform dışına çıkıp komisyonsuz anlaşma
// yapılmasının önüne geçer (bkz. kullanıcı isteği: "IBAN telefon numarası
// iletişim gibi şeyleri yazdıklarında engellenmeli"; Satıcı Sözleşmesi md. 5
// "Platformu baypas etme yasağı"). Checksum'a bakmadan desen eşleşmesi
// yeterli - amaç geçerli bir IBAN doğrulamak değil, paylaşım girişimini yakalamak.

const IBAN_PATTERN = /\bT\s?R\s?\d{2}(?:[ .-]?\d{4}){5}[ .-]?\d{2}\b/i;

// Türkiye cep/sabit hat: 0/+90 ile başlayan ya da başlamayan, boşluk/tire ile
// ayrılmış 10 haneli numaralar (05xx xxx xx xx, 0212 xxx xx xx, +90...).
// Harf/rakama yapışık başlangıç sayılmaz: sipariş no "GS1795797530660123"
// içindeki rakamlar telefon değildir.
const PHONE_PATTERN = /(?<![\p{L}\p{N}])(?:\+?90[ -]?)?0?\s?5\d{2}[ -]?\d{3}[ -]?\d{2}[ -]?\d{2}(?![\p{L}\p{N}])|(?<![\p{L}\p{N}])(?:\+?90[ -]?)?0?\s?\(?\d{3}\)?[ -]?\d{3}[ -]?\d{2}[ -]?\d{2}(?![\p{L}\p{N}])/u;

const EMAIL_PATTERN = /[a-z0-9._%+-]+\s?[@＠]\s?[a-z0-9.-]+\.[a-z]{2,}/i;

// "ali (at) gmail nokta com", "ali[at]hotmail.com", "gmail nokta com".
const OBFUSCATED_EMAIL_PATTERN =
  /[a-z0-9._-]+\s*(?:\(at\)|\[at\]|\{at\})\s*[a-z0-9-]+|\b(?:gmail|hotmail|outlook|yandex|icloud|yahoo|windowslive|mynet)\s*(?:\.|\(dot\)|\[dot\]|nokta|dot)\s*com/i;

const SOCIAL_CONTACT_PATTERN = new RegExp(
  [
    String.raw`wa\s?\.\s?me`,
    String.raw`api\.whatsapp\.com`,
    String.raw`t\s?\.\s?me\/`,
    String.raw`instagram\.com\/`,
    String.raw`linktr\.ee`,
    String.raw`bit\.ly`,
    // Mesajlaşma uygulamaları ve Türkçe yazımları ("vatsap", "whatsapptan").
    String.raw`\b(?:whats?app?|watsapp?|vatsapp?|whatsap|telegram|telgram)`,
    // Sosyal ağ adı tek başına (ör. "tiktokta gördüm") serbest; hesaba
    // yönlendirme ("insta: magaza", "instagramdan yazın", "hesabımız") değil.
    String.raw`\b(?:instagram|insta|ig|tiktok|facebook|fb|snapchat|snap)\s?['’]?\s?(?:dan|den|tan|ten|da|de|ta|te)?\s*(?::|hesab|adres|sayfa|profil|yaz|ulaş|ulas|takip|bak|dm|mesaj)`,
    String.raw`\b(?:wp|dm)\s?['’]?\s?(?:den|dan|ten|tan|e|a|ye|ya)\b`,
    String.raw`\bdm\s?(?:at|gönder|yaz|kutu)`,
    String.raw`[@＠][a-z0-9_.]{3,}`,
  ].join("|"),
  "i",
);

// Alan adı: boşluksuz "magazam.com"/"site.com.tr"; boşluklu gizleme yalnız
// ".com" için ("magazam . com", "magazam nokta com") - Türkçede "net" bir
// kelime ve cümle sonu noktası yüzünden boşluklu genel eşleşme yanlış alarm verir.
const URL_PATTERN = /https?:\/\/|www\s?\.|\b[a-z0-9-]{2,}\.(?:com|net|org|tr|me|ly|ee|io|shop|store|app|link|site|online)\b|\b[a-z0-9-]{3,}\s+(?:\.|nokta|dot)\s+com\b/i;

// Platformun kendi adresi ("gulumsalim.com'dan aldım") iletişim bilgisi değildir.
const OWN_DOMAIN_PATTERN = /(?:https?:\/\/)?(?:www\.)?gulumsalim\.com(?:\/[^\s]*)?/gi;

// Ayraçlı rakam dizileri ("0532.123.45.67", "0 5 3 2 ...", "05_32/123").
// Rakamlar birleştirilir; TR cep/sabit hat biçimi, 10+ haneli tek blok,
// kart/hesap numarası (16+ hane, 4'lü bloklar) veya tek tek ayrılmış
// (gizlenmeye çalışılmış) 10+ hane yakalanır. Beden ("36 38 40 42 44"),
// tarih ("30.11.2026") ve fiyat listeleri ("150, 200, 300 TL") geçer.
const DIGIT_RUN_PATTERN = /(?<![\p{L}\p{N}])\+?\d(?:[\s.\-/_()*]*\d)+(?![\p{L}\p{N}])/gu;

function isSuspiciousDigitRun(run: string): boolean {
  const groups = run.split(/[^\d]+/).filter(Boolean);
  const digits = groups.join("");
  if (digits.length < 10) return false;
  const longest = Math.max(...groups.map((group) => group.length));
  // Yalnız 2 haneli gruplardan oluşan, 0 ile başlamayan dizi bir liste
  // ("36 38 40 42 44" beden) olarak kabul edilir.
  if (longest === 2 && groups.every((group) => group.length === 2) && !digits.startsWith("0")) return false;
  if (/^(?:90)?0?5\d{9}$/.test(digits) || /^(?:90|0)[2-4]\d{9}$/.test(digits)) return true;
  if (longest >= 10) return true;
  if (digits.length >= 16 && longest >= 4) return true;
  // 10+ haneyi tek tek ayırmak (ör. "5 3 2 1 2 3 ...") gizleme girişimidir.
  return digits.length / groups.length < 1.5;
}

function containsSuspiciousDigitRun(text: string): boolean {
  for (const match of text.matchAll(DIGIT_RUN_PATTERN)) {
    if (isSuspiciousDigitRun(match[0])) return true;
  }
  return false;
}

// Yazıyla numara ("sıfır beş yüz otuz iki yüz yirmi üç kırk beş ...").
const NUMBER_WORDS = new Set([
  "sıfır", "sifir", "bir", "iki", "üç", "uc", "dört", "dort", "beş", "bes", "altı", "alti", "yedi", "sekiz", "dokuz",
  "on", "yirmi", "otuz", "kırk", "kirk", "elli", "altmış", "altmis", "yetmiş", "yetmis", "seksen", "doksan", "yüz", "yuz",
]);

function containsSpelledOutNumber(text: string): boolean {
  const tokens = text.toLocaleLowerCase("tr-TR").split(/[\s.,;:\-/_()]+/).filter(Boolean);
  let run = 0;
  let words = 0;
  for (const token of tokens) {
    const isWord = NUMBER_WORDS.has(token);
    const isDigits = /^\d+$/.test(token);
    if (isWord || isDigits) {
      run += 1;
      if (isWord) words += 1;
      if (run >= 6 && words >= 4) return true;
    } else {
      run = 0;
      words = 0;
    }
  }
  return false;
}

export function containsContactInfo(input: string): boolean {
  const text = input.replace(OWN_DOMAIN_PATTERN, " ");
  return (
    IBAN_PATTERN.test(text) ||
    EMAIL_PATTERN.test(text) ||
    OBFUSCATED_EMAIL_PATTERN.test(text) ||
    URL_PATTERN.test(text) ||
    SOCIAL_CONTACT_PATTERN.test(text) ||
    PHONE_PATTERN.test(text) ||
    containsSuspiciousDigitRun(text) ||
    containsSpelledOutNumber(text)
  );
}

export const CONTACT_INFO_MESSAGE = "Mesajınız telefon numarası, IBAN, e-posta veya başka bir iletişim bilgisi içeremez.";
