// "Sacar foto" (Bloque B.3): la foto de la factura se pasa a escaneo en el navegador.
// jscanify + OpenCV (client/public/vendor/jscanify, se cargan SOLO al abrir esto) proponen las 4 esquinas;
// se pueden mover a mano. Corrección de perspectiva, gris con umbral adaptativo suave, A4 a ~150 dpi,
// y PDF con pdf-lib. "Usar la foto tal cual" la mete en el PDF sin tocarla.
import { useEffect, useMemo, useRef, useState } from "react";
import { Dialog, DialogContent, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { IMX_CSS } from "./estilos";
import { hoyISO } from "./comun";

type P = { x: number; y: number };
type Esquinas = [P, P, P, P]; // arriba-izq, arriba-der, abajo-der, abajo-izq
const A4 = { w: 1240, h: 1754 }; // 150 dpi
const MAX_LADO = 1800;

let cargaCv: Promise<any> | null = null;
function cargarScript(src: string): Promise<void> {
  return new Promise((res, rej) => {
    if (document.querySelector(`script[data-src="${src}"]`)) return res();
    const s = document.createElement("script"); s.src = src; s.async = true; s.dataset.src = src;
    s.onload = () => res(); s.onerror = () => rej(new Error(`No se pudo cargar ${src}`));
    document.head.appendChild(s);
  });
}
/** OpenCV + jscanify, una sola vez por sesión. */
function cargarJscanify(): Promise<any> {
  if (!cargaCv) cargaCv = (async () => {
    await cargarScript("/vendor/jscanify/opencv.js");
    const w = window as any;
    if (w.cv instanceof Promise) w.cv = await w.cv;
    if (!w.cv?.Mat) await new Promise<void>((res) => { const prev = w.cv.onRuntimeInitialized; w.cv.onRuntimeInitialized = () => { prev?.(); res(); }; });
    await cargarScript("/vendor/jscanify/jscanify.js");
    return new w.jscanify();
  })().catch((e) => { cargaCv = null; throw e; });
  return cargaCv;
}

/** Homografía que lleva el rectángulo destino (w×h) a las 4 esquinas de la foto. */
function homografia(src: Esquinas, w: number, h: number): number[] {
  const dst: P[] = [{ x: 0, y: 0 }, { x: w, y: 0 }, { x: w, y: h }, { x: 0, y: h }];
  const A: number[][] = [];
  for (let i = 0; i < 4; i++) {
    const { x, y } = dst[i], { x: u, y: v } = src[i];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y, u]);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y, v]);
  }
  for (let c = 0; c < 8; c++) { // Gauss con pivoteo
    let m = c; for (let r = c + 1; r < 8; r++) if (Math.abs(A[r][c]) > Math.abs(A[m][c])) m = r;
    [A[c], A[m]] = [A[m], A[c]];
    for (let r = 0; r < 8; r++) if (r !== c) { const f = A[r][c] / A[c][c]; for (let k = c; k < 9; k++) A[r][k] -= f * A[c][k]; }
  }
  return [...A.map((r, i) => r[8] / r[i]), 1];
}

