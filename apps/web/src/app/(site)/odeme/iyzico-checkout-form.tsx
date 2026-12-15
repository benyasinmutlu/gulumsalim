"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { mutateJson } from "@/lib/client-api";

interface Props {
  orderNumber: string;
  content: string;
  paymentPageUrl?: string;
  nonce?: string;
}

export default function IyzicoCheckoutForm({ orderNumber, content, paymentPageUrl, nonce }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const scripts = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<"loading" | "ready" | "timeout" | "checking" | "closed">("loading");

  useEffect(() => {
    const target = host.current;
    const loader = scripts.current;
    if (!target || !loader) return;
    // Client-side navigation may carry the RSC request's nonce instead of
    // the document CSP nonce. Only use the current document's script nonce.
    const currentNonce = document.querySelector<HTMLScriptElement>("script[nonce]")?.nonce || nonce;
    function inspect() {
      if (target?.querySelector("iframe,input,button,form") && target.offsetHeight > 0) {
        setState("ready");
        clearTimeout(timer);
      }
    }
    const timer = window.setTimeout(() => setState("timeout"), 12000);
    const observer = new MutationObserver(inspect);
    observer.observe(target, { childList: true, subtree: true, attributes: true });
    const resize = new ResizeObserver(inspect);
    resize.observe(target);
    if (!loader.hasChildNodes()) {
      const template = document.createElement("template");
      template.innerHTML = content;
      for (const source of template.content.querySelectorAll("script")) {
        const script = document.createElement("script");
        if (currentNonce) script.nonce = currentNonce;
        if (source.src) script.src = source.src;
        else script.textContent = source.textContent;
        script.onerror = () => setState("timeout");
        loader.append(script);
      }
    }
    inspect();
    return () => { clearTimeout(timer); observer.disconnect(); resize.disconnect(); };
  }, [content, nonce]);

  async function retry() {
    setState("checking");
    try {
      const current = await mutateJson<{ orderNumber: string }>("/checkout/pending-payment/resume", "POST", { orderNumber });
      if (current.orderNumber !== orderNumber) throw new Error();
      // A full document restores a clean iyziInit singleton. Never POST /checkout again.
      // eslint-disable-next-line @next/next/no-location-assign-relative-destination
      location.assign("/odeme?resume=" + encodeURIComponent(orderNumber));
    } catch { setState("closed"); }
  }

  return <section aria-label="Güvenli ödeme">
    <h3>iyzico ile güvenli ödeme</h3>
    <div role="status">
      {state === "loading" && "Ödeme formu yükleniyor…"}
      {state === "checking" && "Ödeme durumu kontrol ediliyor…"}
      {state === "timeout" && "Form görüntülenemedi. Aynı siparişle devam edebilir veya ödeme durumunu kontrol edebilirsiniz."}
      {state === "closed" && "Ödemenin devam ettiği doğrulanamadı. Yeni bir işlem başlatmadan sipariş durumunu kontrol edin."}
    </div>
    <div ref={host} id="iyzipay-checkout-form" className="responsive" />
    <div ref={scripts} />
    <div className="payment-links">
      {paymentPageUrl && state !== "closed" && state !== "checking" &&
        <a className="btn btn-secondary" referrerPolicy="no-referrer" href={paymentPageUrl}>iyzico ödeme sayfasında devam et</a>}
      {(state === "timeout" || state === "closed") && <button type="button" className="btn btn-secondary" onClick={retry}>Durumu kontrol et ve tekrar dene</button>}
      <a href={"/siparis-sonucu?success=pending&order=" + encodeURIComponent(orderNumber)}>Sipariş durumunu kontrol et</a>
      <Link href="/sepet">Sepete dön</Link>
    </div>
  </section>;
}
