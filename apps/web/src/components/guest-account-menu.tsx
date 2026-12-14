"use client";

import Link from "next/link";

export default function GuestAccountMenu({ loginHref, mobile = false }: { loginHref: string; mobile?: boolean }) {
  return <details className={`guest-account-menu${mobile ? " guest-account-mobile" : ""}`}
    onMouseEnter={(event) => { if (!mobile && matchMedia("(hover:hover)").matches) event.currentTarget.open = true; }}
    onMouseLeave={(event) => { if (!mobile && !event.currentTarget.matches(":focus-within")) event.currentTarget.open = false; }}
    onFocus={(event) => { if (!mobile && event.target.matches(":focus-visible")) event.currentTarget.open = true; }}
    onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false; }}
    onKeyDown={(event) => {
      if (event.key !== "Escape" || !event.currentTarget.open) return;
      event.currentTarget.open = false;
      event.currentTarget.querySelector("summary")?.focus();
      event.currentTarget.open = false;
    }}>
    <summary className="header-icon-labeled" aria-label="Hesabım">
      <span className="header-icon-wrap"><i className="far fa-user" aria-hidden="true" /></span>
      {!mobile && <span>Hesabım</span>}
    </summary>
    <div className="guest-account-options">
      <Link href={loginHref}>Giriş Yap</Link>
      <Link href="/kayit">Kayıt Ol</Link>
    </div>
  </details>;
}
