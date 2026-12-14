"use client";

import { useEffect, useState } from "react";
import { fetchJson } from "@/lib/client-api";

export default function CategoryFeatureFields({ categoryId, values, update, existing = [] }: {
  existing?: string[]; categoryId: number | ""; values: Record<string, string>; update: (field: string, value: string) => void;
}) {
  const [result, setResult] = useState<{ categoryId: number; fields: string[] } | null>(null);
  useEffect(() => {
    if (!categoryId) return;
    let current = true;
    fetchJson<{ fields: string[] }>(`/categories/${categoryId}/fields`)
      .then(({ fields }) => { if (current) setResult({ categoryId, fields }); })
      .catch(() => {});
    return () => { current = false; };
  }, [categoryId]);
  const fields = [...new Set([...(result?.categoryId === categoryId ? result.fields : []), ...existing])];
  if (!fields.length) return null;
  return <fieldset className="row2">
    <legend>Kategori özellikleri</legend>
    {fields.map((field) => (
      <label className="fg" key={field}>{field}
        <input className="fi" maxLength={80} value={values[field] ?? ""} onChange={(event) => update(field, event.target.value)} />
      </label>
    ))}
  </fieldset>;
}
