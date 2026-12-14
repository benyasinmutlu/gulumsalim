# Mikro Jump entegrasyonu (muhasebe)

Platformun kendi gelirleri Mikro Jump'a otomatik olarak satıcıya kesilen hizmet faturası şeklinde yazılır. Bunlar satıcıdan alınan komisyon, yapay zekâ kullanım bedeli ve istenirse cezalardır.

Bu belge [ACCOUNTING_INTEGRATION_RUNBOOK.md](ACCOUNTING_INTEGRATION_RUNBOOK.md) üzerine kuruludur. Olaylar yine `accounting_outbox` tablosuna yazılır; Mikro yalnız bu kuyruğu boşaltan adapter'dır.

## Kurulum gerçekleri (2026-12-14)

| Konu | Durum |
|---|---|
| Mikro sunucusu | Ayrı Windows Server 2025; kurulumu ve bakımı Micron'da. Ayarlarına (güvenlik duvarı, portlar, servisler) **biz dokunmayız**. |
| Program | MikroJump v17xx 17.08c (17.8.3.46360), firma `SKYWO`, şube ANA MERKEZ |
| Veritabanı | SQL Server 2025 Express, `MikroDesktop_SKYWO` |
| MikroAPI | `MikroDesktopAPIContainer` servisi, port **8094**, yalnız HTTP. HealthCheck yanıtı `{"result":["200"]}` |
| Eksik | API anahtarı (Mikro'nun API başvurusuyla verilir), API'ye özel Mikro kullanıcısı, test firması, Mikro'ya şifreli erişim yolu |

MikroAPI şifresiz HTTP konuşur. Her istekte Mikro şifresinin günlük hash'i ve fatura bilgisi gider. Canlıda adres, açık internet değil bir tünel olmalıdır: Micron'un sunucudaki VPN'i ya da onların kuracağı bir tünel. `MIKRO_API_URL` o tünelin içindeki adres olur.

## Mimari

```
accounting_outbox ──► accounting-drainer ──► MikroAccountingProvider ──► MikroAPI (8094)
                                              │
                                              ├─ mikro.mapper.ts    olay -> belge planı (saf)
                                              ├─ mikro.template.ts  belge alan dökümü (JSON şablon)
                                              └─ mikro.client.ts    HTTP, kimlik, hata sınıfları
```

| Olay | Mikro'da | Referans |
|---|---|---|
| `order_item.delivered` | Komisyon hizmet faturası (satıcı carisine) | `GS-K-<orderItemId>` |
| `vendor_adjustment.recorded` (`ai_usage`) | Yapay zekâ kullanım hizmet faturası | `GS-A-<adjustmentId>` |
| `vendor_adjustment.recorded` (ceza) | `MIKRO_CEZA_MODU=fatura` ise hizmet faturası, değilse gönderilmez | `GS-C-<adjustmentId>` |
| `ai_usage.charged` | Gönderilmez: aynı ücret yukarıdaki kesinti kaydıyla faturalanır | |
| `order.paid`, iptal, `refund.completed` | Varsayılan gönderilmez: ürün faturasını satıcı keser (sözleşme §2.2) | |
| `payout.paid` | Varsayılan gönderilmez: muhasebeci banka hareketinden işler | |
| Kesinti iptali, elle kesinti, geç ödeme | İnsan incelemesi (`needs_review`) | |

Satıcı cari kodu `MIKRO_CARI_KOD_ONEKI` ile satıcı id'sinin birleşimidir, ör. `GS.S.17`. Cari yoksa ilk faturada `CariKaydetV2` ile açılır. Bunun için satıcıda şu bilgiler gerekir:

- Vergi/TC kimlik no
- VKN'li satıcıda vergi dairesi
- Unvan
- Adres, il ve ilçe

Eksikse fatura incelemeye düşer ve Mikro'ya hiç istek gitmez. Satıcı bu alanları **Satıcı Paneli → Ayarlar**'dan, admin **Satıcılar → Kimlik düzelt**'ten doldurur. Doldurulup satıcı onaylandıktan sonra alanı satıcı değiştiremez.

## Güvenceler

- **Çift fatura yok.** Mikro'da idempotency anahtarı yoktur. Bu yüzden her belgenin `cha_aciklama` alanına kendi referansımız yazılır. Her gönderimden önce `SqlVeriOkuV2` ile bu referans aranır; bulunursa yazmadan "tamam" sayılır. Zaman aşımı sonrası tekrar deneme bu yüzden güvenlidir.
- **Mikro "kaydettim" deyip belgeyi göstermezse** olay tekrar gönderilmez, `needs_review` olur.
- **Okuma yanıtı tanınmazsa** bu asla "kayıt yok" sayılmaz; hata olarak tekrar denenir.
- **SQL'e giren her değer** `[A-Za-z0-9._-]` ile sınırlıdır. Okuma yalnız tek bir `SELECT`'tir.
- **API anahtarı, şifre ve MD5 hash** hiçbir hata mesajına ya da log'a girmez.
- **Siparişe bağlı olaylar engellenmez.** Siparişe bağlı bir olay `needs_review` olursa aynı siparişin sonraki olayları da bekler. Bu yüzden belirsiz durumların varsayılanı "gönderme"dir; olay `skipped` ve gerekçesiyle durur, sonradan aktarılabilir.
- **Tutarlar** tam sayı kuruşla hesaplanır. KDV dahil tutardan net ve KDV ayrılırken toplam kuruşu kuruşuna korunur.

## Ayarlar (API secret ortamı, `/etc/gulumsalim/...`)

```dotenv
ACCOUNTING_ENABLED=true
ACCOUNTING_PROVIDER=mikro
ACCOUNTING_DRY_RUN=true            # önce true: Mikro'dan okur, hiçbir şey yazmaz

MIKRO_API_URL=http://<tünel-içi-adres>:8094
MIKRO_API_KEY=                     # Mikro'nun verdiği API anahtarı
MIKRO_FIRMA_KODU=SKYWO
MIKRO_KULLANICI_KODU=              # API'ye özel Mikro kullanıcısı
MIKRO_SIFRE=
MIKRO_FIRMA_NO=0
MIKRO_SUBE_NO=0

MIKRO_CARI_KOD_ONEKI=GS.S.         # muhasebeci hesap planına göre (ör. 120.GS.)
MIKRO_FATURA_SERI=GS
MIKRO_KDV_ORANI=20
MIKRO_KDV_PNTR=4                   # mikro:probe "Vergi listesi" ile doğrula
MIKRO_TUTARLAR_KDV_DAHIL=true      # komisyon/AI/ceza tutarlarımız KDV dahil mi
MIKRO_HIZMET_KOMISYON=             # Mikro hizmet kartı kodları
MIKRO_HIZMET_YAPAY_ZEKA=
MIKRO_HIZMET_CEZA=
MIKRO_CEZA_MODU=gonderme           # fatura | gonderme
MIKRO_URUN_SATIS_MODU=satici_keser # satici_keser | inceleme (inceleme sipariş olaylarını durdurur)
MIKRO_ODEME_MODU=gonderme          # gonderme | inceleme
MIKRO_FATURA_SABLONU_DOSYASI=      # boşsa yerleşik FaturaKaydetV3 şablonu
```

Zorunlu alanlar şunlardır: `MIKRO_API_URL`, `MIKRO_API_KEY`, `MIKRO_FIRMA_KODU`, `MIKRO_KULLANICI_KODU`, `MIKRO_SIFRE` ve `MIKRO_HIZMET_KOMISYON`. Biri eksikse worker başlamaz; log'a eksik değişkenin **adı** yazılır. Site çalışmaya devam eder, olaylar kuyrukta birikir.

## Fatura şablonu

MikroAPI dokümanı belge alanlarının **anlamını vermiyor**. `cha_evrak_tip`, `cha_cinsi`, `cha_kasa_hizmet` gibi alanlar için yalnız örnek değerler var. Bu yüzden faturanın Mikro alan dökümü değiştirilebilir bir JSON şablonundadır; tutar, tarih, cari ve referans koddan gelir.

Yerleşik şablon `FaturaKaydetV3` örneğinden alınmıştır (başlıkta tek hizmet satırı). Sabit kodları doğrulanmamıştır, canlıdan önce örnek faturayla teyit edilmelidir.

Şablonu değiştirmek için şu biçimde bir JSON dosyası yazıp yolunu `MIKRO_FATURA_SABLONU_DOSYASI`'na verin:

```json
{
  "endpoint": "/api/APIMethods/FaturaKaydetV3",
  "calismaYiliTipi": "number",
  "body": { "Mikro": { "evraklar": [ { "cha_aciklama": "{{ref}}", "cha_kod": "{{cariKod}}", "...": "..." } ] } }
}
```

Kullanılabilir değişkenler şunlardır:

| Değişken | Değer |
|---|---|
| `{{ref}}` | Belge referansı |
| `{{aciklama}}` | Açıklama metni |
| `{{tarih}}` | Tarih, gg.aa.yyyy |
| `{{tarihIso}}` | Tarih, yyyy-aa-gg |
| `{{seri}}` | Fatura serisi |
| `{{cariKod}}` | Satıcının cari kodu |
| `{{hizmetKod}}` | Hizmet kartı kodu |
| `{{araToplam}}` | KDV hariç tutar |
| `{{kdvTutari}}` | KDV tutarı |
| `{{toplam}}` | KDV dahil tutar |
| `{{kdvOrani}}` | KDV oranı |
| `{{kdvPntr}}` | Mikro vergi pointer'ı |

Kurallar:

- Tek başına duran `"{{araToplam}}"` sayı olarak yerleşir.
- `cha_aciklama` içinde `{{ref}}` zorunludur; çift fatura koruması buna dayanır.
- Bilinmeyen değişken ya da kimlik alanı içeren şablon reddedilir ve worker başlamaz.

## Canlıya geçiş

1. **Erişim.** Micron'dan şunlar alınır:
   - API anahtarı
   - API kullanıcısı ve şifresi
   - Test firması
   - Mikro'ya şifreli erişim yolu (VPN kullanıcısı ya da tünel)

   Bunlar API sunucusunun secret ortamına yazılır; repoya ve sohbete yazılmaz.
2. **Bağlantı kontrolü.** API sunucusunda `pnpm --filter @gulumsalim/api mikro:probe` çalıştırılır. Çıktıda şunlara bakılır:
   - HealthCheck UP mı
   - `SqlVeriOkuV2` ham yanıtının satırlara ayrışıp ayrışmadığı (`satirAyrisiyor: true` olmalı)
   - Vergi listesi (`MIKRO_KDV_PNTR` doğrulanır)
   - Hizmet kartları

   Ayrışmıyorsa `extractMikroRows` bu yanıt biçimine göre güncellenir ve testi eklenir.
3. **Örnek fatura.** Muhasebeci test firmasında, Mikro ekranından bir satıcıya elle bir komisyon hizmet faturası keser. `mikro:probe -- --fatura SERI-SIRA` bu faturanın gerçek kodlarını okur. Şablondaki sabitler (`cha_evrak_tip`, `cha_tip`, `cha_cinsi`, `cha_kasa_hizmet` ve diğerleri) bu değerlere göre düzeltilir. Ardından `mikro:probe -- --ornek-fatura` ile göndereceğimiz gövde muhasebeciye gösterilir.
4. **Gölge çalıştırma.** `ACCOUNTING_DRY_RUN=true` ile worker açılır. Kuyruktaki her olay için log'da `DRY_RUN: GS-K-.. tutar TL hazır, cari var/açılacak` görünür. Mikro'ya yazılmaz.
5. **Test firmasına yazma.** `MIKRO_FIRMA_KODU` test firması ve `ACCOUNTING_DRY_RUN=false` ile birkaç olay işlenir. Muhasebeci Mikro'da faturaları, carileri ve KDV'yi kontrol eder. Admin `GET /admin/accounting/outbox` ile durumları izler.
6. **Canlı.** `MIKRO_FIRMA_KODU=SKYWO`. Geçmiş olaylar için önce muhasebeciye eski komisyonların faturalanıp faturalanmadığı sorulur (runbook "Geriye dönük doldurma").

## Açık kararlar (muhasebeci)

- Ürün faturasını satıcı mı keser, platform mu? Kod varsayılanı satıcıdır. Bireysel (2. el) satıcıda durum nedir?
- Komisyon faturası hangi sıklıkta kesilir? Kod her teslim edilen kalem için tek fatura keser; dönemsel toplu fatura istenirse eşleme değişir.
- Komisyon, AI bedeli ve ceza KDV dahil mi, oran nedir? Ceza KDV'ye tabi mi?
- Cari kod öneki (hesap planı) ve fatura serisi nedir?
- Satıcı ödemesi (tediye) Mikro'ya otomatik mi gitsin?
- e-Fatura/e-Arşiv gönderimi Mikro'dan elle mi yapılacak, yoksa API'den otomatik mi? Kod bugün yalnız faturayı kaydeder, GİB'e göndermez.
