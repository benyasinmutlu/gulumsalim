import type { CommissionTableRow } from "./types";

// API'deki apps/api/src/modules/vendors/commission.ts tablosunun yedeği:
// /site-stats yanıt vermezse gösterilir.
export const DEFAULT_COMMISSION_TABLE: CommissionTableRow[] = [
  { slug: "aksesuar", label: "Aksesuar", rate: 30 },
  { slug: "kozmetik", label: "Kozmetik", rate: 20 },
  { slug: null, label: "Diğer tüm kategoriler", rate: 10 },
];

export function formatCommissionTable(rows: CommissionTableRow[]): string {
  return rows.map((row) => `${row.label} %${row.rate}`).join(", ");
}
