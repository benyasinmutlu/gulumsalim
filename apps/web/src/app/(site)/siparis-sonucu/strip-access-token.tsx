"use client";

import { useEffect } from "react";

// bkz. satın alma denetimi PF-11: sipariş erişim anahtarı (access=...)
// ödeme dönüşü ve misafir e-posta bağlantısıyla adres çubuğunda geliyordu;
// geçmişte, ekran paylaşımında ve sayfa URL'sini kaydeden analitik
// betiklerinde kalıyordu. Sayfa yüklendikten sonra adresten silinir
// (sayfadaki "Durumu Yenile" bağlantısı anahtarı taşımaya devam eder).
export default function StripAccessToken() {
  useEffect(() => {
    try {
      const url = new URL(window.location.href);
      if (!url.searchParams.has("access")) return;
      url.searchParams.delete("access");
      window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
    } catch {
      // history API yoksa adres olduğu gibi kalır.
    }
  }, []);
  return null;
}
