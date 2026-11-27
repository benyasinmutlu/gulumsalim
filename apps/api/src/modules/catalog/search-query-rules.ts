// bkz. listeleme denetimi PL-17: "Popüler aramalar" (search_queries tablosu,
// /search-trending) herkese gösteriliyor ama her /products?search= isteği -
// sayfalama, SSR yenilemesi, hiç sonuç döndürmeyen ya da reklam amaçlı
// ("rakipsite.com daha ucuz") istekler dahil - kayda giriyordu. Kural:
//   - en az 2 karakter (boşluklar sadeleştirilip küçük harfe çevrilir),
//   - sayfalama (cursor) istekleri sayılmaz,
//   - yalnız en az 1 sonuç döndüren aramalar sayılır,
//   - URL / alan adı / e-posta benzeri metinler hiç sayılmaz ve listelenmez.
export const MIN_RECORDED_SEARCH_LENGTH = 2;
export const MAX_RECORDED_SEARCH_LENGTH = 80;

const DENY_PATTERN = /(https?:\/\/|www\.|@|[\p{L}\p{N}-]+\.(?:com|net|org|tr|io|co|info|biz|xyz|shop|store|app|site|online|me|ly)\b)/iu;

export function normalizeSearchQuery(query: string): string {
  return query.trim().replace(/\s+/g, " ").toLocaleLowerCase("tr-TR");
}

export function isAllowedSearchQuery(query: string): boolean {
  const normalized = normalizeSearchQuery(query);
  if (normalized.length < MIN_RECORDED_SEARCH_LENGTH || normalized.length > MAX_RECORDED_SEARCH_LENGTH) return false;
  // En az bir harf (yalnız rakam/simge dizileri "popüler arama" değildir).
  if (!/\p{L}/u.test(normalized)) return false;
  return !DENY_PATTERN.test(normalized);
}

export function shouldRecordSearchQuery(input: { query: string | undefined; cursor: string | undefined; resultCount: number }): boolean {
  if (!input.query) return false;
  if (input.cursor) return false;
  if (input.resultCount < 1) return false;
  return isAllowedSearchQuery(input.query);
}
