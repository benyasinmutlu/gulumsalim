"use client";

import { useState, type FormEvent } from "react";
import { ClientApiError, mutateJson } from "@/lib/client-api";

// bkz. mağaza UI denetimi VU-23: 429 (çok fazla deneme) ve 400 (geçersiz
// e-posta) dahil her hata "internet bağlantınızı kontrol edin" diyordu.
function forgotPasswordError(err: unknown): string {
  if (!(err instanceof ClientApiError)) {
    return "Bağlantı kurulamadı. Lütfen internet bağlantınızı kontrol edip tekrar deneyin.";
  }
  if (err.status === 429) return "Çok fazla deneme yaptınız. Lütfen birkaç dakika bekleyip tekrar deneyin.";
  if (err.status === 400) return "Lütfen geçerli bir e-posta adresi girin.";
  if (err.status === 403) return "Oturum doğrulanamadı. Sayfayı yenileyip tekrar deneyin.";
  if (err.status >= 500) return "Sunucuda geçici bir sorun var. Lütfen biraz sonra tekrar deneyin.";
  return err.message || "İstek gönderilemedi. Lütfen tekrar deneyin.";
}

export default function VendorForgotPasswordForm() {
  const [email, setEmail] = useState("");
  const [loading, setLoading] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setLoading(true);
    setError(null);
    try {
      await mutateJson("/vendor/auth/forgot-password", "POST", { email });
      setSent(true);
    } catch (err) {
      setError(forgotPasswordError(err));
    } finally {
      setLoading(false);
    }
  }

  if (sent) {
    return (
      <div className="ga-alert" style={{ background: "var(--color-success-bg)", color: "var(--color-success)" }}>
        <i className="fas fa-check-circle" /> Bu e-posta adresi kayıtlıysa, şifre sıfırlama bağlantısı gönderildi. Gelen kutunuzu (ve spam klasörünü) kontrol edin.
      </div>
    );
  }

  return (
    <form onSubmit={handleSubmit}>
      {error && (
        <div className="ga-alert" role="alert">
          <i className="fas fa-circle-exclamation" /> {error}
        </div>
      )}
      <div className="ga-fg">
        <label>E-Posta Adresi</label>
        <div className="ga-input-wrap">
          <i className="fas fa-envelope ga-ic" />
          <input className="ga-input" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
        </div>
      </div>

      <button className="ga-submit" type="submit" disabled={loading} style={{ marginTop: 8 }}>
        {loading ? "Gönderiliyor..." : "Sıfırlama Bağlantısı Gönder"}
      </button>
    </form>
  );
}
