// Türkiye resmi tatilleri (geç kargo cezasının iş günü hesabı için).
// Sabit tatiller her yıl aynıdır; dini bayramlar (Ramazan/Kurban) Diyanet
// takvimine göre her yıl kayar ve arife yarım günleri de TAM gün tatil
// sayılır (satıcı lehine). HER YIL SONUNDA bir sonraki yılın bayram
// tarihlerini Diyanet İşleri takviminden doğrulayıp RELIGIOUS_HOLIDAYS'e
// ekleyin; listede olmayan bir yıl için yalnız sabit tatiller uygulanır.
// Tarihler Europe/Istanbul takvim günü olarak "YYYY-MM-DD".

const FIXED_HOLIDAYS_MM_DD = [
  "01-01", // Yılbaşı
  "04-23", // Ulusal Egemenlik ve Çocuk Bayramı
  "05-01", // Emek ve Dayanışma Günü
  "05-19", // Atatürk'ü Anma, Gençlik ve Spor Bayramı
  "07-15", // Demokrasi ve Millî Birlik Günü
  "08-30", // Zafer Bayramı
  "10-28", // Cumhuriyet Bayramı arifesi (yarım gün - tam sayılır)
  "10-29", // Cumhuriyet Bayramı
];

const RELIGIOUS_HOLIDAYS: Record<number, string[]> = {
  2026: [
    // Ramazan Bayramı: arife 19 Mart, bayram 20-22 Mart
    "2026-03-19", "2026-03-20", "2026-03-21", "2026-03-22",
    // Kurban Bayramı: arife 26 Mayıs, bayram 27-30 Mayıs
    "2026-05-26", "2026-05-27", "2026-05-28", "2026-05-29", "2026-05-30",
  ],
  2027: [
    // Ramazan Bayramı: arife 8 Mart, bayram 9-11 Mart
    "2027-03-08", "2027-03-09", "2027-03-10", "2027-03-11",
    // Kurban Bayramı: arife 15 Mayıs, bayram 16-19 Mayıs
    "2027-05-15", "2027-05-16", "2027-05-17", "2027-05-18", "2027-05-19",
  ],
};

export function isTurkishPublicHoliday(isoDate: string): boolean {
  const year = Number(isoDate.slice(0, 4));
  if (FIXED_HOLIDAYS_MM_DD.includes(isoDate.slice(5))) return true;
  return RELIGIOUS_HOLIDAYS[year]?.includes(isoDate) ?? false;
}

export function knownHolidayYears(): number[] {
  return Object.keys(RELIGIOUS_HOLIDAYS).map(Number);
}
