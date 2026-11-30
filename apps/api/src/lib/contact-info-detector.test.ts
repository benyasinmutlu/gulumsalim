import { describe, expect, it } from "vitest";
import { containsContactInfo } from "./contact-info-detector";

describe("containsContactInfo", () => {
  it.each([
    "TR330006100519786457841326",
    "IBAN: TR33 0006 1005 1978 6457 8413 26",
    "beni 0532 123 45 67 den ara",
    "whatsapptan yazarsan konuşuruz 05321234567",
    "mail: ali@example.com",
    "instagram.com/magazam",
    "www.magazam.com adresinden bak",
    "@magazam_insta hesabımdan yazabilirsin",
    "http://ornek.com üzerinden ulaşabilirsin",
  ])("iletişim bilgisi içeren metni yakalar: %s", (text) => {
    expect(containsContactInfo(text)).toBe(true);
  });

  // bkz. Satıcı Sözleşmesi md. 5 (baypas yasağı): gizlenmiş paylaşım girişimleri.
  it.each([
    "numaram 0532.123.45.67",
    "0532/123/45/67 arayın",
    "05_32_123_45_67",
    "0 5 3 2 1 2 3 4 5 6 7",
    "5 3 2 1 2 3 4 5 6 7 yaz bana",
    "+90 (532) 123-45-67",
    "sıfır beş yüz otuz iki yüz yirmi üç kırk beş altmış yedi",
    "sifir bes yuz otuz iki 123 45 67",
    "T R 33 0006 1005 1978 6457 8413 26",
    "kart no 4543 5900 1234 5678",
    "ali (at) gmail nokta com",
    "ali[at]hotmail",
    "ali @ gmail.com",
    "gmail nokta com uzantılı adresime yaz",
    "ali＠gmail.com",
    "＠magazam",
    "wa.me/905321234567",
    "wa . me/905321234567",
    "t.me/magazam",
    "vatsaptan yaz",
    "telegramdan ulaş",
    "insta: magazam",
    "instagramdan yazın daha ucuza veririm",
    "instagram hesabımız magazam",
    "wp'den yaz",
    "dm at fiyat vereyim",
    "magazam.net",
    "linktr.ee/magazam",
    "bit.ly/abc",
    "magazam . com",
    "magazam nokta com",
  ])("gizlenmiş iletişim bilgisini yakalar: %s", (text) => {
    expect(containsContactInfo(text)).toBe(true);
  });

  it.each([
    "Ürün teslim aldıktan sonra 14 gün içinde iade edebilirsiniz",
    "Bu elbise 38-40 beden aralığında",
    "2026 yılında yeni koleksiyon geliyor",
    "Fiyatı 1500 TL, kargo 2-3 gün sürer",
    "Merhaba, ürün ne zaman kargoya verilir?",
    "5 yıldız veriyorum çok memnun kaldım",
    "36 38 40 42 44 bedenleri var mı?",
    "Ölçüler 38 - 40 - 42 beden",
    "Sipariş 30.11.2026 tarihinde verildi",
    "Fiyatlar 150, 200, 300, 450 TL",
    "Siparişim GS1795797530660123 numaralı",
    "gulumsalim.com'dan aldım çok memnunum",
    "tiktokta gördüm hemen aldım",
    "instagramda paylaştığınız elbiseyi aldım",
    "Çok net. Net bir şekilde anlattınız, teşekkürler.",
    "Kumaşı çok güzel. Online siparişte sorun olmadı",
    "on beş gün içinde iki kez yazdım",
    "1.500,00 TL ödedim",
  ])("masum metinleri geçirir: %s", (text) => {
    expect(containsContactInfo(text)).toBe(false);
  });
});
