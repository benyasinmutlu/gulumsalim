"use client";

import { useEffect } from "react";
import Link from "next/link";

function errorDigest(error: unknown): string | null {
  if (typeof error === "object" && error !== null && "digest" in error) {
    const digest = (error as { digest?: unknown }).digest;
    return typeof digest === "string" ? digest : null;
  }
  return null;
}

// bkz. mağaza UI denetimi VU-1/VU-2: app/ altında hiç hata sınırı yoktu; tek
// bir bileşenin render hatası (ör. popüler mağazalar şeridi) tüm sayfayı
// Next'in markasız 500 sayfasına düşürüyordu. Görsel dil not-found.tsx ile
// aynı (.empty-state); satır içi script yok, nonce CSP ile uyumlu.
export default function AppError({ error, retry }: { error: unknown; retry: () => void }) {
  useEffect(() => {
    console.error(error);
  }, [error]);

  const digest = errorDigest(error);

  return (
    <main className="main-content">
      <div className="container" style={{ padding: "80px 0" }}>
        <div className="empty-state" role="alert">
          <i className="fas fa-triangle-exclamation" />
          <h2>Bir şeyler ters gitti</h2>
          <p>Sayfa yüklenirken beklenmeyen bir hata oluştu. Lütfen tekrar deneyin.</p>
          {digest && <p style={{ fontSize: 12, opacity: 0.7 }}>Hata kodu: {digest}</p>}
          <div style={{ display: "flex", gap: 12, justifyContent: "center", marginTop: 16, flexWrap: "wrap" }}>
            <button type="button" className="btn btn-primary" onClick={() => retry()}>
              Tekrar dene
            </button>
            <Link href="/" className="btn btn-secondary">
              Ana Sayfaya Dön
            </Link>
          </div>
        </div>
      </div>
    </main>
  );
}