/** Endereza, pasa a gris y aplica un umbral adaptativo suave (fondo blanco, texto oscuro, sin perder grises). */
function escanear(img: HTMLCanvasElement, esq: Esquinas): HTMLCanvasElement {
  const { w, h } = A4;
  const H = homografia(esq, w, h);
  const sctx = img.getContext("2d")!;
  const sd = sctx.getImageData(0, 0, img.width, img.height).data, sw = img.width, sh = img.height;
  const gris = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const z = H[6] * x + H[7] * y + H[8];
    const u = (H[0] * x + H[1] * y + H[2]) / z, v = (H[3] * x + H[4] * y + H[5]) / z;
    const x0 = Math.max(0, Math.min(sw - 2, Math.floor(u))), y0 = Math.max(0, Math.min(sh - 2, Math.floor(v)));
    const fx = Math.min(1, Math.max(0, u - x0)), fy = Math.min(1, Math.max(0, v - y0));
    const lum = (xx: number, yy: number) => { const i = (yy * sw + xx) * 4; return 0.299 * sd[i] + 0.587 * sd[i + 1] + 0.114 * sd[i + 2]; };
    gris[y * w + x] = (lum(x0, y0) * (1 - fx) + lum(x0 + 1, y0) * fx) * (1 - fy) + (lum(x0, y0 + 1) * (1 - fx) + lum(x0 + 1, y0 + 1) * fx) * fy;
  }
  // Media local con imagen integral (ventana ~41 px)
  const I = new Float64Array((w + 1) * (h + 1));
  for (let y = 1; y <= h; y++) { let fila = 0; for (let x = 1; x <= w; x++) { fila += gris[(y - 1) * w + x - 1]; I[y * (w + 1) + x] = I[(y - 1) * (w + 1) + x] + fila; } }
  const R = 20, C = 12, S = 14;
  const out = document.createElement("canvas"); out.width = w; out.height = h;
  const octx = out.getContext("2d")!; const od = octx.createImageData(w, h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const x1 = Math.max(0, x - R), y1 = Math.max(0, y - R), x2 = Math.min(w, x + R + 1), y2 = Math.min(h, y + R + 1);
    const suma = I[y2 * (w + 1) + x2] - I[y1 * (w + 1) + x2] - I[y2 * (w + 1) + x1] + I[y1 * (w + 1) + x1];
    const media = suma / ((x2 - x1) * (y2 - y1));
    const g = gris[y * w + x];
    const t = 1 / (1 + Math.exp(-(g - (media - C)) / S)); // sigmoide: suave, no blanco/negro puro
    const val = Math.round(255 * t * 0.85 + g * 0.15 * t);
    const i = (y * w + x) * 4; od.data[i] = od.data[i + 1] = od.data[i + 2] = Math.min(255, val); od.data[i + 3] = 255;
  }
  octx.putImageData(od, 0, 0);
  return out;
}

async function canvasAPdf(cv: HTMLCanvasElement, nombre: string): Promise<File> {
  const { PDFDocument } = await import("pdf-lib");
  const blob: Blob = await new Promise((res) => cv.toBlob((b) => res(b!), "image/jpeg", 0.82));
  const doc = await PDFDocument.create();
  const jpg = await doc.embedJpg(new Uint8Array(await blob.arrayBuffer()));
  const W = 595.28, Hh = 841.89;
  const page = doc.addPage([W, Hh]);
  const k = Math.min(W / jpg.width, Hh / jpg.height);
  page.drawImage(jpg, { x: (W - jpg.width * k) / 2, y: (Hh - jpg.height * k) / 2, width: jpg.width * k, height: jpg.height * k });
  return new File([await doc.save()], nombre, { type: "application/pdf" });
}

