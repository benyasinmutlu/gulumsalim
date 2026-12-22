# PTT Kargo entegrasyonu işletim notu

## Yapılandırma

Kimlik bilgileri repoya yazılmaz. API servisinin secret ortamında aşağıdaki
değerler tanımlanır:

```dotenv
PTT_ENV=test
PTT_CUSTOMER_ID=...
PTT_PASSWORD=...
PTT_TIMEOUT_MS=15000
PTT_TRACKING_POLL_INTERVAL_MS=900000
```

Test kabulü ve PTT onayı tamamlandıktan sonra yalnız `PTT_ENV=production`
değiştirilir. Test ve production servis adresleri uygulama içinde HTTPS olarak
ayrılmıştır.

## Güvenli gönderi akışı

1. Ödeme kesinleşince sipariş ve satıcı bazında tek `shipment` oluşturulur.
2. Satıcı gönderim profili ve alıcı snapshot'ı doğrulanır.
3. PTT'ye her gönderi için sabit ve benzersiz müşteri referansı verilir. PTT
   kabul ekibinin önerisine uygun olarak referans yalnız ASCII harf ve rakamdan
   oluşur; tire, boşluk veya başka noktalama işareti kullanılmaz.
4. `kabulEkle2` başarılıysa barkod shipment ve sipariş kalemlerine yazılır.
5. Ağ zaman aşımı, fault içermeyen 5xx ya da çözülemeyen/satır sonucu olmayan
   200 yanıtı gibi sonucu belirsiz bir hata olursa kayıt otomatik tekrar
   gönderilmez; `registration_pending` durumuna alınır ve referansla sorgulanır.
   SOAP Fault (Axis2 `SorguException`, HTTP 500 ile gelir) ise PTT'nin kesin
   reddidir: `registration_failed` olur ve PTT'nin metni hataya yazılır.
   Satırda `donguSonuc=false` her zaman hatadır.
6. Bekleme bitişi: `registration_pending` kayıt 2 saat (`PTT_PENDING_TIMEOUT_MS`)
   sonra hâlâ referans sorgusunda görünmüyorsa takip turu `referansVeriSil`
   (son denemenin dosya adı + referans) çağırır. PTT silmeyi ya da kaydın
   olmadığını ("bulunamadı" açıklaması) doğrularsa gönderi
   `registration_failed` olur: satıcı aynı referansla yeniden kayıt açabilir,
   kalemi iptal edebilir ya da başka kargoyla gönderebilir. Silme sonucu
   belirsizse ya da PTT reddederse kayıt beklemede kalır ve sonraki turda
   yeniden denenir (`provider_last_error` = `PTT_PENDING_DELETE_FAILED`).
   Süreç kabul çağrısı ortasında öldüyse (deploy/çökme) 5 dakikadan eski
   `registering` satırı `registration_pending`e alınır (`PTT_INTERRUPTED`).
   Yeniden deneme her zaman AYNI müşteri referansını kullanır; fault ile biten
   bir denemeden sonra yeni kayıt göndermeden önce eski deneme referansla
   sorgulanır (bulunursa benimsenir) ve silinir.
7. Takip worker'ı barkod/referansla PTT hareketlerini günceller (hiç
   sorgulanmamış kayıtlar önce). PTT "teslim edildi" (TESALAN dolu) dediğinde
   ve hiçbir hareket iade göstermiyorsa (açıklamada "iade" / "göndericiye")
   gönderinin kalemleri PTT teslim hareketinin tarihiyle teslim edildi
   işaretlenir; cayma süresi, 14 günlük hakediş blokajı ve komisyon tahakkuku
   bu tarihten başlar. Satıcının hiç "kargoya verildi" demediği kalemler önce
   PTT'nin kabul anıyla kargoya verildi sayılır. İade görünen gönderi teslim
   sayılmaz, hakediş yazılmaz; durum `tracking` kalır ve `provider_last_error`
   = `PTT_RETURNED` satıcı ve admin sipariş ekranında görünür (iade/para
   iadesi kararı yöneticidedir). PTT barkodlu kalemi satıcı "teslim edildi"
   yapamaz. Tarih okunamazsa işlem anı kullanılır; saat (ISAAT) yoksa o günün
   sonu (İstanbul) esas alınır. Kalem işaretlemesi yarıda kalırsa hakediş turu
   saklanan hareketlerle tamamlar. Yönetici gerekçe yazarak kalemi elle teslim
   edildi sayabilir (denetim günlüğüne yazılır).
