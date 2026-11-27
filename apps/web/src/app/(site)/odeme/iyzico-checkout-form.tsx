"use client";

import { useEffect, useRef } from "react";

// iyzico'nun checkoutFormContent'i bir <script src="..."> etiketi
// içeriyor ve o script çalışınca ödeme iframe'ini DOM'a kendisi yazıyor.
// dangerouslySetInnerHTML (yani .innerHTML ataması) tarayıcı standardı
// gereği <script> etiketlerini asla çalıştırmaz - bu yüzden script'i elle
// yeniden oluşturup (CSP nonce'uyla) DOM'a eklemek gerekiyor, aksi halde
// ödeme formu hiç görünmüyordu. Yeni ödeme ve "bekleyen ödemeye devam"
// (bkz. satın alma denetimi PF-3) aynı bileşeni kullanır.
export default function IyzicoCheckoutForm({ content, nonce }: { content: string; nonce?: string }) {
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    container.innerHTML = content;
    Array.from(container.querySelectorAll("script")).forEach((oldScript) => {
      const newScript = document.createElement("script");
      if (nonce) newScript.nonce = nonce;
      Array.from(oldScript.attributes).forEach((attr) => newScript.setAttribute(attr.name, attr.value));
      newScript.textContent = oldScript.textContent;
      oldScript.replaceWith(newScript);
    });
  }, [content, nonce]);

  return <div ref={containerRef} />;
}
