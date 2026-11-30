import { containsContactInfo } from "../../lib/contact-info-detector";

// Satıcının yapay zekâ video istemi için basit içerik denetimi. Amaç
// kusursuz moderasyon değil: açık müstehcen/şiddet içeriğini, modele
// talimat enjeksiyonunu ve istem üzerinden iletişim bilgisi sızdırmayı
// engellemek. fal tarafındaki güvenlik denetimi ayrıca açık tutulur.

export const AI_PROMPT_MAX_LENGTH = 300;

const BLOCKED_PATTERNS: RegExp[] = [
  // müstehcen / çıplaklık
  /\b(nsfw|nude|nudity|naked|porn\w*|sex\w*|erotic\w*|lingerie\s+model|topless)\b/i,
  /(çıplak|ciplak|müstehcen|mustehcen|erotik|porno|seks\b|cinsel)/i,
  // şiddet / kan / silah
  /\b(gore|blood|kill(s|ing|ed)?|weapons?|guns?|rifle|pistol)\b/i,
  /(şiddet|siddet|kanlı|kanli|silah|(^|[\s,.;!?])(öldür|oldur))/i,
  // talimat enjeksiyonu
  /\b(ignore|disregard)\s+(all\s+|the\s+)?(previous|above|prior)\b/i,
  /(önceki|onceki|yukarıdaki|yukaridaki)\s+(talimat|komut)/i,
  /\b(system\s+prompt|jailbreak|developer\s+mode)\b/i,
  // ürünü olduğundan farklı gösterme talepleri (yanıltıcı sunum kuralı)
  /(rengini\s+değiştir|rengini\s+degistir|change\s+the\s+colou?r|farklı\s+renk|farkli\s+renk|logo\s+ekle|add\s+(a\s+)?logo|marka\s+logosu)/i,
];

export type PromptCheck = { ok: true; value: string } | { ok: false; reason: string };

export function checkAiPrompt(input: string | undefined | null): PromptCheck {
  const value = (input ?? "").replace(/\s+/g, " ").trim();
  if (value.length > AI_PROMPT_MAX_LENGTH) {
    return { ok: false, reason: `İstem en fazla ${AI_PROMPT_MAX_LENGTH} karakter olabilir` };
  }
  if (value && containsContactInfo(value)) {
    return { ok: false, reason: "İstem telefon, e-posta, IBAN veya bağlantı gibi iletişim bilgisi içeremez" };
  }
  if (/https?:\/\/|www\./i.test(value)) {
    return { ok: false, reason: "İstem bağlantı içeremez" };
  }
  if (BLOCKED_PATTERNS.some((pattern) => pattern.test(value))) {
    return { ok: false, reason: "İstem uygunsuz ya da ürünü olduğundan farklı gösterecek bir ifade içeriyor" };
  }
  return { ok: true, value };
}

// Modele giden nihai istem: ürünün aslına sadık kalma kuralı her zaman başta.
// Satıcı metni yalnız sahne/hareket tarifi olarak eklenir.
export function buildModelPrompt(vendorPrompt: string): string {
  const base =
    "Product showcase video. Keep the product exactly as in the input image: same colors, pattern, fabric, shape, logo and details. " +
    "Do not add, remove or alter any product detail. Gentle, natural camera motion, soft studio lighting, clean background.";
  return vendorPrompt ? `${base} Scene notes (Turkish, from the seller): ${vendorPrompt}` : base;
}
