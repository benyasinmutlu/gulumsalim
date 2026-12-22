// "Üzerimde Dene" modelleri: indirme (ilerleme + bütünlük denetimi + cihazda
// önbellek) ve MediaPipe görevlerinin tekil örnekleri.
//
// Çalışma zamanı (WASM) kendi sitemizden gelir: scripts/copy-mediapipe-wasm.mjs
// her dev/build'de yüklü @mediapipe/tasks-vision paketinden public/mediapipe/
// wasm'a kopyalar. Model ağırlıkları npm paketinde yoktur; Google'ın herkese
// açık deposundan, SÜRÜMÜ SABİT yoldan indirilir ve SHA-256 özeti burada
// doğrulanır (dosya değişmişse kullanılmaz). CSP yalnız bu yolu açar
// (proxy.ts connect-src). İstek yalnızca statik dosyayı ister; kullanıcının
// fotoğrafı hiçbir yere gönderilmez, tüm işlem tarayıcıda yapılır.
import type { ImageSegmenter, PoseLandmarker } from "@mediapipe/tasks-vision";

const WASM_URL = "/mediapipe/wasm";
const MODEL_BASE = "https://storage.googleapis.com/mediapipe-models/";
const CACHE_NAME = "gs-tryon-models-v1";

interface ModelSource {
  url: string;
  bytes: number;
  sha256: string;
}

// Her ikisi de Apache-2.0 (MediaPipe model kartları).
//  - selfie_multiclass: kişi/saç/ten/kıyafet/aksesuar sınıfları (256x256).
//  - pose_landmarker_full: 33 vücut noktası (omuz, kalça, diz, bilek...).
const MODELS: Record<"segmenter" | "pose", ModelSource> = {
  segmenter: {
    url: `${MODEL_BASE}image_segmenter/selfie_multiclass_256x256/float32/1/selfie_multiclass_256x256.tflite`,
    bytes: 16371837,
    sha256: "c6748b1253a99067ef71f7e26ca71096cd449baefa8f101900ea23016507e0e0",
  },
  pose: {
    url: `${MODEL_BASE}pose_landmarker/pose_landmarker_full/float16/1/pose_landmarker_full.task`,
    bytes: 9398198,
    sha256: "5134a3aad27a58b93da0088d431f366da362b44e3ccfbe3462b3827a839011b1",
  },
};

/** İndirilecek toplam model boyutu (bayt) - arayüzde gösterilir. */
export const MODEL_TOTAL_BYTES = MODELS.segmenter.bytes + MODELS.pose.bytes;

export interface PoseLandmark {
  x: number;
  y: number;
  visibility: number;
}

export interface Engines {
  /** Sınıf olasılık maskeleri (0 arka plan, 1 saç, 2 ten, 3 yüz, 4 kıyafet, 5 diğer). */
  segment(source: HTMLCanvasElement): Float32Array[];
  /** Normalize (0..1) poz noktaları; kişi bulunamazsa null. */
  pose(source: HTMLCanvasElement): PoseLandmark[] | null;
}

export type ModelProgress = (loadedBytes: number, totalBytes: number) => void;

async function sha256Hex(data: Uint8Array): Promise<string | null> {
  // crypto.subtle yalnız güvenli bağlamda (https / localhost) vardır.
  if (typeof crypto === "undefined" || !crypto.subtle) return null;
  const digest = await crypto.subtle.digest("SHA-256", data as BufferSource);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function openCache(): Promise<Cache | null> {
  try {
    if (typeof caches === "undefined") return null;
    return await caches.open(CACHE_NAME);
  } catch {
    return null; // gizli sekme vb.: önbelleksiz devam
  }
}

async function verified(data: Uint8Array, model: ModelSource): Promise<boolean> {
  if (data.byteLength !== model.bytes) return false;
  const hex = await sha256Hex(data);
  return hex === null || hex === model.sha256;
}

async function fetchModel(model: ModelSource, onBytes: (loaded: number) => void): Promise<Uint8Array> {
  const cache = await openCache();
  if (cache) {
    try {
      const hit = await cache.match(model.url);
      if (hit) {
        const data = new Uint8Array(await hit.arrayBuffer());
        if (await verified(data, model)) {
          onBytes(model.bytes);
          return data;
        }
        await cache.delete(model.url);
      }
    } catch {
      /* bozuk önbellek kaydı: ağdan indir */
    }
  }
  const res = await fetch(model.url, { mode: "cors", credentials: "omit", referrerPolicy: "no-referrer" });
  if (!res.ok) throw new Error(`model ${res.status}`);
  let data: Uint8Array;
  if (res.body) {
    const reader = res.body.getReader();
    const buf = new Uint8Array(model.bytes);
    let loaded = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (loaded + value.byteLength > buf.byteLength) throw new Error("model boyutu beklenenden büyük");
      buf.set(value, loaded);
      loaded += value.byteLength;
      onBytes(loaded);
    }
    data = loaded === buf.byteLength ? buf : buf.subarray(0, loaded);
  } else {
    data = new Uint8Array(await res.arrayBuffer());
  }
  if (!(await verified(data, model))) throw new Error("model bütünlük denetimi başarısız");
  onBytes(model.bytes);
  if (cache) {
    try {
      await cache.put(model.url, new Response(data as BodyInit, { headers: { "content-type": "application/octet-stream" } }));
    } catch {
      /* kota dolu: sorun değil, tarayıcı önbelleği yine devrede */
    }
  }
  return data;
}

