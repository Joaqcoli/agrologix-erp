// ─── Impuestos Bloque B.4 (17/12/2026): PDF del mes por sección (facturas, combustible, otras) ─────
// Portada con jsPDF (mes, totales e índice: fecha, emisor, comprobante, neto, IVA, total, tiene PDF) y
// después los PDF de cada comprobante por fecha, unidos con pdf-lib de a UNO (se baja, se copia, se suelta).
// Corre en el hilo aparte de PDFs (server/pdf-worker.ts, job "unir"); no usa la base: recibe todo armado.
import { PDFDocument } from "pdf-lib";
import { jsPDF } from "jspdf";
import { bajarArchivo } from "./impuestos-storage";

export type FilaIndice = { fecha: string; emisor: string; comprobante: string; neto: number; iva: number; total: number; path: string | null; mime: string | null };
export type UnirJob = { titulo: string; subtitulo: string; filas: FilaIndice[] };

const money = (n: number) => "$ " + n.toLocaleString("es-AR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const ddmmyyyy = (s: string) => `${s.slice(8, 10)}/${s.slice(5, 7)}/${s.slice(0, 4)}`;
const A4 = { w: 595.28, h: 841.89 };

function portada(job: UnirJob, estado: ("ok" | "falta" | "error")[]): Uint8Array {
  const doc = new jsPDF({ unit: "pt", format: "a4" });
  const M = 40, W = A4.w - 2 * M;
  const cols = [
    { t: "Fecha", w: 62, r: false }, { t: "Emisor", w: 140, r: false }, { t: "Comprobante", w: 102, r: false },
    { t: "Neto", w: 70, r: true }, { t: "IVA", w: 62, r: true }, { t: "Total", w: 72, r: true }, { t: "PDF", w: W - 508, r: false },
  ];
  const sum = (k: "neto" | "iva" | "total") => job.filas.reduce((s, f) => s + f[k], 0);
  const conPdf = estado.filter((e) => e === "ok").length;
  let y = M;
  const encabezado = () => {
    doc.setFont("helvetica", "bold"); doc.setFontSize(8); doc.setTextColor(102, 107, 96);
    let x = M;
    for (const c of cols) { doc.text(c.t.toUpperCase(), c.r ? x + c.w - 4 : x, y, { align: c.r ? "right" : "left" }); x += c.w; }
    y += 6; doc.setDrawColor(228, 228, 222); doc.line(M, y, M + W, y); y += 13;
  };
  doc.setFont("helvetica", "normal"); doc.setFontSize(10); doc.setTextColor(102, 107, 96);
  doc.text("Vegetales Argentinos SRL", M, y); y += 22;
  doc.setFont("helvetica", "bold"); doc.setFontSize(18); doc.setTextColor(30, 36, 32);
  doc.text(job.titulo, M, y); y += 18;
  doc.setFont("helvetica", "normal"); doc.setFontSize(10); doc.setTextColor(102, 107, 96);
  doc.text(job.subtitulo, M, y); y += 26;
  // Totales
  const tot = [["Comprobantes", String(job.filas.length)], ["Neto gravado", money(sum("neto"))], ["IVA", money(sum("iva"))], ["Total", money(sum("total"))], ["Con PDF", `${conPdf} de ${job.filas.length}`]];
  let x = M;
  for (const [l, v] of tot) {
    doc.setFontSize(8); doc.setTextColor(102, 107, 96); doc.text(l.toUpperCase(), x, y);
    doc.setFont("helvetica", "bold"); doc.setFontSize(11); doc.setTextColor(30, 36, 32); doc.text(v, x, y + 15);
    doc.setFont("helvetica", "normal"); x += W / tot.length;
  }
  y += 40;
  encabezado();
  doc.setFontSize(9);
  job.filas.forEach((f, i) => {
    if (y > A4.h - M - 20) { doc.addPage(); y = M; encabezado(); doc.setFontSize(9); }
    const vals = [ddmmyyyy(f.fecha), f.emisor, f.comprobante, money(f.neto), money(f.iva), money(f.total),
      estado[i] === "ok" ? "Sí" : estado[i] === "falta" ? "Falta el PDF" : "No se pudo agregar"];
    let xx = M;
    vals.forEach((v, k) => {
      const c = cols[k];
      doc.setTextColor(k === 6 && estado[i] !== "ok" ? 176 : 30, k === 6 && estado[i] !== "ok" ? 85 : 36, k === 6 && estado[i] !== "ok" ? 63 : 32);
      const txt = doc.splitTextToSize(v, c.w - 6)[0] ?? "";
      doc.text(txt, c.r ? xx + c.w - 4 : xx, y, { align: c.r ? "right" : "left" });
      xx += c.w;
    });
    y += 16;
  });
  if (!job.filas.length) { doc.setTextColor(102, 107, 96); doc.text("No hay comprobantes en este mes.", M, y); }
  return new Uint8Array(doc.output("arraybuffer"));
}

/** Une portada + archivos. Devuelve bytes y cuántas páginas quedaron. */
export async function unirPdfs(job: UnirJob): Promise<{ bytes: Uint8Array; paginas: number }> {
  const out = await PDFDocument.create();
  const estado: ("ok" | "falta" | "error")[] = [];
  for (const f of job.filas) {
    if (!f.path) { estado.push("falta"); continue; }
    try {
      const buf = await bajarArchivo(f.path);
      if (f.mime === "application/pdf") {
        const src = await PDFDocument.load(buf, { ignoreEncryption: true });
        const pages = await out.copyPages(src, src.getPageIndices());
        pages.forEach((pg) => out.addPage(pg));
      } else if (f.mime === "image/jpeg" || f.mime === "image/png") {
        const img = f.mime === "image/png" ? await out.embedPng(buf) : await out.embedJpg(buf);
        const pg = out.addPage([A4.w, A4.h]);
        const k = Math.min((A4.w - 40) / img.width, (A4.h - 40) / img.height);
        pg.drawImage(img, { x: (A4.w - img.width * k) / 2, y: (A4.h - img.height * k) / 2, width: img.width * k, height: img.height * k });
      } else throw new Error("formato no soportado");
      estado.push("ok");
    } catch (e: any) {
      console.error(`[impuestos] no se pudo agregar ${f.comprobante} al PDF del mes:`, e?.message ?? e);
      estado.push("error");
    }
  }
  const cover = await PDFDocument.load(portada(job, estado));
  const coverPages = await out.copyPages(cover, cover.getPageIndices());
  coverPages.forEach((pg, i) => out.insertPage(i, pg));
  out.setTitle(job.titulo);
  const bytes = await out.save();
  return { bytes, paginas: out.getPageCount() };
}
