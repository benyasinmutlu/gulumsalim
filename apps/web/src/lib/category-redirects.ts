const LEGACY_CATEGORY_REDIRECTS: Readonly<Record<string, string>> = {
  "ayakkabi-canta": "cantalar",
  elbiseler: "elbise",
  bluzlar: "ust-giyim",
  pantolonlar: "alt-giyim",
  etekler: "alt-giyim",
  ceketler: "dis-giyim",
  aksesuarlar: "aksesuar",
};

export function resolveLegacyCategorySlug(slug: string): string | null {
  return LEGACY_CATEGORY_REDIRECTS[slug] ?? null;
}

// Tamamen kaldırılan kategoriler (karşılığı yok): eski bağlantılar anasayfaya
// kalıcı yönlenir. bkz. kullanıcı isteği 2026-11-30 "Ev & Yaşam kaldırılıyor".
export const RETIRED_CATEGORY_SLUGS: readonly string[] = ["ev-yasam"];

// [slug] ve /kategori/[slug] sayfalarının kalıcı yönlendirme hedefi (yol).
export function legacyCategoryRedirectPath(slug: string): string | null {
  if (RETIRED_CATEGORY_SLUGS.includes(slug)) return "/";
  const target = resolveLegacyCategorySlug(slug);
  return target ? `/${target}` : null;
}
