"use client";

import { useState } from "react";
import { mutateJson } from "@/lib/client-api";
import { hardNavigateInternal } from "@/lib/navigation";
import { useIsIndividualVendor } from "./vendor-type-context";

// bkz. mağaza UI denetimi VU-26: çıkış eskiden GET /api/vendor/auth/logout
// linkiydi; oturum çerezi SameSite=None olduğu için herhangi bir dış sayfa
// <img src> ile satıcıyı çıkışa zorlayabiliyordu. Artık CSRF token'lı POST
// (bkz. lib/client-api.ts mutateJson) + tam sayfa geçişi (istemci önbelleği
// taşınmaz, bkz. lib/navigation.ts).
//
// bkz. mağaza UI denetimi VU-11: satıcı çıkışı yalnız satıcı bağlamını
// düşürüp müşteri oturumunu tutuyor; bireysel satıcı panele müşteri
// girişiyle bağlandığı (vendorId yalnız müşteri girişinde eklenir) için
// "Satıcı Panelim" onu kurumsal giriş sayfasına atıyordu ve geri giremiyordu.
// Bireysel satıcıda çıkış artık tam çıkıştır (satıcı + müşteri); yeniden
// müşteri girişi yapınca satıcı paneli de otomatik bağlanır.
export async function logoutVendor(isIndividual: boolean) {
  await mutateJson("/vendor/auth/logout", "POST");
  if (isIndividual) await mutateJson("/auth/logout", "POST");
  hardNavigateInternal(isIndividual ? "/" : "/satici/giris");
}

export default function VendorLogoutButton({ className = "logout", label }: { className?: string; label?: string }) {
  const isIndividual = useIsIndividualVendor();
  const [busy, setBusy] = useState(false);

  async function handleClick() {
    if (busy) return;
    setBusy(true);
    try {
      await logoutVendor(isIndividual);
    } catch {
      setBusy(false);
      window.alert("Çıkış yapılamadı. Lütfen bağlantınızı kontrol edip tekrar deneyin.");
    }
  }

  return (
    <button type="button" className={className} title="Çıkış" aria-label={label ? undefined : "Çıkış"} disabled={busy} onClick={() => void handleClick()}>
      <i className="fas fa-sign-out-alt" />
      {label && <span>{label}</span>}
    </button>
  );
}
