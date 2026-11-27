"use client";

import { useEffect } from "react";

// bkz. mağaza UI denetimi VU-1: kök layout'un kendisi hata verirse
// app/error.tsx devreye giremez; bu dosya kök layout'un yerine geçer ve kendi
// <html>/<body>'sini çizer. Global CSS yüklenmediği için yalnız satır içi
// style özniteliği kullanılır (CSP: style-src-attr 'unsafe-inline'); <style>
// veya <script> etiketi yok.
export default function GlobalError({ error, retry }: { error: unknown; retry: () => void }) {
  useEffect(() => {
    console.error(error);
  }, [error]);

  return (
    <html lang="tr">
      <body style={{ margin: 0, fontFamily: "system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif", background: "#faf7f5", color: "#2b2326" }}>
        <title>Bir hata oluştu | Gülüm Şalım</title>
        <main style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center", padding: 24 }}>
          <div role="alert" style={{ maxWidth: 440, textAlign: "center" }}>
            <h1 style={{ fontSize: 22, margin: "0 0 12px" }}>Bir şeyler ters gitti</h1>
            <p style={{ margin: "0 0 20px", lineHeight: 1.5 }}>
              Sayfa yüklenirken beklenmeyen bir hata oluştu. Lütfen tekrar deneyin.
            </p>
            <div style={{ display: "flex", gap: 12, justifyContent: "center", flexWrap: "wrap" }}>
              <button
                type="button"
                onClick={() => retry()}
                style={{ padding: "10px 20px", borderRadius: 8, border: "none", background: "#2b2326", color: "#fff", fontSize: 15, cursor: "pointer" }}
              >
                Tekrar dene
              </button>
              {/* Kök layout çöktüğü için istemci yönlendirmesine güvenmeden tam sayfa yükleme. */}
              {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
              <a
                href="/"
                style={{ padding: "10px 20px", borderRadius: 8, border: "1px solid #2b2326", color: "#2b2326", fontSize: 15, textDecoration: "none" }}
              >
                Ana sayfaya dön
              </a>
            </div>
          </div>
        </main>
      </body>
    </html>
  );
}
