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

Fatura serisi satıcıya göre seçilir. Her satıcının e-Fatura mükellefiyeti Mikro'nun `EMukellefSorgulamaV2` ucuna sorulur; cevap 6 saat önbellekte tutulur.

| Satıcı | Seri |
|---|---|
| e-Fatura mükellefi | `SYA` (e-Fatura) |
| Mükellef değil | `SYE` (e-Arşiv) |

Cevap anlaşılmazsa seri tahmin edilmez; olay tekrar denenir.

Belge Mikro'ya **kaydedilir, GİB'e gönderilmez**. Samet Bey Mikro'da kontrol edip onaylar ve gönderir.

| Olay | Mikro'da | Referans |
|---|---|---|
| `order_item.delivered` | Komisyon hizmet faturası (satıcı carisine) | `GS-K-<orderItemId>` |
| `vendor_adjustment.recorded` (`ai_usage`) | Yapay zekâ kullanım hizmet faturası | `GS-A-<adjustmentId>` |
| `vendor_adjustment.recorded` (ceza) | `MIKRO_CEZA_MODU=fatura` ise hizmet faturası, değilse gönderilmez | `GS-C-<adjustmentId>` |
| `ai_usage.charged` | Gönderilmez: aynı ücret yukarıdaki kesinti kaydıyla faturalanır | |
| `refund.completed` | Kalemin `GS-K-` komisyon faturası Mikro'da varsa inceleme (iade faturası elle kesilir); yoksa gönderilmez | |
| `order.paid`, iptal, `refund.completed` | Varsayılan gönderilmez: ürün faturasını satıcı keser (sözleşme §2.2) | |
| `payout.paid` | Varsayılan gönderilmez: muhasebeci banka hareketinden işler | |
| Kesinti iptali, elle kesinti, geç ödeme | İnsan incelemesi (`needs_review`) | |

Satıcı carileri muhasebecinin istediği harfli düzendedir (2026-12-15). Kod, unvanın baş harfi ile satıcı numarasından oluşur; numara en az 3 hanelidir. Örnek: Ferhat Taşkın, satıcı no 17.

| Cari | Kod | Kullanım |
|---|---|---|
| Müşteri | `120.01.F017` | Komisyon ve hizmet faturası bu cariye kesilir (120 borç / 602 alacak / 391 alacak) |
| Tedarikçi | `320.01.F017` | Hakediş ödemesi bu cariden yapılır |

- Türkçe harfler ASCII'ye çevrilir: Ş→S, İ→I, Ö→O ve diğerleri. Harf içermeyen unvan `X` alır.
- Satıcı numarası tekil olduğu için iki satıcı aynı kodu alamaz.
- Kullanılan kod `accounting_external_refs`'te saklanır. Satıcının unvanı sonradan değişse de aynı cari kullanılır.

Mikro firması aynı VKN'deki başka işletmeyle (Haliç Oto) ortak olabilir. Bu yüzden kod Mikro'ya bakılarak seçilir, ilk uyan kural geçerli olur:

1. Daha önce bu satıcıya bağlanmış kod.
2. Aynı önekte (`120.01.` / `320.01.`) aynı VKN/TCKN'li cari zaten varsa o cari. Muhasebecinin elle açtığı cari tekrar açılmaz.
3. Harf + satıcı no (`F017`), eğer o kod boşsa.
4. O kod başka bir VKN'ye aitse aynı harfte ilk boş numara (`F023` gibi). Fatura asla başkasının carisine yazılmaz.

Aynı önekte aynı VKN'li iki cari varsa fatura yazılmaz; olay "başarısız" düşer ve hangisinin kullanılacağına muhasebe karar verir.

Cari yoksa ilk faturada iki cari tek `CariKaydetV2` isteğiyle açılır. Bunun için satıcıda şu bilgiler gerekir:

- Vergi/TC kimlik no
- VKN'li satıcıda vergi dairesi
- Unvan
- Adres, il ve ilçe

Eksikse fatura incelemeye düşer ve Mikro'ya hiç istek gitmez. Satıcı bu alanları **Satıcı Paneli → Ayarlar**'dan, admin **Satıcılar → Kimlik düzelt**'ten doldurur. Doldurulup satıcı onaylandıktan sonra alanı satıcı değiştiremez.

## Takılan olaylar: Admin → Muhasebe

İnceleme bekleyen, başarısız ya da sonucu belirsiz bir olay, aynı siparişin sonraki muhasebe olaylarını bekletir. Admin panelindeki **Muhasebe** sayfası bu olayları listeler. Her olay için iki işlem var, ikisi de not ister ve işlem kaydına yazılır:

- **Tekrar dene:** Sorun giderildiyse kullanılır, örneğin Mikro'da hizmet kartı açıldıysa ya da satıcı vergi bilgisini tamamladıysa. Olay yeniden kuyruğa girer. Adapter göndermeden önce Mikro'da referansla aradığı için çift belge oluşmaz.
- **Elle halledildi:** Belge Mikro'da elle düzenlendiyse kullanılır, örneğin iade faturası kesildiyse. Olay kapatılır.

Geç gelen ödemeler (`payment.orphaned`) bu ekranda çözülmez; onlar İadeler sayfasında incelenir.

## Güvenceler

- **Çift fatura yok.** Mikro'da idempotency anahtarı yoktur. Bu yüzden her belgenin `cha_aciklama` alanına kendi referansımız yazılır. Her gönderimden önce `SqlVeriOkuV2` ile bu referans aranır; bulunursa yazmadan "tamam" sayılır. Zaman aşımı sonrası tekrar deneme bu yüzden güvenlidir.
- **Mikro "kaydettim" deyip belgeyi göstermezse** olay tekrar gönderilmez, `needs_review` olur.
- **Okuma yanıtı tanınmazsa** bu asla "kayıt yok" ya da "kayıt var" sayılmaz; hata olarak tekrar denenir. `SqlVeriOkuV2` satırları `Data[0].SQLResult1` içinden okunur ve her satırda seçilen kolon bulunmak zorundadır.
- **Yanıt sözleşmesi** [apidocs.mikro.com.tr](https://apidocs.mikro.com.tr) "Yanıt Modelleri"ne göre (2026-12-22). V2/V3'te HTTP kodu hep 200'dür, karar gövdeden verilir:

  | Gövde | Anlamı | Olayın durumu |
  |---|---|---|
  | `IsError:false` ya da `success:true` | Başarılı (`ErrorMessage` dolu olabilir) | devam |
  | `StatusCode 400` | İş kuralı / doğrulama | `failed`, admin görür |
  | `StatusCode 401` + "connection error", şifre, ApiKey, lisans | Kimlik / lisans | tekrar denenir |
  | `StatusCode 401` başka mesaj | Mikro'da beklenmeyen (SQL) hata | okuma tekrar, yazma `failed` |
  | `success:false` + "MikroAPI - TimeOut" | Mikro bekleme süresi doldu, işlem sürüyor olabilir | yazma `unknown_outcome`: ≥60 sn sonra önce referansla aranır |
  | "ApiKey / Login bilgileri eksik" | Ayar eksik | tekrar denenir |

- **Zaman aşımı.** Her isteğe `TimeoutSaniye` = `MIKRO_TIMEOUT_MS` − 5 sn gönderilir. Böylece Mikro'nun kendi zaman aşımı yanıtı bize ulaşır.
- **Lease.** Worker olayları tek tek ve 10 dakikalık lease ile alır. Bir olayın ~10 Mikro çağrısı sürerken başka bir süreç aynı olayı alamaz.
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
MIKRO_TIMEOUT_MS=45000             # 15000-120000; Mikro'ya 5 sn kısası TimeoutSaniye olarak gider

MIKRO_CARI_MUSTERI_ONEKI=120.01.   # muhasebeci, 2026-12-15
MIKRO_CARI_TEDARIKCI_ONEKI=320.01.
MIKRO_SERI_EFATURA=SYA
MIKRO_SERI_EARSIV=SYE
MIKRO_KDV_ORANI=20
MIKRO_KDV_PNTR=4                   # mikro:probe "Vergi listesi" ile doğrula
MIKRO_TUTARLAR_KDV_DAHIL=true      # muhasebeci: komisyon KDV dahil
MIKRO_HIZMET_KOMISYON=GS.KOMISYON  # Mikro'da bu kodlarla hizmet kartı açılır
MIKRO_HIZMET_YAPAY_ZEKA=GS.YAPAYZEKA
MIKRO_HIZMET_CEZA=GS.CEZA
MIKRO_CEZA_MODU=gonderme           # fatura | gonderme
MIKRO_URUN_SATIS_MODU=satici_keser # satici_keser | inceleme (inceleme sipariş olaylarını durdurur)
MIKRO_ODEME_MODU=gonderme          # gonderme | inceleme
MIKRO_FATURA_SABLONU_DOSYASI=      # boşsa yerleşik FaturaKaydetV3 şablonu
```

Zorunlu alanlar şunlardır: `MIKRO_API_URL`, `MIKRO_API_KEY`, `MIKRO_FIRMA_KODU`, `MIKRO_KULLANICI_KODU` ve `MIKRO_SIFRE`. Diğerlerinin varsayılanı muhasebecinin cevaplarıdır.

Mikro'da bulunması gereken hizmet kartları:

| Kod | Ad | Muhasebe hesabı | KDV |
|---|---|---|---|
| `GS.KOMISYON` | Pazaryeri komisyon geliri | 602.01 | %20 |
| `GS.YAPAYZEKA` | Yapay zekâ hizmet bedeli | 602.01 (ya da muhasebecinin seçtiği gelir hesabı) | %20 |

Kart yoksa fatura yazılmaz, olay tekrar denenir. `mikro:probe` kartların açılıp açılmadığını gösterir. Biri eksikse worker başlamaz; log'a eksik değişkenin **adı** yazılır. Site çalışmaya devam eder, olaylar kuyrukta birikir.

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

1. **Erişim.** Şunlar gerekir:
   - API anahtarı: Mikro verir. Başvuru 2026-12-21'de onaylandı, uygulama tanımı ve anahtar Mikro'nun "MK - Şifre" ekibinden e-postayla gelecek.
   - Mikro'da API'ye özel kullanıcı ve şifresi (Micron açar; Windows yönetici hesabı DEĞİL)
   - Test firması (Micron)
   - Mikro'ya şifreli erişim yolu: site sunucusu için VPN kullanıcısı ya da tünel (Micron). MikroAPI yalnız HTTP konuşur, açık internetten kullanılmaz.

   Bunlar API sunucusunun secret ortamına yazılır; repoya ve sohbete yazılmaz. Teknik soru: apidestek@mikro.com.tr. Doküman: apidocs.mikro.com.tr; Claude Code'da `apidocs-mikro-com-tr` MCP'si de bu dokümanı sorgular.
2. **Bağlantı kontrolü.** API sunucusunda `pnpm --filter @gulumsalim/api mikro:probe` çalıştırılır. Çıktıda şunlara bakılır:
   - HealthCheck UP mı
   - `SqlVeriOkuV2` ham yanıtının satırlara ayrışıp ayrışmadığı (`satirAyrisiyor: true` olmalı; doküman biçimi `Data[0].SQLResult1`)
   - Mükellef sorgusunun `Data.EFatura` döndürüp döndürmediği
   - Vergi listesi (`MIKRO_KDV_PNTR` doğrulanır)
   - Hizmet kartları

   Ayrışmıyorsa `extractMikroRows` bu yanıt biçimine göre güncellenir ve testi eklenir.
3. **Örnek fatura.** Muhasebeci test firmasında, Mikro ekranından bir satıcıya elle bir komisyon hizmet faturası keser. `mikro:probe -- --fatura SERI-SIRA` bu faturanın gerçek kodlarını okur. Şablondaki sabitler (`cha_evrak_tip`, `cha_tip`, `cha_cinsi`, `cha_kasa_hizmet` ve diğerleri) bu değerlere göre düzeltilir. Ardından `mikro:probe -- --ornek-fatura` ile göndereceğimiz gövde muhasebeciye gösterilir.
4. **Gölge çalıştırma.** `ACCOUNTING_DRY_RUN=true` ile worker açılır. Kuyruktaki her olay için log'da `DRY_RUN: GS-K-.. tutar TL hazır, cari var/açılacak` görünür. Mikro'ya yazılmaz.
5. **Test firmasına yazma.** `MIKRO_FIRMA_KODU` test firması ve `ACCOUNTING_DRY_RUN=false` ile birkaç olay işlenir. Muhasebeci Mikro'da faturaları, carileri ve KDV'yi kontrol eder. Admin `GET /admin/accounting/outbox` ile durumları izler.
6. **Canlı.** `MIKRO_FIRMA_KODU=SKYWO`. Geçmiş olaylar için önce muhasebeciye eski komisyonların faturalanıp faturalanmadığı sorulur (runbook "Geriye dönük doldurma").

## Kararlar

**Muhasebeci cevapları (2026-12-15):**

- Komisyon KDV dahildir; kayıt 120 borç / 602 alacak / 391 alacak.
- Cariler harfli: 120.01 müşteri, 320.01 tedarikçi, 329.01 diğer ticari borçlar.
- Seriler: SYE e-Arşiv, SYA e-Fatura.
- KDV hesapları: 191.108.001 / 010 / 020 indirilecek KDV, 391.01.010 / 020 hesaplanan KDV.
- Faturaları Samet Bey onaylar ve keser.

**Platformun verdiği kararlar (muhasebeciye bildirildi):**

- Cari numarası: unvanın baş harfi ve satıcı numarası.
- Hizmet kartları: `GS.KOMISYON` ve `GS.YAPAYZEKA`.
- Ürün faturası: sözleşmedeki gibi satıcı keser, Mikro'ya gönderilmez.
- Cezalar: varsayılan olarak Mikro'ya gönderilmez.
- Satıcı ödemesi (tediye): Mikro'ya otomatik gönderilmez.

**Açık kalan kararlar:**

- Cezaların KDV durumu.
- Yapay zekâ gelirinin hangi hesaba yazılacağı.
- Geçmiş komisyonların aktarım tarihi.
