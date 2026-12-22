import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// c6fa6c1 regresyonu: bir düzenleme aracı ters eğik çizgileri yuttu ve
// /^\d{6}$/ -> /^d{6}$/, pattern="\d{6}" -> pattern="d{6}", /\D/g -> /D/g
// oldu (Google ile kayıtlı bireysel satıcı IBAN ekleyemiyordu). Bu bekçi,
// API ve web kaynaklarında aynı biçimde bozulmuş desenleri yakalar. Desenler
// kasıtlı olarak dar tutuldu: yalnız regex/pattern bağlamındaki çıplak d/D/s/S/w/W
// + niceleyici biçimleri.
const appsDir = fileURLToPath(new URL("../../../", import.meta.url));
const SOURCE_ROOTS = ["api/src", "web/src"];
const SELF = fileURLToPath(import.meta.url);

const BROKEN_PATTERNS: { name: string; re: RegExp }[] = [
  // .regex(/^d{6}$/), .test(/^s+/) ... : bölü işaretinden hemen sonra çıplak sınıf harfi + niceleyici
  { name: "regex literal starting with a bare class letter", re: /[(,=:!&|?]\s*\/\^?[dDsSwW](?:\{\d|\+|\*)/ },
  // pattern="d{6}" (HTML/JSX pattern özniteliği)
  { name: "pattern attribute with a bare class letter", re: /pattern=["'{]`?[^"'`}\\]*(?<![\\\w])[dDsSwW]\{\d/ },
  // .replace(/D/g, "") / .split(/s+/)
  { name: "replace/split with a bare negated class", re: /\.(?:replace|split|match|test)\(\/[DSW][+*]?\/[gimsuy]*[,)]/ },
];

function listSources(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === ".next" || entry.startsWith(".")) continue;
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) listSources(path, out);
    else if (/\.(?:ts|tsx|mjs|js)$/.test(entry) && path !== SELF) out.push(path);
  }
  return out;
}

describe("regex escape guard", () => {
  it("finds no regex that lost its backslashes", () => {
    const hits: string[] = [];
    for (const root of SOURCE_ROOTS) {
      for (const file of listSources(join(appsDir, root))) {
        const lines = readFileSync(file, "utf8").split("\n");
        lines.forEach((line, index) => {
          // Yorum satırları (desenin kendisini anlatan notlar) taranmaz.
          if (/^\s*(?:\/\/|\/?\*)/.test(line)) return;
          for (const { name, re } of BROKEN_PATTERNS) {
            if (re.test(line)) hits.push(`${relative(appsDir, file)}:${index + 1} (${name}): ${line.trim().slice(0, 160)}`);
          }
        });
      }
    }
    expect(hits).toEqual([]);
  });

  it("recognises the c6fa6c1 breakage shapes", () => {
    const samples = [
      `emailOtp: z.string().trim().regex(/^d{6}$/, "6 haneli")`,
      `<input pattern="d{6}" />`,
      `onChange={(e) => set(e.target.value.replace(/D/g, ""))}`,
    ];
    for (const sample of samples) {
      expect(BROKEN_PATTERNS.some(({ re }) => re.test(sample)), sample).toBe(true);
    }
    const healthy = [
      `z.string().regex(/^\\d{6}$/)`,
      `<input pattern="\\d{6}" />`,
      `value.replace(/\\D/g, "")`,
      `value.split(/\\s+/)`,
    ];
    for (const sample of healthy) {
      expect(BROKEN_PATTERNS.some(({ re }) => re.test(sample)), sample).toBe(false);
    }
  });
});
