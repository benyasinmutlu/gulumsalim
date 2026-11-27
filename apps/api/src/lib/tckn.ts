// bkz. mağaza denetimi VB-6: bireysel satıcının TC Kimlik No'su mesafeli
// satış sözleşmesinin satıcı bloğuna girer; 11 hane tek başına rastgele bir
// sayıyı da kabul ediyordu. Resmî algoritma: ilk hane 0 olamaz,
// 10. hane = ((tek sıradakiler toplamı * 7) - çift sıradakiler toplamı) mod 10,
// 11. hane = ilk 10 hanenin toplamı mod 10.
export function isValidTckn(value: string): boolean {
  if (!/^[1-9]\d{10}$/.test(value)) return false;
  const d = Array.from(value, Number);
  const odd = d[0]! + d[2]! + d[4]! + d[6]! + d[8]!;
  const even = d[1]! + d[3]! + d[5]! + d[7]!;
  const tenth = (((odd * 7 - even) % 10) + 10) % 10;
  if (tenth !== d[9]) return false;
  const eleventh = d.slice(0, 10).reduce((sum, digit) => sum + digit, 0) % 10;
  return eleventh === d[10];
}

// Satıcı türüne göre vergi/kimlik no içerik kuralı (biçim kontrolü şemada):
// bireysel satıcı yalnız TCKN girebilir; 11 hane her zaman TCKN'dir ve
// sağlamayı tutmalıdır; 10 haneli VKN ve 16 haneli MERSİS kurumsalda serbest.
export function isAcceptableVendorTaxId(vendorType: string, taxId: string): boolean {
  if (vendorType === "individual" && taxId.length !== 11) return false;
  return taxId.length !== 11 || isValidTckn(taxId);
}
