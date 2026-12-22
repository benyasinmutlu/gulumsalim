import { describe, expect, it, vi } from "vitest";
import { normalizePttPhone, PttClient, PttError } from "./ptt.client";

const successXml = `<?xml version="1.0"?>
<soap:Envelope xmlns:soap="http://www.w3.org/2003/05/soap-envelope">
  <soap:Body><ns:kabulEkle2Response xmlns:ns="http://kabul.ptt.gov.tr">
    <ns:return><x:aciklama xmlns:x="http://kabul.ptt.gov.tr/xsd">Başarılı</x:aciklama><x:dongu xmlns:x="http://kabul.ptt.gov.tr/xsd"><x:barkod>2750365698456</x:barkod><x:donguAciklama>Kayıt başarılı</x:donguAciklama><x:donguHataKodu>1</x:donguHataKodu><x:donguSonuc>true</x:donguSonuc></x:dongu><x:hataKodu>1</x:hataKodu></ns:return>
  </ns:kabulEkle2Response></soap:Body>
</soap:Envelope>`;

function makeClient(fetchImpl: typeof fetch) {
  return new PttClient({
    environment: "test",
    customerId: "123456789",
    password: "never-log-this-secret",
    fetchImpl,
    timeoutMs: 500,
    uploadUrl: "https://example.test/upload",
    trackingUrl: "https://example.test/tracking",
  });
}

const registration = {
  fileName: "GS1_TEST",
  reference: "GST1",
  recipient: { name: "Ayşe & Test", address: "A < B", city: "Ankara", district: "Çankaya", phone: "05551234567", email: "a@test.invalid" },
  sender: { name: "Gülüm Şalım", address: "Test adresi", city: "İstanbul", district: "Fatih", phone: "+90 555 987 65 43" },
  package: { weightGrams: 850, widthCm: 20, lengthCm: 30, heightCm: 10 },
};

