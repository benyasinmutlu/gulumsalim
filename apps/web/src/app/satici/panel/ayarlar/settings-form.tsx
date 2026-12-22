"use client";


import Link from "next/link";
import { useEffect, useState, type FormEvent } from "react";
import { fetchJson, mutateJson } from "@/lib/client-api";
import type { VendorProfile } from "@/lib/types";
import { handleVendorApiError, LEGAL_IDENTITY_LOCKED_NOTE } from "@/app/satici/vendor-form-helpers";
import CloseAccountButton from "./close-account-button";

// bkz. mağaza UI denetimi VU-14: API'nin İngilizce Zod mesajları yerine alan
// adını söyleyen Türkçe ön kontrol (sınırlar vendor-auth.schemas.ts ile aynı).
function shippingValidationError(fields: { name: string; phone: string; city: string; district: string; address: string }): string | null {
  if (fields.name.trim().length < 2) return "Yetkili ad soyad en az 2 karakter olmalıdır.";
  if (fields.phone.trim().length < 10) return "Telefon numarası en az 10 karakter olmalıdır.";
  if (fields.city.trim().length < 2) return "İl en az 2 karakter olmalıdır.";
  if (fields.district.trim().length < 2) return "İlçe en az 2 karakter olmalıdır.";
  if (fields.address.trim().length < 5) return "Açık adres en az 5 karakter olmalıdır.";
  return null;
}

