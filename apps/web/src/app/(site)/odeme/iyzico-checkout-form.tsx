"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { mutateJson } from "@/lib/client-api";

export interface HostedCheckout { orderNumber: string; paymentPageUrl: string }

function redirectToProvider(page: string) {
  const url = new URL(page);
  if (!["https://cpp.iyzipay.com", "https://sandbox-cpp.iyzipay.com"].includes(url.origin)
    || url.username || url.password || url.hash || url.searchParams.getAll("token").length !== 1 || !url.searchParams.get("token")) throw new Error();
  window.location.assign(url.href);
}

export default function HostedPayment({ orderNumber, paymentPageUrl }: HostedCheckout) {
  const started = useRef(false);
  const [state, setState] = useState<"opening" | "returned" | "unavailable">("opening");

  useEffect(() => {
    const returned = () => setState("returned");
    window.addEventListener("pageshow", returned);
    const timer = window.setTimeout(returned, 10000);
    if (!started.current) {
      started.current = true;
      try { redirectToProvider(paymentPageUrl); } catch { queueMicrotask(returned); }
    }
    return () => { window.removeEventListener("pageshow", returned); clearTimeout(timer); };
  }, [paymentPageUrl]);

  const retrying = useRef(false);
  async function retry() {
    if (retrying.current) return;
    retrying.current = true;
    setState("opening");
    try {
      const result = await mutateJson<HostedCheckout>("/checkout/pending-payment/resume", "POST", { orderNumber });
      if (result.orderNumber !== orderNumber) throw new Error();
      redirectToProvider(result.paymentPageUrl);
      window.setTimeout(() => setState("returned"), 10000);
    } catch { setState("unavailable"); } finally { retrying.current = false; }
  }

  return <section className="form-card" aria-label="Güvenli ödeme">
    <h2 role="status">{state === "opening" ? "iyzico güvenli ödeme sayfasına yönlendiriliyorsunuz…" :
      state === "returned" ? "Ödeme durumunuzu kontrol edin" : "Bu ödeme oturumu doğrulanamadı"}</h2>
    {state !== "opening" && <p>Ödeme ekranı açılmadıysa önce sipariş durumuna bakın. Ödeme bekleniyorsa aynı oturuma devam edin.</p>}
    <p>Sipariş no <strong>{orderNumber}</strong></p>
    <div className="payment-links">
      <Link href={"/siparis-sonucu?success=pending&order="+encodeURIComponent(orderNumber)}>Sipariş durumunu kontrol et</Link>
      {state !== "opening" && <button className="btn btn-primary" onClick={retry}>Aynı ödemeye devam et</button>}
      <Link href="/sepet">Sepete dön</Link>
    </div>
  </section>;
}