8. Satıcı PTT ön kaydı açıp (`registered`, PTT henüz kabul etmedi) ürünü başka
   bir kargoyla gönderirse: o kalem hemen diğer kargolar gibi müşteri onayı /
   N günlük otomatik onayla teslim edilir; gönderinin iptal edilmemiş bütün
   kalemleri PTT dışı kargoyla gönderildiğinde takip turu ön kaydı
   `referansVeriSil` ile siler ve sağlayıcı kaydı `cancelled` olur (taşıyıcı
   bilgisi satıcının girdiğine döner). PTT gönderiyi kabul ettiyse
   (`tracking`/`delivered`) PTT kaydı belirleyicidir.
9. Geç kargo cezası (48 iş saati) PTT'ye kayıtlı gönderide satıcının
   "kargoya verildi" tıklaması ile PTT'nin ilk kabul hareketinden hangisi
   önceyse onu esas alır (saatsiz tarih o günün başı sayılır).
10. Takip servisi kimlik bilgilerini reddederse (takip şifresi kabul
   şifresinden farklı olabilir) tur durdurulur ve API logunda error seviyesinde
   `PTT_AUTH_FAILED` görünür.

İstek, PTT sözleşmesindeki alan sınırlarını dış çağrıdan önce doğrular. Gönderici
ülke kodu Türkiye için sabit `052`, ödeme şekli sözleşmeli mahsup için `MH` ve
telefonlar baştaki `0` olmadan 10 hanedir. `PTT_CUSTOMER_ID` WSDL'de `xs:int`
olduğu için en fazla 2147483647 olabilir. Ürün ağırlık/ölçüleri varsayılan paket
bilgisidir; satıcı sipariş ekranında paketlenmiş gerçek ölçülerle değiştirebilir.
Varsayılan pakette iptal/iade edilmiş kalemler sayılmaz; ağırlık
Σ(birim gram × adet), desi `max(1, ⌈Σ(en×boy×yükseklik×adet) / 3000 × 100⌉ / 100)`
(toplam hacim). Tek kalem tek adette ölçüler aynen gönderilir; bir kalemin
ölçüsü eksikse desi gönderilmez ve PTT kabulde ölçer.

## Ücret ayrımı

Admin paneldeki **Platform Kargo Bedeli / Satıcı**, müşterinin checkout'ta
ödediği pazaryeri bedelidir ve satıcı başına uygulanır. Bu değer PTT tarifesi
değildir. `kabulEkle2` sözleşmesindeki `ucret` alanı opsiyoneldir ve PTT gerçek
taşıma ücretini kabul anında kendi sözleşmesi, tartım ve ölçümüne göre yeniden
hesaplar; bu nedenle uygulama PTT'ye uydurma bir ücret göndermez. PTT sözleşmeli
fiyatını checkout'ta kullanmak istenirse PTT'den ayrı bir canlı fiyat servisi ve
fiyat mutabakatı alınmalıdır.

PTT'nin ek dokümanındaki `referansVeriSil` çağrısı yalnız hatalı yüklenmiş ve
PTT tarafından fiziksel kabulü henüz yapılmamış veri içindir. Uygulama onu
yalnız üç yerde çağırır: süresi dolan belirsiz kayıt (adım 6), fault sonrası
yeniden denemeden önce eski deneme (adım 6) ve başka kargoyla gönderilen ön
kayıt (adım 8). Admin kalem iptali PTT kaydını otomatik silmez (uyarı verir).

## Test ortamı doğrulaması

Secret'lar shell ortamında tanımlıyken:

```powershell
pnpm --filter @gulumsalim/api ptt:verify:test
```

Script yalnız test ortamında çalışır ve çıktı olarak PTT'ye iletilecek referans
ile barkodu verir. Şifreyi veya tam SOAP gövdesini loglamaz.

## Operasyonel durumlar

- `not_registered`: PTT çağrısı yapılmadı.
- `registering`: Tek kabul çağrısı çalışıyor.
- `registration_pending`: Dış çağrının sonucu belirsiz; tekrar POST edilmeden
  referansla uzlaştırılıyor.
- `registration_failed`: PTT kesin bir doğrulama hatası döndürdü ya da belirsiz
  kayıt PTT'den silindi; veri düzeltildikten sonra yeniden denenebilir.
- `registered`: PTT ön kaydı var, PTT henüz hareket (kabul) göstermiyor.
- `tracking` / `delivered`: PTT gönderiyi işliyor / teslim etti.
- `cancelled`: ön kayıt, ürün başka kargoyla gönderildiği için PTT'den silindi.

`provider_last_error` alanı yalnız güvenli hata kodu/açıklaması tutar; PTT
parolası, SOAP istek gövdesi veya müşteri secret'ı saklanmaz.
