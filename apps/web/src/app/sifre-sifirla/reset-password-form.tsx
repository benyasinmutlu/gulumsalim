"use client";

import { useState, type FormEvent } from "react";
import { useSearchParams } from "next/navigation";
import Link from "next/link";
import { ClientApiError, mutateJson } from "@/lib/client-api";

export default function ResetPasswordForm() {
  const searchParams = useSearchParams();
  const token = searchParams.get("token") ?? "";
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [done, setDone] = useState(false);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (password !== confirmPassword) {
      setError("Girdiğiniz şifreler eşleşmiyor");
      return;
    }
    setLoading(true);
    try {
      await mutateJson("/auth/reset-password", "POST", { token, password });
      setDone(true);
    } catch (err) {
      setError(err instanceof ClientApiError ? err.message : "Şifre sıfırlanamadı");
    } finally {
      setLoading(false);
    }
  }

  if (!token) {
    return (
      <div className="ga-alert" role="alert">
        <i className="fas fa-exclamation-circle" /> Geçersiz bağlantı. Lütfen e-postanızdaki bağlantıyı tekrar açın.
      </div>
    );
  }

  if (done) {
    return (
      <div className="ga-alert ga-alert-ok">
        <i className="fas fa-check-circle" /> Şifreniz güncellendi. Artık yeni şifrenizle{" "}
        <Link href="/giris">giriş yapabilirsiniz</Link>.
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

      <div className="ga-fg">
        <label htmlFor="sifre-sifirla-password">Yeni Şifre</label>
        <div className="ga-input-wrap">
          <i className="fas fa-lock ga-ic" />
          <input id="sifre-sifirla-password"
            className="ga-input"
            type={showPassword ? "text" : "password"}
            required
            minLength={8}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          <button type="button" className="ga-pw-toggle" onClick={() => setShowPassword((v) => !v)} aria-label="Şifreyi göster/gizle">
            <i className={showPassword ? "fas fa-eye-slash" : "fas fa-eye"} />
          </button>
        </div>
      </div>

      <div className="ga-fg">
        <label htmlFor="sifre-sifirla-password-confirm">Yeni Şifre (Tekrar)</label>
        <div className="ga-input-wrap">
          <i className="fas fa-lock ga-ic" />
          <input id="sifre-sifirla-password-confirm"
            className="ga-input"
            type={showPassword ? "text" : "password"}
            required
            minLength={8}
            value={confirmPassword}
            onChange={(e) => setConfirmPassword(e.target.value)}
          />
        </div>
      </div>

      <button className="ga-submit" type="submit" disabled={loading} style={{ marginTop: 8 }}>
        {loading ? "Kaydediliyor..." : "Şifreyi Güncelle"}
      </button>
    </form>
  );
}
