// bkz. güvenlik denetimi M1: e-posta (ve benzeri) HTML şablonlarına
// gömülen kullanıcı kaynaklı her değer (ad soyad, ürün/mağaza adı, kargo
// firması/takip no vb.) bu fonksiyondan geçirilir. Hem metin hem tırnaklı
// öznitelik (href="...", src="...") bağlamında güvenlidir. Aksi halde ör.
// kayıt formundaki fullName'e yazılan bir <a href> markanın doğrulanmış
// alan adından giden e-postada tıklanabilir bir oltalama bağlantısına
// dönüşürdü.
const HTML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

export function escapeHtml(value: string | number | null | undefined): string {
  return String(value ?? "").replace(/[&<>"']/g, (char) => HTML_ESCAPES[char]!);
}
