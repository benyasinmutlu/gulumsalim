"use client";

import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { ClientApiError, mutateJson } from "@/lib/client-api";
import type { CustomerAddress, CustomerProfile } from "@/lib/types";
import Modal from "@/components/modal";
import IyzicoCheckoutForm from "./iyzico-checkout-form";

interface CheckoutResult {
  orderNumber: string;
  checkoutFormContent: string;
  paymentPageUrl?: string;
}

interface ContractPreviewResult {
  html: string;
  contractAcceptanceToken: string;
}

interface SelectedLine {
  productId: number;
  variantId?: number;
}

// bkz. satın alma denetimi PF-3: idempotency anahtarı yalnız React ref'inde
// tutuluyordu; F5/geri ile kayboluyor, ikinci deneme yeni sipariş + yeni
// stok rezervasyonu açıyordu (stok-1 ürün kendi rezervasyonuyla sepetten
// düşüyordu). Anahtar ve sözleşme kabul token'ı, sepet + form bilgilerinin
// SHA-256 özetiyle anahtarlanıp sessionStorage'da tutulur (kişisel verinin
// kendisi saklanmaz). Aynı bilgilerle tekrar denenince aynı anahtar gider;
// sunucu kayıtlı iyzico formunu döndürür. Süre, sözleşme token'ı ve iyzico
// form ömrüyle (~30 dk) sınırlı.
const ATTEMPT_STORAGE_PREFIX = "gs-checkout-attempt:";
const ATTEMPT_TTL_MS = 30 * 60 * 1000;

interface StoredAttempt {
  idempotencyKey: string;
  contractAcceptanceToken: string | null;
  savedAt: number;
}

async function payloadDigest(value: unknown): Promise<string | null> {
  if (typeof crypto === "undefined" || !crypto.subtle) return null;
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(value)));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function readAttempt(digest: string): StoredAttempt | null {
  try {
    const raw = window.sessionStorage.getItem(ATTEMPT_STORAGE_PREFIX + digest);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredAttempt>;
    if (typeof parsed.idempotencyKey !== "string" || typeof parsed.savedAt !== "number" || Date.now() - parsed.savedAt > ATTEMPT_TTL_MS) {
      window.sessionStorage.removeItem(ATTEMPT_STORAGE_PREFIX + digest);
      return null;
    }
    return { idempotencyKey: parsed.idempotencyKey, contractAcceptanceToken: parsed.contractAcceptanceToken ?? null, savedAt: parsed.savedAt };
  } catch {
    return null;
  }
}

function saveAttempt(digest: string, attempt: StoredAttempt) {
  try {
    window.sessionStorage.setItem(ATTEMPT_STORAGE_PREFIX + digest, JSON.stringify(attempt));
  } catch {
    // Gizli sekme/kota: kalıcılık olmadan devam (eski davranış).
  }
}

function clearAttempt(digest: string) {
  try {
    window.sessionStorage.removeItem(ATTEMPT_STORAGE_PREFIX + digest);
  } catch {
    // yok say
  }
}

// Yalnız gerçekten YENİ bir deneme gerektiren kesin 4xx cevaplarında anahtar
// sıfırlanır. 5xx/ağ hatası/nginx 504'te sipariş oluşmuş olabilir; aynı
// anahtarla tekrar, yeni sipariş açmadan aynı formu döndürür.
function needsNewAttempt(err: unknown): boolean {
  if (!(err instanceof ClientApiError)) return false;
  if (err.status < 400 || err.status >= 500) return false;
  if (err.status === 429) return false;
  return err.code !== "checkout_in_progress";
}

// bkz. satın alma denetimi PF-16: sunucudaki sınırlarla aynı.
const FIELD_LIMITS = { fullName: 100, city: 50, district: 50, addressLine: 300, orderNote: 500, email: 254 } as const;

