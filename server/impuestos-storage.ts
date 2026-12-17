// Archivos del módulo Impuestos en Supabase Storage (bucket privado "impuestos"), solo desde el servidor.
// Variables (Secret File de Render): SUPABASE_PROJECT_URL (https://<proyecto>.supabase.co) y SUPABASE_SERVICE_ROLE_KEY.
// OJO: SUPABASE_URL NO se usa acá (es el respaldo de la conexión a la base, server/db.ts).
// Al arrancar se verifica que el bucket exista y sea privado. Si no, el módulo NO sube ni baja archivos
// (no se crea ni se cambia el bucket desde el código).
const BUCKET = "impuestos";

let estado: { ok: boolean; motivo: string } = { ok: false, motivo: "sin verificar" };

function cfg() {
  const url = (process.env.SUPABASE_PROJECT_URL ?? "").replace(/\/+$/, "");
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY ?? "";
  return { url, key };
}
const headers = (key: string) => ({ Authorization: `Bearer ${key}`, apikey: key });

/** Se llama una vez al arrancar. Loguea "Storage impuestos: ..." y deja el resultado en memoria. */
export async function verificarBucketImpuestos(): Promise<void> {
  ultimoChequeo = Date.now();
  const { url, key } = cfg();
  if (!/^https:\/\/[^/]+\.supabase\.co$/.test(url)) estado = { ok: false, motivo: "falta SUPABASE_PROJECT_URL (https://<proyecto>.supabase.co)" };
  else if (!key) estado = { ok: false, motivo: "falta SUPABASE_SERVICE_ROLE_KEY" };
  else {
    try {
      const r = await fetch(`${url}/storage/v1/bucket/${BUCKET}`, { headers: headers(key) });
      const j: any = await r.json().catch(() => null);
      if (r.status === 404 || (j && /not found/i.test(String(j.message ?? j.error ?? "")))) estado = { ok: false, motivo: `el bucket "${BUCKET}" no existe` };
      else if (!r.ok) estado = { ok: false, motivo: `Storage respondió ${r.status}: ${String(j?.message ?? j?.error ?? "").slice(0, 120)}` };
      else if (j?.public !== false) estado = { ok: false, motivo: `el bucket "${BUCKET}" NO es privado (public=${j?.public})` };
      else estado = { ok: true, motivo: `bucket "${BUCKET}" OK (privado, límite por archivo ${j.file_size_limit ?? "sin límite"})` };
    } catch (e: any) { estado = { ok: false, motivo: `no se pudo consultar Storage: ${e?.message ?? e}` }; }
  }
  console[estado.ok ? "log" : "error"](`Storage impuestos: ${estado.motivo}`);
}

export function estadoStorage() { return estado; }

let ultimoChequeo = 0;
/** Si al arrancar no estaba OK, vuelve a mirar (solo lectura, como mucho una vez por minuto) antes de rendirse. */
async function exigir() {
  if (!estado.ok && Date.now() - ultimoChequeo > 60_000) { ultimoChequeo = Date.now(); await verificarBucketImpuestos(); }
  if (!estado.ok) throw new Error(`Los archivos no están disponibles: ${estado.motivo}`);
  return cfg();
}

/** Sube un archivo. Ruta AAAA/MM/<sha256>.<ext>. Si ya existe (mismo sha), no lo pisa. */
export async function subirArchivo(path: string, buf: Buffer, mime: string): Promise<void> {
  const { url, key } = await exigir();
  const r = await fetch(`${url}/storage/v1/object/${BUCKET}/${path}`, {
    method: "POST", headers: { ...headers(key), "Content-Type": mime || "application/octet-stream", "x-upsert": "false" }, body: buf,
  });
  if (r.ok) return;
  const j: any = await r.json().catch(() => ({}));
  if (r.status === 409 || /exists|Duplicate/i.test(String(j?.message ?? j?.error ?? ""))) return; // ya estaba: mismo contenido
  throw new Error(`No se pudo subir el archivo (${r.status}): ${j?.message ?? j?.error ?? ""}`);
}

export async function bajarArchivo(path: string): Promise<Buffer> {
  const { url, key } = await exigir();
  const r = await fetch(`${url}/storage/v1/object/${BUCKET}/${path}`, { headers: headers(key) });
  if (!r.ok) throw new Error(`No se pudo bajar el archivo (${r.status})`);
  return Buffer.from(await r.arrayBuffer());
}
