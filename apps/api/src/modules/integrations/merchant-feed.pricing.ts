// bkz. listeleme denetimi PL-14: feed fiyatları canlı (aktif) ürünlere
// doğrudan yazılıyordu; biçim hatası (ör. "1.500" -> 1,50 TL) ya da kaynakta
// yanlış girilmiş bir fiyat ürünü fark edilene kadar o fiyattan sattırıyordu.
// AKTİF bir üründe/varyantta %50'den büyük fiyat sıçraması uygulanmaz; eski
// fiyat korunur, çalışma kaydına uyarı yazılır ve satıcı bilgilendirilir.
// Fiyat gerçekten değiştiyse satıcı panelden yeni fiyatı girer; sonraki
// feed turu fark %50'nin altında kaldığı için normal akar.
export const MAX_FEED_PRICE_CHANGE_RATIO = 0.5;

export function isSuspiciousFeedPriceChange(currentPrice: number, nextPrice: number): boolean {
  if (!Number.isFinite(currentPrice) || currentPrice <= 0 || !Number.isFinite(nextPrice)) return false;
  return Math.abs(nextPrice - currentPrice) / currentPrice > MAX_FEED_PRICE_CHANGE_RATIO;
}

export function feedPriceChangePercent(currentPrice: number, nextPrice: number): number {
  if (!(currentPrice > 0)) return 0;
  return Math.round(((nextPrice - currentPrice) / currentPrice) * 100);
}
