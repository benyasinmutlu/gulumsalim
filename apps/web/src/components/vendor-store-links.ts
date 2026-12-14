// Satıcı sosyal medya bağlantılarının ortak doğrulaması: mağaza vitrini
// (components/vendor-storefront.tsx) gösterirken, Mağaza Profili formu
// (app/satici/panel/magaza/store-profile-form.tsx) kaydetmeden önce kullanır.

export type SocialPlatform = "instagram" | "facebook" | "twitter" | "youtube" | "tiktok";

export const SOCIAL_HOSTS: Record<SocialPlatform, string[]> = {
  instagram: ["instagram.com"],
  facebook: ["facebook.com", "fb.com"],
  twitter: ["twitter.com", "x.com"],
  youtube: ["youtube.com", "youtu.be"],
  tiktok: ["tiktok.com"],
};

// bkz. mağaza UI denetimi VU-18: API sosyal alanları serbest metin olarak
// kabul ediyor; yalnız https/http ve platformun kendi alan adı (veya alt alan
// adı) geçerli sayılır, böylece "Instagram" ikonu bir oltalama sitesine gitmez.
export function platformHref(value: string | null | undefined, platform: SocialPlatform): string | null {
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.hostname.toLowerCase();
  return SOCIAL_HOSTS[platform].some((h) => host === h || host.endsWith(`.${h}`)) ? url.toString() : null;
}