describe("PttClient", () => {
  it("telefonları PTT'nin istediği 10 haneli biçime getirir", () => {
    expect(normalizePttPhone("0555 123 45 67")).toBe("5551234567");
    expect(normalizePttPhone("+90 555 123 45 67")).toBe("5551234567");
    expect(() => normalizePttPhone("123")).toThrow(PttError);
  });

  it("kabulEkle2 isteğini SOAP 1.2 ile üretir, XML'i escape eder ve barkodu ayrıştırır", async () => {
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = String(init?.body);
      expect(init?.headers).toMatchObject({ "content-type": 'application/soap+xml; charset=UTF-8; action="urn:kabulEkle2"' });
      expect(body).toContain("<svc:kabulEkle2>");
      expect(body).toContain("Ayşe &amp; Test");
      expect(body).toContain("A &lt; B");
      expect(body).toContain("<xsd:agirlik>850</xsd:agirlik>");
      expect(body).toContain("<xsd:desi>2</xsd:desi>");
      expect(body).toContain("<xsd:musteriReferansNo>GST1</xsd:musteriReferansNo>");
      expect(body).toContain("<xsd:gonderici_adi>Gülüm</xsd:gonderici_adi>");
      expect(body).toContain("<xsd:gonderici_soyadi>Şalım</xsd:gonderici_soyadi>");
      expect(body).toContain("<xsd:gonderici_ulke_id>052</xsd:gonderici_ulke_id>");
      expect(body).toContain("<xsd:odemesekli>MH</xsd:odemesekli>");
      expect(body).not.toContain("<xsd:ucret>");
      return new Response(successXml, { status: 200 });
    }) as typeof fetch;
    const result = await makeClient(fetchMock).registerShipment(registration);
    expect(result).toEqual({ barcode: "2750365698456", code: 1, description: "Kayıt başarılı" });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("PTT kabul ekibinin istemediği noktalama işaretli referansı servise göndermeden reddeder", async () => {
    const fetchMock = vi.fn() as unknown as typeof fetch;
    const client = makeClient(fetchMock);
    await expect(client.registerShipment({ ...registration, reference: "GS-T-1" }))
      .rejects.toMatchObject({ code: "PTT_INVALID_REFERENCE" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("dokümandaki adres ve isim sınırlarını dış servise gitmeden doğrular", async () => {
    const fetchMock = vi.fn() as unknown as typeof fetch;
    const client = makeClient(fetchMock);
    await expect(client.registerShipment({ ...registration, recipient: { ...registration.recipient, name: "Ali" } }))
      .rejects.toMatchObject({ code: "PTT_INVALID_ADDRESS" });
    await expect(client.registerShipment({ ...registration, recipient: { ...registration.recipient, address: "x".repeat(256) } }))
      .rejects.toMatchObject({ code: "PTT_INVALID_ADDRESS" });
    await expect(client.registerShipment({ ...registration, package: { ...registration.package, desi: -1 } }))
      .rejects.toMatchObject({ code: "PTT_INVALID_PACKAGE" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("PTT müşteri numarasının dokümandaki 9-10 hane sınırını uygular", () => {
    expect(() => new PttClient({ environment: "test", customerId: "123", password: "x" }))
      .toThrowError(PttError);
    expect(() => new PttClient({ environment: "test", customerId: "12345678901", password: "x" }))
      .toThrowError(PttError);
  });

  it("PTT satır hatasını başarı sanmaz", async () => {
    const xml = successXml
      .replace("<x:barkod>2750365698456</x:barkod>", "")
      .replace("Kayıt başarılı", "Adres hatalı")
      .replace("<x:donguHataKodu>1</x:donguHataKodu>", "<x:donguHataKodu>42</x:donguHataKodu>")
      .replace("<x:donguSonuc>true</x:donguSonuc>", "<x:donguSonuc>false</x:donguSonuc>");
    const client = makeClient(vi.fn(async () => new Response(xml, { status: 200 })) as typeof fetch);
    await expect(client.registerShipment(registration)).rejects.toMatchObject({ code: "PTT_REGISTER_42", unknownOutcome: false });
  });

  it("başarılı kabul barkodu gecikmeli ürettiğinde referansı başarısız saymaz", async () => {
    const xml = successXml.replace("<x:barkod>2750365698456</x:barkod>", "");
    const client = makeClient(vi.fn(async () => new Response(xml, { status: 200 })) as typeof fetch);
    await expect(client.registerShipment(registration)).resolves.toMatchObject({ barcode: null, code: 1 });
  });

  it("kayıt çağrısındaki ağ hatasını belirsiz sonuç olarak işaretler ve secret'ı hataya taşımaz", async () => {
    const client = makeClient(vi.fn(async () => { throw new Error("socket closed"); }) as typeof fetch);
    const error = await client.registerShipment(registration).then(() => null, (value) => value as PttError);
    expect(error).toBeInstanceOf(PttError);
    expect(error).toMatchObject({ code: "PTT_NETWORK_ERROR", unknownOutcome: true, retryable: true });
    expect(error!.message).not.toContain("never-log-this-secret");
  });

  it("PTT SOAP fault içinde geri yansıyan kimlik bilgilerini maskeler", async () => {
    // SOAP 1.2 / Axis2 fault'u HTTP 500 ile döner (Text öğesi xml:lang taşır).
    const fault = `<soapenv:Envelope xmlns:soapenv="http://www.w3.org/2003/05/soap-envelope"><soapenv:Body><soapenv:Fault><soapenv:Code><soapenv:Value>soapenv:Receiver</soapenv:Value></soapenv:Code><soapenv:Reason><soapenv:Text xml:lang="en-US">123456789 never-log-this-secret geçersiz</soapenv:Text></soapenv:Reason></soapenv:Fault></soapenv:Body></soapenv:Envelope>`;
    const client = makeClient(vi.fn(async () => new Response(fault, { status: 500 })) as typeof fetch);
    const error = await client.registerShipment(registration).then(() => null, (value) => value as PttError);
    expect(error).toMatchObject({ code: "PTT_SOAP_FAULT", unknownOutcome: false, retryable: false });
    expect(error!.message).toContain("[PTT_MUSTERI]");
    expect(error!.message).toContain("[PTT_SECRET]");
    expect(error!.message).not.toContain("123456789");
    expect(error!.message).not.toContain("never-log-this-secret");
  });

  // Axis2'nin WSDL'deki SorguException fault'u: HTTP 500 + SOAP 1.2 Fault,
  // ayrıntı Detail > SorguException > SorguException > Message içinde.
  const sorguExceptionFault = (message: string) => `<?xml version='1.0' encoding='UTF-8'?>
<soapenv:Envelope xmlns:soapenv="http://www.w3.org/2003/05/soap-envelope"><soapenv:Body><soapenv:Fault><soapenv:Code><soapenv:Value>soapenv:Receiver</soapenv:Value></soapenv:Code><soapenv:Reason><soapenv:Text xml:lang="en-US">SorguException</soapenv:Text></soapenv:Reason><soapenv:Detail><ns:SorguException xmlns:ns="http://kabul.ptt.gov.tr"><ns:SorguException xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:type="ns:Exception"><ns:Message>${message}</ns:Message></ns:SorguException></ns:SorguException></soapenv:Detail></soapenv:Fault></soapenv:Body></soapenv:Envelope>`;

  it("HTTP 500 SorguException fault'unu belirsiz değil kesin red sayar ve PTT metnini taşır", async () => {
    const client = makeClient(vi.fn(async () => new Response(sorguExceptionFault("Alici il adi bulunamadi"), {
      status: 500,
      headers: { "content-type": "application/soap+xml; charset=UTF-8" },
    })) as typeof fetch);
    const error = await client.registerShipment(registration).then(() => null, (value) => value as PttError);
    expect(error).toBeInstanceOf(PttError);
    expect(error).toMatchObject({ code: "PTT_SOAP_FAULT", unknownOutcome: false, retryable: false });
    expect(error!.message).toContain("Alici il adi bulunamadi");
  });

  it("şifre hatası fault'unu kimlik doğrulama hatası olarak işaretler", async () => {
    const client = makeClient(vi.fn(async () => new Response(sorguExceptionFault("Kullanici adi veya SIFRE hatali"), { status: 500 })) as typeof fetch);
    await expect(client.registerShipment(registration)).rejects.toMatchObject({ code: "PTT_AUTH_FAILED", unknownOutcome: false });
  });

  it("fault gövdesi olmayan 5xx kayıt çağrısında belirsiz sonuçtur, takipte değildir", async () => {
    const html = "<html><body>502 Bad Gateway</body></html>";
    const upload = makeClient(vi.fn(async () => new Response(html, { status: 502 })) as typeof fetch);
    await expect(upload.registerShipment(registration)).rejects.toMatchObject({ code: "PTT_HTTP_ERROR", unknownOutcome: true, retryable: true });
    const tracking = makeClient(vi.fn(async () => new Response("", { status: 503 })) as typeof fetch);
    await expect(tracking.trackByReference("GST1")).rejects.toMatchObject({ code: "PTT_HTTP_ERROR", unknownOutcome: false, retryable: true });
  });

  it("takip servisindeki HTTP 500 fault'unu da ayrıştırır", async () => {
    const client = makeClient(vi.fn(async () => new Response(sorguExceptionFault("Servis hatasi"), { status: 500 })) as typeof fetch);
    await expect(client.trackByReference("GST1")).rejects.toMatchObject({ code: "PTT_SOAP_FAULT", message: "SorguException: Servis hatasi" });
  });

  it("çözülemeyen ya da sonuç alanı olmayan 200 kayıt yanıtını belirsiz sayar", async () => {
    const broken = makeClient(vi.fn(async () => new Response("<soap:Envelope><soap:Body>", { status: 200 })) as typeof fetch);
    await expect(broken.registerShipment(registration)).rejects.toMatchObject({ unknownOutcome: true, retryable: true });
    const empty = `<soap:Envelope xmlns:soap="http://www.w3.org/2003/05/soap-envelope"><soap:Body><ns:kabulEkle2Response xmlns:ns="http://kabul.ptt.gov.tr"/></soap:Body></soap:Envelope>`;
    const noResult = makeClient(vi.fn(async () => new Response(empty, { status: 200 })) as typeof fetch);
    await expect(noResult.registerShipment(registration)).rejects.toMatchObject({ code: "PTT_INVALID_RESPONSE", unknownOutcome: true });
  });

  it("dongu içermeyen başarılı görünen yanıtı belirsiz sayar ve PTT açıklamasını korur", async () => {
    const xml = successXml.replace(/<x:dongu .*<\/x:dongu>/, "").replace("Başarılı", "Dosya isleniyor");
    const client = makeClient(vi.fn(async () => new Response(xml, { status: 200 })) as typeof fetch);
    const error = await client.registerShipment(registration).then(() => null, (value) => value as PttError);
    expect(error).toMatchObject({ code: "PTT_INVALID_RESPONSE", unknownOutcome: true, retryable: true });
    expect(error!.message).toContain("Dosya isleniyor");
    expect(error!.message).toContain("genel kod 1");
  });

  it("dongu içermeyen açık genel hata kodunu kesin red sayar", async () => {
    const xml = successXml
      .replace(/<x:dongu .*<\/x:dongu>/, "")
      .replace("Başarılı", "Musteri sifresi hatali")
      .replace("<x:hataKodu>1</x:hataKodu>", "<x:hataKodu>-1</x:hataKodu>");
    const client = makeClient(vi.fn(async () => new Response(xml, { status: 200 })) as typeof fetch);
    await expect(client.registerShipment(registration)).rejects.toMatchObject({ code: "PTT_AUTH_FAILED", unknownOutcome: false });
  });

  it("donguSonuc=false satırı genel kod 1 ve satır kodu yokken de hatadır", async () => {
    const xml = successXml
      .replace("<x:donguHataKodu>1</x:donguHataKodu>", "")
      .replace("Kayıt başarılı", "Alıcı telefonu hatalı")
      .replace("<x:donguSonuc>true</x:donguSonuc>", "<x:donguSonuc>false</x:donguSonuc>");
    const client = makeClient(vi.fn(async () => new Response(xml, { status: 200 })) as typeof fetch);
    await expect(client.registerShipment(registration)).rejects.toMatchObject({ code: "PTT_REGISTER_REJECTED", unknownOutcome: false, message: "Alıcı telefonu hatalı" });
  });

  it("satırda ne donguSonuc ne donguHataKodu varsa genel kod 1'e güvenmez, belirsiz sayar", async () => {
    const xml = successXml
      .replace("<x:donguHataKodu>1</x:donguHataKodu>", "")
      .replace("<x:donguSonuc>true</x:donguSonuc>", "");
    const client = makeClient(vi.fn(async () => new Response(xml, { status: 200 })) as typeof fetch);
    await expect(client.registerShipment(registration)).rejects.toMatchObject({ code: "PTT_INVALID_RESPONSE", unknownOutcome: true });
  });

  it("donguHataKodu yokken donguSonuc=true satırını başarılı sayar", async () => {
    const xml = successXml.replace("<x:donguHataKodu>1</x:donguHataKodu>", "");
    const client = makeClient(vi.fn(async () => new Response(xml, { status: 200 })) as typeof fetch);
    await expect(client.registerShipment(registration)).resolves.toMatchObject({ barcode: "2750365698456", code: 1 });
  });

  it("iki harfli ilçeyi (Of) kabul eder", async () => {
    const client = makeClient(vi.fn(async () => new Response(successXml, { status: 200 })) as typeof fetch);
    await expect(client.registerShipment({ ...registration, recipient: { ...registration.recipient, city: "Trabzon", district: "Of" } }))
      .resolves.toMatchObject({ code: 1 });
    await expect(client.registerShipment({ ...registration, recipient: { ...registration.recipient, district: "O" } }))
      .rejects.toMatchObject({ code: "PTT_INVALID_ADDRESS" });
  });

  it("musteriId xs:int sınırını (2147483647) aşan müşteri numarasını reddeder", () => {
    expect(() => new PttClient({ environment: "test", customerId: "2147483648", password: "x" })).toThrowError(PttError);
    expect(() => new PttClient({ environment: "test", customerId: "2147483647", password: "x" })).not.toThrow();
    expect(() => new PttClient({ environment: "test", customerId: "123456789", password: "x" })).not.toThrow();
  });

  it("referansla takip yanıtındaki barkod ve hareketleri ayrıştırır", async () => {
    const trackingXml = `<soap:Envelope xmlns:soap="${"http://www.w3.org/2003/05/soap-envelope"}"><soap:Body><ns:gonderiSorgu_referansNo2Response xmlns:ns="http://takip.ptt.gov.tr"><ns:return><x:BARNO xmlns:x="http://takip.ptt.gov.tr/xsd">2750365698456</x:BARNO><x:TESALAN xmlns:x="http://takip.ptt.gov.tr/xsd"></x:TESALAN><x:dongu xmlns:x="http://takip.ptt.gov.tr/xsd"><x:IMERK>ANKARA</x:IMERK><x:ISLEM>Kabul Edildi</x:ISLEM><x:ITARIH>09/10/2026</x:ITARIH><x:gonderiDurumId>1</x:gonderiDurumId><x:siraNo>1</x:siraNo></x:dongu><x:sonucAciklama xmlns:x="http://takip.ptt.gov.tr/xsd">Başarılı</x:sonucAciklama><x:sonucKodu xmlns:x="http://takip.ptt.gov.tr/xsd">0</x:sonucKodu></ns:return></ns:gonderiSorgu_referansNo2Response></soap:Body></soap:Envelope>`;
    const client = makeClient(vi.fn(async () => new Response(trackingXml, { status: 200 })) as typeof fetch);
    const result = await client.trackByReference("GST1");
    expect(result.found).toBe(true);
    expect(result.barcode).toBe("2750365698456");
    expect(result.events).toEqual([{ sequence: 1, statusId: "1", description: "Kabul Edildi", location: "ANKARA", date: "09/10/2026" }]);
  });

  const trackingResponse = (body: string) => `<soap:Envelope xmlns:soap="http://www.w3.org/2003/05/soap-envelope"><soap:Body><ns:gonderiSorgu_referansNo2Response xmlns:ns="http://takip.ptt.gov.tr"><ns:return xmlns:x="http://takip.ptt.gov.tr/xsd">${body}</ns:return></ns:gonderiSorgu_referansNo2Response></soap:Body></soap:Envelope>`;

  it("hareketin ayrı saat alanını (ISAAT) tarihe ekler", async () => {
    const xml = trackingResponse(`<x:BARNO>2750365698456</x:BARNO><x:dongu><x:IKODU>KB</x:IKODU><x:IMERK>ANKARA</x:IMERK><x:ISAAT>09:35:12</x:ISAAT><x:ISLEM>KABUL EDİLDİ</x:ISLEM><x:ITARIH>09/12/2026</x:ITARIH><x:siraNo>1</x:siraNo></x:dongu><x:dongu><x:ISAAT>1435</x:ISAAT><x:ISLEM>TESLİM EDİLDİ</x:ISLEM><x:ITARIH>10.12.2026</x:ITARIH><x:siraNo>2</x:siraNo></x:dongu><x:sonucKodu>0</x:sonucKodu>`);
    const client = makeClient(vi.fn(async () => new Response(xml, { status: 200 })) as typeof fetch);
    const result = await client.trackByReference("GST1");
    expect(result.events.map((event) => event.date)).toEqual(["09/12/2026 09:35:12", "10.12.2026 14:35"]);
    expect(result.events[0]!.statusId).toBe("KB");
  });

  it("takip servisinin kimlik doğrulama reddini 'henüz görünmüyor' sanmaz", async () => {
    const denied = trackingResponse(`<x:sonucAciklama>Kullanıcı adı veya şifre hatalı</x:sonucAciklama><x:sonucKodu>-1</x:sonucKodu>`);
    const client = makeClient(vi.fn(async () => new Response(denied, { status: 200 })) as typeof fetch);
    await expect(client.trackByReference("GST1")).rejects.toMatchObject({ code: "PTT_AUTH_FAILED" });

    const notFound = trackingResponse(`<x:sonucAciklama>Gönderi bulunamadı</x:sonucAciklama><x:sonucKodu>-1</x:sonucKodu>`);
    const other = makeClient(vi.fn(async () => new Response(notFound, { status: 200 })) as typeof fetch);
    await expect(other.trackByReference("GST1")).resolves.toMatchObject({ found: false, barcode: null });
  });

  it("kabul öncesi hatalı kaydı resmi referansVeriSil sözleşmesiyle silebilir", async () => {
    const deleteXml = `<soap:Envelope xmlns:soap="http://www.w3.org/2003/05/soap-envelope"><soap:Body><ns:referansVeriSilResponse xmlns:ns="http://kabul.ptt.gov.tr"><ns:return><x:aciklama xmlns:x="http://kabul.ptt.gov.tr/xsd">Silindi</x:aciklama><x:hataKodu xmlns:x="http://kabul.ptt.gov.tr/xsd">1</x:hataKodu></ns:return></ns:referansVeriSilResponse></soap:Body></soap:Envelope>`;
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = String(init?.body);
      expect(init?.headers).toMatchObject({ "content-type": 'application/soap+xml; charset=UTF-8; action="urn:referansVeriSil"' });
      expect(body).toContain("<svc:referansVeriSil>");
      expect(body).toContain("<xsd:dosyaAdi>GS1_TEST</xsd:dosyaAdi>");
      expect(body).toContain("<xsd:referansNo>GST1</xsd:referansNo>");
      return new Response(deleteXml, { status: 200 });
    }) as typeof fetch;
    await expect(makeClient(fetchMock).deleteByReference("GS1_TEST", "GST1"))
      .resolves.toEqual({ code: 1, description: "Silindi", deleted: true });
  });

  const deleteResponse = (code: string, description: string) => `<soap:Envelope xmlns:soap="http://www.w3.org/2003/05/soap-envelope"><soap:Body><ns:referansVeriSilResponse xmlns:ns="http://kabul.ptt.gov.tr"><ns:return><x:aciklama xmlns:x="http://kabul.ptt.gov.tr/xsd">${description}</x:aciklama><x:hataKodu xmlns:x="http://kabul.ptt.gov.tr/xsd">${code}</x:hataKodu></ns:return></ns:referansVeriSilResponse></soap:Body></soap:Envelope>`;

  it("referansVeriSil hatasını başarı saymaz", async () => {
    const client = makeClient(vi.fn(async () => new Response(deleteResponse("42", "Kabul edilmiş gönderi silinemez"), { status: 200 })) as typeof fetch);
    await expect(client.deleteByReference("GS1_TEST", "GST1"))
      .rejects.toMatchObject({ code: "PTT_DELETE_42", unknownOutcome: false });
  });

  it("referansVeriSil 'kayıt bulunamadı' yanıtını silinecek kayıt yok olarak döndürür", async () => {
    const client = makeClient(vi.fn(async () => new Response(deleteResponse("0", "Silinecek KAYIT BULUNAMADI"), { status: 200 })) as typeof fetch);
    await expect(client.deleteByReference("GS1_TEST", "GST1"))
      .resolves.toEqual({ code: 0, description: "Silinecek KAYIT BULUNAMADI", deleted: false });
  });

  it("referansVeriSil zaman aşımını ve yetki reddini kesin silme saymaz", async () => {
    const timeout = makeClient(vi.fn(async () => { throw Object.assign(new Error("aborted"), { name: "AbortError" }); }) as typeof fetch);
    await expect(timeout.deleteByReference("GS1_TEST", "GST1")).rejects.toMatchObject({ code: "PTT_TIMEOUT", unknownOutcome: true });
    const denied = makeClient(vi.fn(async () => new Response(deleteResponse("-1", "Yetkiniz bulunmamaktadır"), { status: 200 })) as typeof fetch);
    await expect(denied.deleteByReference("GS1_TEST", "GST1")).rejects.toMatchObject({ code: "PTT_AUTH_FAILED" });
  });

});