export function EscanerDialog({ foto, onListo, onClose }: { foto: File | null; onListo: (pdf: File) => void; onClose: () => void }) {
  const [img, setImg] = useState<HTMLCanvasElement | null>(null);
  const [esq, setEsq] = useState<Esquinas | null>(null);
  const [estado, setEstado] = useState<"cargando" | "listo" | "procesando">("cargando");
  const [nota, setNota] = useState<string>("");
  const cont = useRef<HTMLDivElement>(null);
  const arrastra = useRef<number | null>(null);

  useEffect(() => {
    if (!foto) { setImg(null); setEsq(null); setEstado("cargando"); setNota(""); return; }
    let vivo = true;
    (async () => {
      const bmp = await createImageBitmap(foto).catch(() => null);
      if (!bmp) { setNota("No se pudo abrir la foto."); return; }
      const k = Math.min(1, MAX_LADO / Math.max(bmp.width, bmp.height));
      const cv = document.createElement("canvas"); cv.width = Math.round(bmp.width * k); cv.height = Math.round(bmp.height * k);
      cv.getContext("2d")!.drawImage(bmp, 0, 0, cv.width, cv.height);
      if (!vivo) return;
      const m = Math.round(Math.min(cv.width, cv.height) * 0.06);
      const defecto: Esquinas = [{ x: m, y: m }, { x: cv.width - m, y: m }, { x: cv.width - m, y: cv.height - m }, { x: m, y: cv.height - m }];
      setImg(cv); setEsq(defecto); setEstado("listo");
      try {
        const scanner = await cargarJscanify();
        const w = window as any;
        const mat = w.cv.imread(cv);
        const contorno = scanner.findPaperContour(mat);
        const p = contorno ? scanner.getCornerPoints(contorno, mat) : null;
        mat.delete();
        if (vivo && p?.topLeftCorner && p.topRightCorner && p.bottomRightCorner && p.bottomLeftCorner) {
          const area = Math.abs((p.topRightCorner.x - p.topLeftCorner.x) * (p.bottomLeftCorner.y - p.topLeftCorner.y));
          if (area > cv.width * cv.height * 0.15) setEsq([p.topLeftCorner, p.topRightCorner, p.bottomRightCorner, p.bottomLeftCorner]);
          else setNota("No encontramos bien el borde de la hoja: ajustá las esquinas.");
        } else if (vivo) setNota("No encontramos el borde de la hoja: ajustá las esquinas.");
      } catch { if (vivo) setNota("Ajustá las esquinas a mano (no cargó el detector de bordes)."); }
    })();
    return () => { vivo = false; };
  }, [foto]);

  const [ancho, setAncho] = useState(0);
  useEffect(() => {
    const el = cont.current; if (!el) return;
    const ro = new ResizeObserver(() => setAncho(el.clientWidth)); ro.observe(el); setAncho(el.clientWidth);
    return () => ro.disconnect();
  }, [img]);
  const vista = useMemo(() => (img ? img.toDataURL("image/jpeg", 0.7) : ""), [img]);
  const escala = () => (img && ancho ? ancho / img.width : 1);
  function mover(e: React.PointerEvent) {
    if (arrastra.current == null || !img || !esq || !cont.current) return;
    const r = cont.current.getBoundingClientRect(), k = escala();
    const x = Math.max(0, Math.min(img.width, (e.clientX - r.left) / k)), y = Math.max(0, Math.min(img.height, (e.clientY - r.top) / k));
    const n = [...esq] as Esquinas; n[arrastra.current] = { x, y }; setEsq(n);
  }
  const nombre = `foto-${hoyISO()}-${Date.now().toString().slice(-5)}.pdf`;
  async function usar(tal: boolean) {
    if (!img || !esq) return;
    setEstado("procesando");
    await new Promise((r) => setTimeout(r, 30)); // que se pinte "Procesando…"
    try { onListo(await canvasAPdf(tal ? img : escanear(img, esq), nombre)); }
    catch { setNota("No se pudo armar el PDF."); setEstado("listo"); }
  }
  const k = escala();
  return (
    <Dialog open={!!foto} onOpenChange={(v) => !v && estado !== "procesando" && onClose()}>
      <DialogContent className="max-w-[640px] max-h-[94vh] overflow-y-auto p-5" style={{ background: "#f4f4f1" }}>
        <style>{IMX_CSS}</style>
        <div className="imd">
          <div>
            <DialogTitle asChild><h1>Escanear la foto</h1></DialogTitle>
            <DialogDescription asChild><p className="imd-intro">Mové los cuatro puntos a las esquinas de la factura. Se guarda enderezada y en PDF.</p></DialogDescription>
          </div>
          {!img ? <Skeleton className="h-[360px] w-full rounded-xl" /> : (
            <div ref={cont} className="imd-scan" onPointerMove={mover} onPointerUp={() => (arrastra.current = null)} onPointerLeave={() => (arrastra.current = null)}>
              <img src={vista} alt="Foto de la factura" draggable={false} style={{ width: "100%" }} />
              {esq && (
                <>
                  <svg viewBox={`0 0 ${img.width} ${img.height}`} preserveAspectRatio="none" aria-hidden="true">
                    <polygon points={esq.map((p) => `${p.x},${p.y}`).join(" ")} fill="rgba(95,128,32,.12)" stroke="#5f8020" strokeWidth={Math.max(3, img.width / 250)} />
                  </svg>
                  {esq.map((p, i) => (
                    <span key={i} className="imd-handle" role="slider" aria-label={["Esquina arriba a la izquierda", "Esquina arriba a la derecha", "Esquina abajo a la derecha", "Esquina abajo a la izquierda"][i]}
                      aria-valuenow={Math.round(p.x)} tabIndex={0} style={{ left: p.x * k, top: p.y * k }}
                      onPointerDown={(e) => { arrastra.current = i; (e.target as HTMLElement).setPointerCapture?.(e.pointerId); }}
                      onPointerMove={mover} onPointerUp={() => (arrastra.current = null)} />
                  ))}
                </>
              )}
            </div>
          )}
          {nota && <div className="imd-msg">{nota}</div>}
          <div className="imd-foot">
            <button type="button" className="imd-btn" disabled={!img || estado === "procesando"} onClick={() => usar(true)}>Usar la foto tal cual</button>
            <div style={{ display: "flex", gap: 10 }}>
              <button type="button" className="imd-btn" disabled={estado === "procesando"} onClick={onClose}>Cancelar</button>
              <button type="button" className="imd-btn pri" disabled={!img || estado === "procesando"} onClick={() => usar(false)}>{estado === "procesando" ? "Procesando…" : "Escanear"}</button>
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