let enginesPromise: Promise<Engines> | null = null;
const listeners = new Set<ModelProgress>();
let lastProgress: [number, number] = [0, MODEL_TOTAL_BYTES];

function emit(loaded: number) {
  lastProgress = [loaded, MODEL_TOTAL_BYTES];
  for (const fn of listeners) fn(loaded, MODEL_TOTAL_BYTES);
}

async function createEngines(): Promise<Engines> {
  const loaded = { segmenter: 0, pose: 0 };
  const report = () => emit(loaded.segmenter + loaded.pose);
  const [mod, segBytes, poseBytes] = await Promise.all([
    import("@mediapipe/tasks-vision"),
    fetchModel(MODELS.segmenter, (n) => {
      loaded.segmenter = n;
      report();
    }),
    fetchModel(MODELS.pose, (n) => {
      loaded.pose = n;
      report();
    }),
  ]);
  const vision = await mod.FilesetResolver.forVisionTasks(WASM_URL);
  // CPU (XNNPACK): GPU delegesi ilk çalıştırmada saniyeler süren shader
  // derlemesi yapıyor; oturum başına birkaç görsel işlediğimiz için CPU
  // hem daha hızlı açılıyor hem de her cihazda aynı sonucu veriyor.
  const segmenter: ImageSegmenter = await mod.ImageSegmenter.createFromOptions(vision, {
    baseOptions: { modelAssetBuffer: segBytes, delegate: "CPU" },
    runningMode: "IMAGE",
    outputCategoryMask: false,
    outputConfidenceMasks: true,
  });
  const landmarker: PoseLandmarker = await mod.PoseLandmarker.createFromOptions(vision, {
    baseOptions: { modelAssetBuffer: poseBytes, delegate: "CPU" },
    runningMode: "IMAGE",
    numPoses: 1,
    minPoseDetectionConfidence: 0.3,
    minPosePresenceConfidence: 0.3,
  });
  return {
    segment(source) {
      const result = segmenter.segment(source);
      try {
        const masks = result.confidenceMasks ?? [];
        // Maskeler WASM belleğine bağlıdır; kapatmadan önce kopyala.
        return masks.map((m) => m.getAsFloat32Array().slice());
      } finally {
        result.close();
      }
    },
    pose(source) {
      const result = landmarker.detect(source);
      const lm = result.landmarks?.[0];
      if (!lm || lm.length < 29) return null;
      return lm.map((p) => ({ x: p.x, y: p.y, visibility: p.visibility ?? 1 }));
    },
  };
}

/**
 * Modelleri (bir kez) indirir ve hazırlar. Geçici bir ağ hatası oturum
 * boyunca kalıcı olmasın diye başarısız deneme unutulur; sonraki çağrı
 * yeniden dener.
 */
export function loadEngines(onProgress?: ModelProgress): Promise<Engines> {
  if (onProgress) {
    listeners.add(onProgress);
    onProgress(lastProgress[0], lastProgress[1]);
  }
  if (!enginesPromise) {
    emit(0);
    enginesPromise = createEngines();
    enginesPromise.catch(() => {
      enginesPromise = null;
    });
  }
  const done = () => {
    if (onProgress) listeners.delete(onProgress);
  };
  enginesPromise.then(done, done);
  return enginesPromise;
}
