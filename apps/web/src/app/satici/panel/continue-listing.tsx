"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { readListingDraft } from "./urunler/yeni/listing-draft";

export default function ContinueListing({ vendorId, draftId }: { vendorId: number; draftId?: number }) {
  const [deviceDraft, setDeviceDraft] = useState(false);
  useEffect(() => {
    let active = true;
    readListingDraft(vendorId).then((value) => { if (active) setDeviceDraft(Boolean(value)); }).catch(() => {});
    return () => { active = false; };
  }, [vendorId]);

  if (!deviceDraft && !draftId) return null;
  return (
    <Link href={deviceDraft ? "/satici/panel/urunler/yeni" : `/satici/panel/urunler/${draftId}`} className="btn btn-sec">
      Taslağa devam et
    </Link>
  );
}