// bkz. kullanıcı isteği: "adresi kayıtlı ise teslimat bilgileri kısmı
// direkt dolu olarak gelsin" - form yine tamamen düzenlenebilir kalır,
// sadece varsayılan değerler kayıtlı adresten gelir.
export default function CheckoutForm({
  nonce,
  isGuest,
  defaultAddress, profile, addresses,
  selectedLines,
  cartSignature,
}: {
  nonce?: string;
  isGuest: boolean;
  profile: CustomerProfile | null;
  addresses: CustomerAddress[] | null;
  defaultAddress?: CustomerAddress | null;
  // bkz. sepet/page.tsx checkbox seçimi - verilirse sadece bu kalemler
  // ödenir, sepetteki diğer kalemler dokunulmadan kalır (bkz.
  // checkout.routes.ts filterCartBySelection).
  selectedLines?: SelectedLine[];
  // Ödenecek satırların "ürün:varyant:adet" özeti - kayıtlı deneme anahtarı
  // sepet değişince eşleşmesin diye (PF-3).
  cartSignature: string;
}) {
  const [email, setEmail] = useState("");
  const [fullName, setFullName] = useState(defaultAddress?.fullName || profile?.fullName || "");
  const [phone, setPhone] = useState(defaultAddress?.phone || profile?.phone || "");
  const [identityNumber, setIdentityNumber] = useState("");
  const [city, setCity] = useState(defaultAddress?.city ?? "");
  const [district, setDistrict] = useState(defaultAddress?.district ?? "");
  const [addressLine, setAddressLine] = useState(defaultAddress?.addressLine ?? "");
  const [zipCode, setZipCode] = useState(defaultAddress?.zipCode ?? "");
  const [saved, setSaved] = useState(addresses ?? []);
  const [selected, setSelected] = useState(defaultAddress?.id ?? 0);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState("");
  const [primary, setPrimary] = useState(defaultAddress?.isDefault ?? false);
  const [same, setSame] = useState(true);
  const [corporate, setCorporate] = useState(false);
  const [company, setCompany] = useState({ name: "", taxOffice: "", taxNumber: "" });
  const [bill, setBill] = useState({ fullName, phone, city, district, addressLine, zipCode });
  const billingAddress = useMemo(() => same && !corporate ? undefined : {
    ...(same ? { fullName, phone, city, district, addressLine, zipCode } : bill),
    company: corporate ? company : undefined,
  }, [same, corporate, company, bill, fullName, phone, city, district, addressLine, zipCode]);

  function choose(id: number) {
    const a = saved.find(row => row.id === id);
    setSelected(id); setPrimary(!!a?.isDefault); setNotice("");
    setFullName(a?.fullName || profile?.fullName || ""); setPhone(a?.phone || profile?.phone || "");
    setCity(a?.city ?? ""); setDistrict(a?.district ?? ""); setAddressLine(a?.addressLine ?? ""); setZipCode(a?.zipCode ?? "");
  }

  async function saveAddress() {
    if (saving) return;
    setSaving(true);
    try {
      const a = await mutateJson<CustomerAddress>(selected ? "/addresses/"+selected : "/addresses", selected ? "PATCH" : "POST",
        { fullName, phone, city, district, addressLine, zipCode, isDefault: primary });
      setSaved(rows => [a, ...rows.filter(row => row.id !== a.id).map(row => a.isDefault ? {...row, isDefault:false} : row)]);
      setSelected(a.id); setPrimary(a.isDefault); setNotice("Adres kaydedildi.");
    } catch { setNotice("Adres kaydedilemedi. Ad, telefon, il, ilçe, açık adres ve posta kodunu kontrol edin."); }
    finally { setSaving(false); }
  }
  const [orderNote, setOrderNote] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<CheckoutResult | null>(null);
  const idempotencyKeyRef = useRef<string | null>(null);
  const [storedAttempt, setStoredAttempt] = useState<{ digest: string; attempt: StoredAttempt } | null>(null);

  // Ödeme öncesi Mesafeli Satış Sözleşmesi + Ön Bilgilendirme Formu'nun
  // GERÇEK sipariş bilgileriyle doldurulmuş önizlemesi (bkz. contract-
  // template.ts, POST /checkout/contract-preview). Onay kutusu, önizleme en
  // az bir kez açılıp gösterilmeden aktif olmaz - müşteri gerçekten görmeden
  // tikleyemez.
  const [contractHtml, setContractHtml] = useState<string | null>(null);
  const [contractAcceptanceToken, setContractAcceptanceToken] = useState<string | null>(null);
  const [contractModalOpen, setContractModalOpen] = useState(false);
  const [contractLoading, setContractLoading] = useState(false);
  const [contractError, setContractError] = useState<string | null>(null);
  const [contractAccepted, setContractAccepted] = useState(false);

  async function handlePreviewContract() {
    setContractLoading(true);
    setContractError(null);
    try {
      const data = await mutateJson<ContractPreviewResult>("/checkout/contract-preview", "POST", {
        shippingAddress: { fullName, phone, city, district, addressLine, zipCode: zipCode || undefined },
        identityNumber,
        email: isGuest ? email : undefined,
        selectedLines,
      });
      setContractHtml(data.html);
      setContractAcceptanceToken(data.contractAcceptanceToken);
      setContractModalOpen(true);
    } catch (err) {
      setContractError(err instanceof ClientApiError ? err.message : "Sözleşme önizlemesi alınamadı");
    } finally {
      setContractLoading(false);
    }
  }

  // Kayıtlı deneme anahtarını seçen özetin girdisi (token ve onay hariç).
  const attemptInput = useMemo(
    () => ({
      cartSignature, billingAddress,
      selectedLines: selectedLines ?? null,
      shippingAddress: { fullName, phone, city, district, addressLine, zipCode: zipCode || undefined },
      identityNumber,
      email: isGuest ? email.trim().toLowerCase() : null,
      orderNote: orderNote.trim() || null,
    }),
    [cartSignature, billingAddress, selectedLines, fullName, phone, city, district, addressLine, zipCode, identityNumber, isGuest, email, orderNote],
  );

  // Form bilgileri daha önce başlatılmış bir denemeyle birebir aynıysa
  // (ör. sayfa yenilendi) "Ödemeye Devam Et" gösterilir.
  useEffect(() => {
    let cancelled = false;
    payloadDigest(attemptInput)
      .then((digest) => {
        if (cancelled) return;
        const attempt = digest ? readAttempt(digest) : null;
        setStoredAttempt(digest && attempt?.contractAcceptanceToken ? { digest, attempt } : null);
      })
      .catch(() => {
        if (!cancelled) setStoredAttempt(null);
      });
    return () => {
      cancelled = true;
    };
  }, [attemptInput]);

  // Önizlemeden sonra sözleşmeye giren herhangi bir bilgi değişirse eski
  // onay artık geçerli değildir. Sunucu token'ı da aynı alanlara bağlıdır;
  // bu sıfırlama kullanıcıya durumu ödeme anından önce açıkça gösterir.
  useEffect(() => {
    setContractAccepted(false);
    setContractHtml(null);
    setContractAcceptanceToken(null);
    idempotencyKeyRef.current = null;
  }, [email, fullName, phone, identityNumber, city, district, addressLine, zipCode, selectedLines]);

  // resume: aynı bilgilerle daha önce kabul edilmiş sözleşme ve anahtarla
  // devam (sunucu aynı siparişin kayıtlı formunu döndürür, yeni sipariş
  // açılmaz). Sözleşme önizlemesi kendi rezervasyonumuz yüzünden artık
  // hesaplanamıyor olabilir; kabul zaten o siparişte kayıtlıdır.
  async function submitCheckout(resume: boolean) {
    setLoading(true);
    setError(null);
    let digest: string | null = null;
    try {
      digest = await payloadDigest(attemptInput).catch(() => null);
      const stored = digest ? readAttempt(digest) : null;
      // Anahtar, form + sepet özetine bağlıdır: aynı bilgiler → aynı anahtar
      // (yenileme/ağ hatası sonrası tekrar), bir alan değişince yeni anahtar.
      // Özet hesaplanamazsa (eski tarayıcı) ref'teki anahtar kullanılır.
      const idempotencyKey = stored?.idempotencyKey ?? (digest ? null : idempotencyKeyRef.current) ?? crypto.randomUUID();
      idempotencyKeyRef.current = idempotencyKey;
      const token = resume ? stored?.contractAcceptanceToken ?? null : contractAcceptanceToken;
      if (digest) saveAttempt(digest, { idempotencyKey, contractAcceptanceToken: token, savedAt: stored?.savedAt ?? Date.now() });
      const data = await mutateJson<CheckoutResult>("/checkout", "POST", {
        shippingAddress: { fullName, phone, city, district, addressLine, zipCode: zipCode || undefined },
        identityNumber,
        email: isGuest ? email : undefined,
        billingAddress,
        orderNote: orderNote || undefined,
        contractAccepted: resume ? true : contractAccepted,
        contractAcceptanceToken: token,
        selectedLines,
      }, { "Idempotency-Key": idempotencyKey });
      setResult(data);
    } catch (err) {
      setError(err instanceof ClientApiError ? err.message : "Ödeme başlatılamadı. Bağlantınızı kontrol edip aynı bilgilerle tekrar deneyin; yeni sipariş oluşturulmaz.");
      if (needsNewAttempt(err)) {
        idempotencyKeyRef.current = null;
        if (digest) clearAttempt(digest);
        setStoredAttempt(null);
      }
    } finally {
      setLoading(false);
    }
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    await submitCheckout(false);
  }

  if (result) {
    return (
      <div className="form-card">
        <p style={{ marginBottom: "1rem" }}>
          Sipariş No: <strong>{result.orderNumber}</strong> — ödemeyi tamamlamak için aşağıdaki formu kullanın.
        </p>
        <IyzicoCheckoutForm orderNumber={result.orderNumber} paymentPageUrl={result.paymentPageUrl} content={result.checkoutFormContent} nonce={nonce} />
      </div>
    );
  }

  return (
    <form className="form-card" onSubmit={handleSubmit}>
      <h3>1. Teslimat bilgileri</h3>
      {profile && <div className="payment-address">
        <p>{profile.fullName} · {profile.email}</p>
        {!addresses ? <p role="alert">Adresler yüklenemedi. <button type="button" onClick={() => location.reload()}>Tekrar dene</button></p> :
        <label>Kayıtlı adresler
          <select className="form-control" value={selected} onChange={e => choose(Number(e.target.value))}>
            {saved.map(a => <option value={a.id} key={a.id}>{a.isDefault ? "Varsayılan · " : ""}{a.district} / {a.city} · {a.addressLine}</option>)}
            <option value={0}>Yeni adres ekle</option>
          </select>
        </label>}
      </div>}
      {isGuest && (
        <div className="form-group">
          <label>E-posta</label>
          <input
            className="form-control"
            type="email"
            required
            maxLength={FIELD_LIMITS.email}
            autoComplete="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="Sipariş takibi için gerekli"
          />
        </div>
      )}
      {storedAttempt && (
        <div className="cart-stock-notice">
          <p>
            <i className="fas fa-clock" /> Bu bilgilerle başlatılmış ve henüz tamamlanmamış bir ödemeniz var. Yeni sipariş
            oluşturmadan aynı ödemeye devam edebilirsiniz.
          </p>
          <button type="button" className="btn btn-primary btn-sm" disabled={loading} onClick={() => submitCheckout(true)}>
            Ödemeye Devam Et
          </button>
        </div>
      )}
      <div className="form-group">
        <label>Ad Soyad</label>
        <input
          className="form-control"
          required
          maxLength={FIELD_LIMITS.fullName}
          autoComplete="name"
          value={fullName}
          onChange={(e) => setFullName(e.target.value)}
        />
      </div>
      <div className="form-group">
        <label>Telefon</label>
        <input
          className="form-control"
          required
          type="tel"
          inputMode="tel"
          autoComplete="tel"
          maxLength={20}
          value={phone}
          onChange={(e) => setPhone(e.target.value)}
          placeholder="05XX XXX XX XX"
          title="Türkiye cep telefonu: 05XX XXX XX XX (+90 ile de yazabilirsiniz)"
        />
      </div>
      <div className="form-group">
        <label htmlFor="checkout-identity">T.C. Kimlik / Pasaport No</label>
        <input
          id="checkout-identity"
          className="form-control"
          type="text"
          required
          minLength={5}
          maxLength={30}
          autoComplete="off"
          value={identityNumber}
          onChange={(event) => setIdentityNumber(event.target.value.replace(/[^A-Za-z0-9]/g, ""))}
          aria-describedby="checkout-identity-help"
        />
        <small id="checkout-identity-help" className="form-help">
          Ödeme kuruluşunun zorunlu alıcı doğrulaması için kullanılır; hesabınızda veya sipariş kaydında saklanmaz.
        </small>
      </div>
      <div className="form-row">
        <div className="form-group">
          <label>Şehir</label>
          <input className="form-control" required maxLength={FIELD_LIMITS.city} value={city} onChange={(e) => setCity(e.target.value)} />
        </div>
        <div className="form-group">
          <label>İlçe</label>
          <input className="form-control" required maxLength={FIELD_LIMITS.district} value={district} onChange={(e) => setDistrict(e.target.value)} />
        </div>
      </div>
      <div className="form-row">
        <div className="form-group">
          <label>Mahalle ve açık adres</label>
          <textarea
            className="form-control"
            required
            maxLength={FIELD_LIMITS.addressLine}
            value={addressLine}
            onChange={(e) => setAddressLine(e.target.value)}
          />
        </div>
        <div className="form-group">
          <label>Posta Kodu</label>
          <input
            className="form-control"
            inputMode="numeric"
            maxLength={5}
            pattern="[0-9]{5}"
            title="5 haneli posta kodu"
            value={zipCode}
            onChange={(e) => setZipCode(e.target.value.replace(/\D/g, ""))}
            placeholder="Opsiyonel"
          />
        </div>
      </div>
      {profile && addresses && <div className="payment-address">
        <label><input type="checkbox" checked={primary} onChange={e=>setPrimary(e.target.checked)} /> Varsayılan adresim olsun</label>
        <button type="button" className="btn btn-secondary" onClick={saveAddress} disabled={saving}>{saving ? "Kaydediliyor…" : selected ? "Adresi güncelle" : "Adresi kaydet"}</button>
        <span role="status">{notice}</span>
      </div>}
      <h3>2. Fatura bilgileri</h3>
      <div className="payment-address">
        <label><input type="checkbox" checked={same} onChange={e=>setSame(e.target.checked)}/> Fatura adresim teslimat adresimle aynı</label>
        {!same && <>
          {saved.length > 0 && <select aria-label="Fatura adresi seç" className="form-control" defaultValue="" onChange={e=>{
            const a=saved.find(row=>row.id===Number(e.target.value));
            if(a)setBill({fullName:a.fullName,phone:a.phone,city:a.city,district:a.district,addressLine:a.addressLine,zipCode:a.zipCode??""});
          }}><option value="">Kayıtlı adresten doldur</option>{saved.map(a=><option key={a.id} value={a.id}>{a.district} · {a.addressLine}</option>)}</select>}
          {([["fullName","Ad soyad"],["phone","Telefon"],["city","İl"],["district","İlçe"],["addressLine","Mahalle ve açık adres"],["zipCode","Posta kodu (isteğe bağlı)"]] as const).map(([k,text])=>
            <label key={k}>{text}<input className="form-control" required={k!=="zipCode"} type={k==="phone"?"tel":"text"} pattern={k==="zipCode"?"[0-9]{5}":undefined} value={bill[k]} onChange={e=>setBill({...bill,[k]:e.target.value})}/></label>)}
        </>}
        <label>Fatura türü<select className="form-control" value={Number(corporate)} onChange={e=>setCorporate(e.target.value==="1")}><option value="0">Bireysel</option><option value="1">Kurumsal</option></select></label>
        {corporate && ([["name","Şirket unvanı"],["taxOffice","Vergi dairesi"],["taxNumber","Vergi numarası"]] as const).map(([k,text])=>
          <label key={k}>{text}<input required minLength={2} className="form-control" pattern={k==="taxNumber"?"[0-9]{10,11}":undefined} value={company[k]} onChange={e=>setCompany({...company,[k]:e.target.value})}/></label>)}
      </div>
      <h3>3. Kargo bilgileri</h3>
      <div className="form-group">
        <label>Sipariş Notu</label>
        <textarea
          className="form-control"
          maxLength={FIELD_LIMITS.orderNote}
          value={orderNote}
          onChange={(e) => setOrderNote(e.target.value)}
          placeholder="Kargo/teslimat ile ilgili notunuz (opsiyonel)"
        />
      </div>
      <div className="form-group">
        <h3>4. Güvenli ödeme</h3>
        <button type="button" className="btn btn-secondary" onClick={handlePreviewContract} disabled={contractLoading}>
          {contractLoading ? "Hazırlanıyor..." : "Mesafeli Satış Sözleşmesi'ni Görüntüle"}
        </button>
        {contractError && <p className="error-text">{contractError}</p>}
      </div>

      <label className="ga-consent">
        <input
          type="checkbox"
          required
          disabled={!contractHtml || !contractAcceptanceToken}
          checked={contractAccepted}
          onChange={(e) => setContractAccepted(e.target.checked)}
        />
        {"Mesafeli Satış Sözleşmesi'ni ve Ön Bilgilendirme Formu'nu (yukarıdaki \"Görüntüle\" ile) okudum, onaylıyorum."}
      </label>

      {error && <p className="error-text">{error}</p>}
      <button className="btn btn-primary btn-block" type="submit" disabled={loading || !contractAccepted}>
        {loading ? "Yönlendiriliyor..." : "Ödemeye Geç"}
      </button>

      <Modal open={contractModalOpen} onClose={() => setContractModalOpen(false)} title="Mesafeli Satış Sözleşmesi">
        {contractHtml && <div dangerouslySetInnerHTML={{ __html: contractHtml }} />}
      </Modal>
    </form>
  );
}
