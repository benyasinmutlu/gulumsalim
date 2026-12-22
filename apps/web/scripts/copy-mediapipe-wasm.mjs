// "Üzerimde Dene" (components/virtual-tryon.tsx) için MediaPipe WASM dosyalarını
// yüklü @mediapipe/tasks-vision paketinden public/mediapipe/wasm'a kopyalar.
// dev ve build öncesinde çalışır (package.json). Böylece:
//  - JS kütüphanesi ile WASM hep aynı sürümdür (eskiden jsdelivr'dan farklı
//    bir sürümün WASM'ı çekiliyordu),
//  - CSP'de üçüncü taraf bir script kaynağına izin vermek gerekmez.
// FilesetResolver.forVisionTasks SIMD desteğine göre iki varyanttan birini seçer.
import { copyFileSync, mkdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const pkgRoot = dirname(require.resolve("@mediapipe/tasks-vision"));
const source = join(pkgRoot, "wasm");
const target = join(dirname(fileURLToPath(import.meta.url)), "..", "public", "mediapipe", "wasm");
const files = [
  "vision_wasm_internal.js",
  "vision_wasm_internal.wasm",
  "vision_wasm_nosimd_internal.js",
  "vision_wasm_nosimd_internal.wasm",
];

mkdirSync(target, { recursive: true });
for (const file of files) {
  const from = join(source, file);
  const to = join(target, file);
  let same = false;
  try {
    const a = statSync(from);
    const b = statSync(to);
    same = a.size === b.size && a.mtimeMs <= b.mtimeMs;
  } catch {
    same = false;
  }
  if (!same) copyFileSync(from, to);
}
console.log(`mediapipe wasm -> ${target} (${files.length} dosya)`);