export default function SettingsForm() {
  const [vendor, setVendor] = useState<VendorProfile | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [phone, setPhone] = useState("");
  const [bankName, setBankName] = useState("");
  const [bankIban, setBankIban] = useState("");
  const [bankAccountHolder, setBankAccountHolder] = useState("");
  const [bankCurrentPassword, setBankCurrentPassword] = useState("");
  const [bankOwnershipConfirmed, setBankOwnershipConfirmed] = useState(false);
  const [bankEmailOtp, setBankEmailOtp] = useState("");
  const [otpSending, setOtpSending] = useState(false);
  const [otpInfo, setOtpInfo] = useState<{ type: "ok" | "err"; text: string } | null>(null);
  const [taxId, setTaxId] = useState("");
  const [legalAddress, setLegalAddress] = useState("");
  // Fatura kimliği (e-Fatura/e-Arşiv ve muhasebe cari kartı için).
  const [taxOffice, setTaxOffice] = useState("");
  const [legalCity, setLegalCity] = useState("");
  const [legalDistrict, setLegalDistrict] = useState("");
  const [savingBank, setSavingBank] = useState(false);
  const [bankMessage, setBankMessage] = useState<{ type: "ok" | "err"; text: string } | null>(null);

  // bkz. kargo/PTT denetim raporu Faz 1 (2026-09-10): legalAddress'ten AYRI
  // operasyonel kargo çıkış adresi - checkout adresinden bağımsızdır ve
  // PTT kabul kaydındaki gönderici anlık görüntüsünün kaynağıdır.
  const [shippingContactName, setShippingContactName] = useState("");
  const [shippingContactPhone, setShippingContactPhone] = useState("");
  const [shippingCity, setShippingCity] = useState("");
  const [shippingDistrict, setShippingDistrict] = useState("");
  const [shippingAddressLine, setShippingAddressLine] = useState("");
  const [savingShipping, setSavingShipping] = useState(false);
  const [shippingMessage, setShippingMessage] = useState<{ type: "ok" | "err"; text: string } | null>(null);

  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [savingPassword, setSavingPassword] = useState(false);
  const [passwordMessage, setPasswordMessage] = useState<{ type: "ok" | "err"; text: string } | null>(null);

  // bkz. mağaza UI denetimi VU-5: yükleme hatasında sonsuz "Yükleniyor..."
  // yerine hata + "Tekrar Dene"; 401'de giriş sayfasına yönlendirilir.
  async function loadVendor() {
    setLoadError(null);
    try {
      const v = await fetchJson<VendorProfile>("/vendor/auth/me");
      setVendor(v);
      setPhone(v.phone ?? "");
      setBankName(v.bankName ?? "");
      setBankIban(v.bankIban ?? "");
      setBankAccountHolder(v.bankAccountHolder ?? "");
      setTaxId(v.taxId ?? "");
      setLegalAddress(v.legalAddress ?? "");
      setTaxOffice(v.taxOffice ?? "");
      setLegalCity(v.legalCity ?? "");
      setLegalDistrict(v.legalDistrict ?? "");
      setShippingContactName(v.shippingContactName ?? "");
      setShippingContactPhone(v.shippingContactPhone ?? "");
      setShippingCity(v.shippingCity ?? "");
      setShippingDistrict(v.shippingDistrict ?? "");
      setShippingAddressLine(v.shippingAddressLine ?? "");
    } catch (err) {
      setLoadError(handleVendorApiError(err, "Ayarlar yüklenemedi"));
    }
  }

  useEffect(() => {
    loadVendor();
  }, []);

  async function handleBankSubmit(e: FormEvent) {
    e.preventDefault();
    setSavingBank(true);
    setBankMessage(null);
    try {
      const updated = await mutateJson<VendorProfile>("/vendor/auth/me", "PATCH", {
        phone,
        bankName,
        bankIban,
        bankAccountHolder,
        taxId,
        legalAddress,
        taxOffice,
        legalCity,
        legalDistrict,
        ...(bankDetailsChanged
          ? usesEmailOtp
            ? { emailOtp: bankEmailOtp.trim(), bankOwnershipConfirmed }
            : { currentPassword: bankCurrentPassword, bankOwnershipConfirmed }
          : {}),
      });
      setVendor(updated);
      setBankMessage({ type: "ok", text: "Hesap bilgileri kaydedildi. Banka hesabı değiştiyse güvenlik için ödemeler 24 saat sonra açılır." });
      setBankCurrentPassword("");
      setBankEmailOtp("");
      setOtpInfo(null);
      setBankOwnershipConfirmed(false);
    } catch (err) {
      setBankMessage({ type: "err", text: handleVendorApiError(err, "Kaydedilemedi") });
    } finally {
      setSavingBank(false);
    }
  }

  // Google ile kayıtlı (şifresiz) bireysel satıcı: banka değişikliği kodu
  // bağlı müşteri e-postasına gönderilir.
  async function requestBankOtp() {
    setOtpSending(true);
    setOtpInfo(null);
    try {
      const res = await mutateJson<{ sent: boolean; sentTo: string }>("/vendor/auth/bank-otp", "POST", {});
      setOtpInfo({ type: "ok", text: `Doğrulama kodu ${res.sentTo} adresine gönderildi (10 dakika geçerli).` });
    } catch (err) {
      setOtpInfo({ type: "err", text: handleVendorApiError(err, "Kod gönderilemedi") });
    } finally {
      setOtpSending(false);
    }
  }

  async function handleShippingSubmit(e: FormEvent) {
    e.preventDefault();
    setShippingMessage(null);
    const invalid = shippingValidationError({
      name: shippingContactName,
      phone: shippingContactPhone,
      city: shippingCity,
      district: shippingDistrict,
      address: shippingAddressLine,
    });
    if (invalid) {
      setShippingMessage({ type: "err", text: invalid });
      return;
    }
    setSavingShipping(true);
    try {
      const updated = await mutateJson<VendorProfile>("/vendor/auth/me", "PATCH", {
        shippingContactName,
        shippingContactPhone,
        shippingCity,
        shippingDistrict,
        shippingAddressLine,
      });
      setVendor(updated);
      setShippingMessage({ type: "ok", text: "Kargo gönderim adresi kaydedildi." });
    } catch (err) {
      setShippingMessage({ type: "err", text: handleVendorApiError(err, "Kaydedilemedi") });
    } finally {
      setSavingShipping(false);
    }
  }

  async function handlePasswordSubmit(e: FormEvent) {
    e.preventDefault();
    setPasswordMessage(null);
    if (newPassword.length < 8) {
      setPasswordMessage({ type: "err", text: "Yeni şifre en az 8 karakter olmalı" });
      return;
    }
    if (newPassword !== confirmPassword) {
      setPasswordMessage({ type: "err", text: "Yeni şifreler eşleşmiyor" });
      return;
    }
    setSavingPassword(true);
    try {
      await mutateJson<VendorProfile>("/vendor/auth/me", "PATCH", { currentPassword, newPassword });
      setPasswordMessage({ type: "ok", text: "Şifreniz güncellendi" });
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
    } catch (err) {
      setPasswordMessage({ type: "err", text: handleVendorApiError(err, "Şifre güncellenemedi") });
    } finally {
      setSavingPassword(false);
    }
  }

  if (!vendor) {
    return (
      <div className="card">
        <div className="card-body">
          {loadError ? (
            <div className="alert alert-er" role="alert">
              <i className="fas fa-exclamation-circle" /> {loadError}
              <button type="button" className="btn btn-sec btn-sm" onClick={() => void loadVendor()} style={{ marginLeft: 12 }}>
                Tekrar Dene
              </button>
            </div>
          ) : (
            "Yükleniyor..."
          )}
        </div>
      </div>
    );
  }

  // bkz. mağaza UI denetimi VU-4: bireysel satıcı panele müşteri hesabıyla
  // girer; ayrı bir satıcı şifresi kullanmaz. Banka değişikliğinde istenen
  // şifre Gülüm Şalım müşteri hesabının şifresidir (API bunu kabul ediyor) ve
  // satıcı "Şifre Değiştir" kartı bireysel satıcıda gösterilmez.
  const isIndividual = vendor.vendorType === "individual";
  const lockedLegal = new Set(vendor.lockedLegalFields ?? []);
  const usesEmailOtp = vendor.bankChangeAuth === "email_otp";

  const bankDetailsChanged =
    bankName.trim() !== (vendor.bankName ?? "").trim()
    || bankIban.replace(/\s/g, "").toUpperCase() !== (vendor.bankIban ?? "").replace(/\s/g, "").toUpperCase()
    || bankAccountHolder.trim() !== (vendor.bankAccountHolder ?? "").trim();

  return (
    <div className="row2" style={{ alignItems: "start" }}>
      <div className="card">
        <div className="ch">
          <h3><i className="fas fa-wallet" style={{ color: "var(--pr)" }} /> Ödeme & İletişim</h3>
        </div>
        <div className="card-body">
          <form className="fc" onSubmit={handleBankSubmit}>
            {/* Bireysel satıcının satıcı e-postası "+ind" ekli iç adrestir (bkz.
                layout.tsx); müşteriye garip görünmemesi için gösterilmez. */}
            {!isIndividual && (
              <div className="fg">
                <label>E-Posta</label>
                <input className="fi" type="email" value={vendor.email} disabled />
              </div>
            )}
            <div className="fg">
              <label>Telefon</label>
              <input className="fi" value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="05xx xxx xx xx" />
            </div>
            <div className="fg">
              <label>Vergi Numarası / TC Kimlik No</label>
              <input className="fi" value={taxId} onChange={(e) => setTaxId(e.target.value)} placeholder="Fatura ve sözleşmelerde kullanılır" readOnly={lockedLegal.has("taxId")} aria-readonly={lockedLegal.has("taxId")} />
              {lockedLegal.has("taxId") && <small>{LEGAL_IDENTITY_LOCKED_NOTE}</small>}
            </div>
            <div className="fg">
              <label>Vergi Dairesi</label>
              <input className="fi" value={taxOffice} onChange={(e) => setTaxOffice(e.target.value)} placeholder="Vergi numarası ile kayıtlıysanız zorunlu (komisyon faturanız için)" readOnly={lockedLegal.has("taxOffice")} aria-readonly={lockedLegal.has("taxOffice")} />
              {lockedLegal.has("taxOffice") && <small>{LEGAL_IDENTITY_LOCKED_NOTE}</small>}
            </div>
            <div className="fg">
              <label>Adres</label>
              <textarea className="fi" rows={2} value={legalAddress} onChange={(e) => setLegalAddress(e.target.value)} placeholder="Fatura ve sözleşmelerde kullanılan yasal adresiniz" readOnly={lockedLegal.has("legalAddress")} aria-readonly={lockedLegal.has("legalAddress")} />
              {lockedLegal.has("legalAddress") && <small>{LEGAL_IDENTITY_LOCKED_NOTE}</small>}
            </div>
            <div className="fg">
              <label>Fatura İli</label>
              <input className="fi" value={legalCity} onChange={(e) => setLegalCity(e.target.value)} placeholder="Örn. İstanbul" readOnly={lockedLegal.has("legalCity")} aria-readonly={lockedLegal.has("legalCity")} />
              {lockedLegal.has("legalCity") && <small>{LEGAL_IDENTITY_LOCKED_NOTE}</small>}
            </div>
            <div className="fg">
              <label>Fatura İlçesi</label>
              <input className="fi" value={legalDistrict} onChange={(e) => setLegalDistrict(e.target.value)} placeholder="Örn. Kadıköy" readOnly={lockedLegal.has("legalDistrict")} aria-readonly={lockedLegal.has("legalDistrict")} />
              {lockedLegal.has("legalDistrict") && <small>{LEGAL_IDENTITY_LOCKED_NOTE}</small>}
            </div>
            <div className="fg">
              <label>Banka Adı</label>
              <input className="fi" value={bankName} onChange={(e) => setBankName(e.target.value)} />
            </div>
            <div className="fg">
              <label>IBAN</label>
              <input className="fi" value={bankIban} onChange={(e) => setBankIban(e.target.value)} placeholder="TR.." />
            </div>
            <div className="fg">
              <label>Hesap Sahibi</label>
              <input className="fi" value={bankAccountHolder} onChange={(e) => setBankAccountHolder(e.target.value)} />
            </div>
            {usesEmailOtp ? (
              <div className="fg">
                <label htmlFor="bank-email-otp">
                  E-posta Doğrulama Kodu <span className="req">*</span>
                </label>
                <div style={{ display: "flex", gap: 8 }}>
                  <input id="bank-email-otp" className="fi" inputMode="numeric" maxLength={6} pattern="\d{6}" required={bankDetailsChanged} value={bankEmailOtp} onChange={(e) => setBankEmailOtp(e.target.value.replace(/\D/g, ""))} autoComplete="one-time-code" />
                  <button type="button" className="btn" onClick={requestBankOtp} disabled={otpSending}>
                    {otpSending ? "Gönderiliyor..." : "Kod Gönder"}
                  </button>
                </div>
                <small>
                  Hesabınız Google ile açıldığı için şifre yerine e-posta adresinize gönderilen 6 haneli kod istenir.
                  {bankDetailsChanged ? " Banka hesabı değişikliği için yeniden doğrulama zorunludur." : ""}
                </small>
                {otpInfo && <small style={{ color: otpInfo.type === "ok" ? "var(--ok)" : "var(--er)" }}>{otpInfo.text}</small>}
              </div>
            ) : (
            <div className="fg">
              <label htmlFor="bank-current-password">
                {isIndividual ? "Gülüm Şalım Hesap Şifreniz" : "Mevcut Şifre"} <span className="req">*</span>
              </label>
              <input id="bank-current-password" className="fi" type="password" required={bankDetailsChanged} value={bankCurrentPassword} onChange={(e) => setBankCurrentPassword(e.target.value)} autoComplete="current-password" />
              <small>
                {isIndividual
                  ? "Siteye müşteri olarak giriş yaparken kullandığınız şifre. "
                  : ""}
                {bankDetailsChanged ? "Banka hesabı değişikliği için yeniden doğrulama zorunludur." : "Yalnız banka hesabını değiştirirken gereklidir."}
              </small>
            </div>
            )}
            <label className="ga-consent">
              <input type="checkbox" required={bankDetailsChanged} checked={bankOwnershipConfirmed} onChange={(e) => setBankOwnershipConfirmed(e.target.checked)} />
              Bu banka hesabının bana veya işletmeme ait olduğunu onaylıyorum.
            </label>
            {bankMessage && <p style={{ color: bankMessage.type === "ok" ? "var(--ok)" : "var(--er)", fontSize: "0.85rem" }}>{bankMessage.text}</p>}
            <div>
              <button className="btn btn-pr" type="submit" disabled={savingBank}>
                <i className="fas fa-save" /> {savingBank ? "Kaydediliyor..." : "Kaydet"}
              </button>
            </div>
          </form>
        </div>
      </div>

      <div className="card">
        <div className="ch">
          <h3><i className="fas fa-truck" style={{ color: "var(--pr)" }} /> Kargo Gönderim Adresi</h3>
        </div>
        <div className="card-body">
          <p style={{ fontSize: "0.8rem", color: "var(--tx3)", marginTop: 0 }}>
            Ürünlerinizin kargoya verildiği ve PTT kaydında gönderici olarak kullanılan adres. Fatura/sözleşme adresinizden
            (yukarıdaki &quot;Adres&quot;) farklı olabilir.
          </p>
          <form className="fc" onSubmit={handleShippingSubmit}>
            <div className="fg">
              <label>Yetkili Ad Soyad</label>
              <input className="fi" value={shippingContactName} onChange={(e) => setShippingContactName(e.target.value)} placeholder="Kargo teslim alınırken aranacak kişi" />
            </div>
            <div className="fg">
              <label>Telefon</label>
              <input className="fi" value={shippingContactPhone} onChange={(e) => setShippingContactPhone(e.target.value)} placeholder="05xx xxx xx xx" />
            </div>
            <div className="row2">
              <div className="fg">
                <label>İl</label>
                <input className="fi" value={shippingCity} onChange={(e) => setShippingCity(e.target.value)} />
              </div>
              <div className="fg">
                <label>İlçe</label>
                <input className="fi" value={shippingDistrict} onChange={(e) => setShippingDistrict(e.target.value)} />
              </div>
            </div>
            <div className="fg">
              <label>Açık Adres</label>
              <textarea className="fi" rows={2} value={shippingAddressLine} onChange={(e) => setShippingAddressLine(e.target.value)} placeholder="Mahalle, cadde/sokak, bina/daire no" />
            </div>
            {shippingMessage && <p style={{ color: shippingMessage.type === "ok" ? "var(--ok)" : "var(--er)", fontSize: "0.85rem" }}>{shippingMessage.text}</p>}
            <div>
              <button className="btn btn-pr" type="submit" disabled={savingShipping}>
                <i className="fas fa-save" /> {savingShipping ? "Kaydediliyor..." : "Kaydet"}
              </button>
            </div>
          </form>
        </div>
      </div>

      <div className="card">
        <div className="ch">
          <h3>
            <i className="fas fa-lock" style={{ color: "var(--pr)" }} /> {isIndividual ? "Hesap" : "Şifre Değiştir"}
          </h3>
        </div>
        <div className="card-body">
          {isIndividual ? (
            <p style={{ fontSize: "0.85rem", color: "var(--tx2)", margin: 0 }}>
              Satıcı panelinize Gülüm Şalım müşteri hesabınızla giriş yapıyorsunuz; ayrı bir satıcı şifreniz yok. Şifrenizi{" "}
              <Link href="/hesabim" style={{ color: "var(--pr)", fontWeight: 600 }}>
                Hesabım
              </Link>{" "}
              sayfasından değiştirebilirsiniz.
            </p>
          ) : (
          <form className="fc" onSubmit={handlePasswordSubmit}>
            <div className="fg">
              <label>Mevcut Şifre <span className="req">*</span></label>
              <input className="fi" type="password" value={currentPassword} onChange={(e) => setCurrentPassword(e.target.value)} required />
            </div>
            <div className="fg">
              <label>Yeni Şifre <span className="req">*</span></label>
              <input className="fi" type="password" value={newPassword} onChange={(e) => setNewPassword(e.target.value)} required minLength={8} />
            </div>
            <div className="fg">
              <label>Yeni Şifre (Tekrar) <span className="req">*</span></label>
              <input className="fi" type="password" value={confirmPassword} onChange={(e) => setConfirmPassword(e.target.value)} required minLength={8} />
            </div>
            {passwordMessage && (
              <p style={{ color: passwordMessage.type === "ok" ? "var(--ok)" : "var(--er)", fontSize: "0.85rem" }}>{passwordMessage.text}</p>
            )}
            <div>
              <button className="btn btn-pr" type="submit" disabled={savingPassword}>
                <i className="fas fa-key" /> {savingPassword ? "Kaydediliyor..." : "Şifreyi Güncelle"}
              </button>
            </div>
          </form>
          )}
          <div style={{ marginTop: 16, paddingTop: 14, borderTop: "1px solid var(--br)" }}>
            <div style={{ fontSize: 12, color: "var(--tx3)", marginBottom: 8 }}>
              Mağaza görünümü, logo ve sosyal medya için:
            </div>
            <Link href="/satici/panel/magaza" className="btn btn-sec btn-sm">
              <i className="fas fa-store" /> Mağaza Profili
            </Link>
          </div>
          <div style={{ marginTop: 16, paddingTop: 14, borderTop: "1px solid var(--br)" }}>
            <CloseAccountButton />
          </div>
        </div>
      </div>
    </div>
  );
}
