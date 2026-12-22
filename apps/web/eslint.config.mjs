import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  {
    rules: {
      // Veri yükleyen effect'ler bu projede iptal/cleanup korumalı ve bilinçli.
      // React 19 kuralı, effect'in çağırdığı async fonksiyonun loading state'ini
      // de senkron setState sayarak 47 yanlış pozitif üretiyor.
      "react-hooks/set-state-in-effect": "off",
    },
  },
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // Build sırasında node_modules'tan kopyalanan üçüncü taraf MediaPipe
    // dosyaları (scripts/copy-mediapipe-wasm.mjs).
    "public/mediapipe/**",
  ]),
]);

export default eslintConfig;
