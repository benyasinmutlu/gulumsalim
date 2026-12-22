"use client";

import { useState, type FormEvent } from "react";
import { mutateJson } from "@/lib/client-api";
import ConsentModal from "@/components/consent-modal";
import ConsentDocumentCard from "@/components/consent-document-card";
import { formErrorMessage, slugify, slugifyDraft } from "../vendor-form-helpers";

const VENDOR_CONSENT_SLUGS = ["satici-uyelik-sozlesmesi", "satici-komisyon-politikasi", "yasakli-urunler-politikasi", "kvkk"];

// API ile aynı kural (bkz. checkout.schemas.ts turkishPhoneSchema): cep ya da
// sabit hat, +90/0 önekli veya öneksiz; boşluk, tire, nokta, parantez serbest.
const PHONE_ERROR = "Geçerli bir telefon numarası girin (ör. 0532 123 45 67 veya 0212 123 45 67)";
function isValidTurkishPhone(value: string) {
  return /^(?:\+?90|0)?[2-58]\d{9}$/.test(value.trim().replace(/[\s\-().]/g, ""));
}

export default function VendorRegisterForm() {
  const [storeName, setStoreName] = useState("");
  const [storeSlug, setStoreSlug] = useState("");
  const [slugTouched, setSlugTouched] = useState(false);
  const [fullName, setFullName] = useState("");
  const [phone, setPhone] = useState("");
  const [email, setEmail] = useState("");
  const [step, setStep] = useState(1);
  const [show, setShow] = useState(false);
  const [password, setPassword] = useState("");
  const [passwordConfirm, setPasswordConfirm] = useState("");
  const [taxId, setTaxId] = useState("");
  const [legalAddress, setLegalAddress] = useState("");
  const [consentAccepted, setConsentAccepted] = useState(false);
  const [consentModalOpen, setConsentModalOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [sent, setSent] = useState(false);

  function handleStoreNameChange(value: string) {
    setStoreName(value);
    if (!slugTouched) setStoreSlug(slugify(value));
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (loading) return;
    if (step === 1) {
      if (storeName.trim().length < 2 || slugify(storeSlug).length < 2) {
        setError("Mağaza adı ve adresi en az iki karakter olmalı.");
        return;
      }
      if (!isValidTurkishPhone(phone)) {
        setError(PHONE_ERROR);
        return;
      }
      setError(null);
      setStep(2);
      requestAnimationFrame(() => document.getElementById("business-email")?.focus());
      return;
    }
    if (password !== passwordConfirm) {
      setError("Şifreler eşleşmiyor");
      return;
    }
    if (!consentAccepted) {
      setError("Devam etmek için satıcı belgelerini kabul etmelisiniz");
      return;
    }
    // bkz. mağaza UI denetimi VU-14/VU-20: adres yazarken sondaki tire
    // korunur, gönderirken normalize edilir; alan adını söyleyen Türkçe ön
    // kontrol API'nin İngilizce Zod mesajlarının önüne geçer.
    const normalizedSlug = slugify(storeSlug);
    setStoreSlug(normalizedSlug);
    if (storeName.trim().length < 2) {
      setError("Mağaza adı en az 2 karakter olmalıdır");
      return;
    }
    if (normalizedSlug.length < 2) {
      setError("Mağaza adresi en az 2 karakter olmalı; yalnızca küçük harf, rakam ve tire kullanın");
      return;
    }
    if (fullName.trim().length < 2) {
      setError("Ad soyad en az 2 karakter olmalıdır");
      return;
    }
    if (!isValidTurkishPhone(phone)) {
      setError(PHONE_ERROR);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      await mutateJson<{ email: string; verificationRequired: boolean }>("/vendor/auth/register", "POST", {
        storeName,
        storeSlug: normalizedSlug,
        fullName,
        phone: phone.trim(),
        email,
        password,
        taxId,
        legalAddress,
        consentAccepted,
      });
      // bkz. kullanıcı isteği: e-posta doğrulaması zorunlu - kayıt artık
      // otomatik giriş yapmıyor.
      setSent(true);
    } catch (err) {
      setError(formErrorMessage(err, "Kayıt başarısız oldu"));
    } finally {
      setLoading(false);
    }
  }

  if (sent) {
    return (
      <div className="ga-alert" style={{ background: "var(--color-success-bg)", color: "var(--color-success)" }}>
        <i className="fas fa-envelope-circle-check" /> <strong>{email}</strong> adresine bir doğrulama bağlantısı gönderdik. Satıcı
        panelinize giriş yapabilmek için gelen kutunuzdaki (ve spam klasörünüzdeki) bağlantıya tıklayın. Ayrıca başvurunuz admin onayı
        bekliyor olacak.
      </div>
    );
  }

  return (
    <form onSubmit={handleSubmit}>
      {error && (
        <div className="ga-alert" role="alert">
          <i className="fas fa-exclamation-circle" /> {error}
        </div>
      )}

      <p aria-live="polite" className="business-step">Adım {step}/2 · {step === 1 ? "Mağaza ve iletişim" : "Güvenlik ve yasal bilgiler"}</p>
      {step === 1 ? <>
      <div className="ga-fg">
        <label htmlFor="business-storeName">
          Mağaza Adı <span className="req">*</span>
        </label>
        <div className="ga-input-wrap">
          <input id="business-storeName" autoComplete="organization"  className="ga-input" required value={storeName} onChange={(e) => handleStoreNameChange(e.target.value)} />
        </div>
      </div>
      <div className="ga-fg">
        <label htmlFor="business-storeSlug">
          Mağaza Adresi (/{storeSlug || "magaza-adiniz"}) <span className="req">*</span>
        </label>
        <div className="ga-input-wrap">
          <input id="business-storeSlug" autoComplete="off"
            className="ga-input"
            required
            value={storeSlug}
            onChange={(e) => {
              setSlugTouched(true);
              setStoreSlug(slugifyDraft(e.target.value));
            }}
            onBlur={() => setStoreSlug((current) => slugify(current))}
          />
        </div>
      </div>

      <div className="ga-section-title">Kişisel Bilgiler</div>
      <div className="ga-row2">
        <div className="ga-fg">
          <label htmlFor="business-fullName">
            Ad Soyad <span className="req">*</span>
          </label>
          <div className="ga-input-wrap">
            <input id="business-fullName" autoComplete="name"  className="ga-input" required value={fullName} onChange={(e) => setFullName(e.target.value)} />
          </div>
        </div>
        <div className="ga-fg">
          <label htmlFor="business-phone">
            Telefon <span className="req">*</span>
          </label>
          <div className="ga-input-wrap">
            <input id="business-phone" autoComplete="tel" className="ga-input" type="tel" inputMode="tel" required maxLength={25} placeholder="0532 123 45 67" value={phone} onChange={(e) => setPhone(e.target.value)} />
          </div>
        </div>
      </div>

      <button key="next" type="submit" className="ga-submit">Devam et</button>
      </> : <>
      <button type="button" className="business-back" disabled={loading} onClick={() => { setError(null); setStep(1); }}>Mağaza bilgilerini düzenle</button>
      <div className="ga-section-title">Hesap Güvenliği</div>
      <div className="ga-fg">
        <label htmlFor="business-email">
          E-posta Adresi <span className="req">*</span>
        </label>
        <div className="ga-input-wrap">
          <i className="fas fa-envelope ga-ic" />
          <input id="business-email" autoComplete="email"  className="ga-input" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
        </div>
      </div>
      <div className="ga-row2">
        <div className="ga-fg">
          <label htmlFor="business-password">
            Şifre <span className="req">*</span>
          </label>
          <div className="ga-input-wrap">
            <input id="business-password"
              className="ga-input"
              type={show ? "text" : "password"} autoComplete="new-password"
              required
              minLength={8}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </div>
        </div>
        <div className="ga-fg">
          <label htmlFor="business-passwordConfirm">
            Şifre Tekrar <span className="req">*</span>
          </label>
          <div className="ga-input-wrap">
            <input id="business-passwordConfirm"
              className="ga-input"
              type={show ? "text" : "password"} autoComplete="new-password"
              required
              value={passwordConfirm}
              onChange={(e) => setPasswordConfirm(e.target.value)}
            />
          </div>
        </div>
      </div>

      <label className="business-reveal"><input type="checkbox" checked={show} onChange={e => setShow(e.target.checked)} /> Şifreleri göster · En az 8 karakter</label>
      <div className="ga-section-title">Yasal Bilgiler</div>
      <div className="ga-fg">
        <label htmlFor="business-taxId">
          Vergi No / MERSİS No / TCKN <span className="req">*</span>
        </label>
        <div className="ga-input-wrap">
          <input id="business-taxId" autoComplete="off"  className="ga-input" required value={taxId} onChange={(e) => setTaxId(e.target.value)} />
        </div>
      </div>
      <div className="ga-fg">
        <label htmlFor="business-legalAddress">
          Adres <span className="req">*</span>
        </label>
        <div className="ga-input-wrap">
          <input id="business-legalAddress" autoComplete="street-address"  className="ga-input" required value={legalAddress} onChange={(e) => setLegalAddress(e.target.value)} />
        </div>
      </div>

      <div style={{ margin: "18px 0 14px" }}>
        <ConsentDocumentCard
          label="Satıcı Sözleşmesi, Komisyon Politikası, Yasaklı Ürünler Politikası ve KVKK"
          accepted={consentAccepted}
          onOpen={() => setConsentModalOpen(true)}
        />
      </div>
      <ConsentModal
        open={consentModalOpen}
        onClose={() => setConsentModalOpen(false)}
        onAccept={() => setConsentAccepted(true)}
        title="Satıcı Belgeleri"
        slugs={VENDOR_CONSENT_SLUGS}
      />

      <button className="ga-submit" type="submit" disabled={loading}>
        {loading ? "Gönderiliyor..." : "Başvuruyu Gönder"}
      </button>
      </>}
    </form>
  );
}
