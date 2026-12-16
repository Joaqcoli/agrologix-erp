/**
 * Saldo de YCloud (WhatsApp), para el aviso de saldo bajo (controlarSaldo en automation.ts).
 * 16/12: la pantalla "Costos de automatización" se quitó (no se usaba). El consumo de IA y los mensajes se siguen
 * guardando en ai_usage / wa_outbound: wa_outbound es además el registro de envíos de remitos y facturas.
 */
import * as ycloud from "./ycloud";

let balanceCache: { at: number; v: { amount: number; currency: string } | null } = { at: 0, v: null };
export async function saldoYCloud(force = false): Promise<{ amount: number; currency: string } | null> {
  if (!force && Date.now() - balanceCache.at < 10 * 60_000) return balanceCache.v;
  try { balanceCache = { at: Date.now(), v: await ycloud.getBalance() }; }
  catch { balanceCache = { at: Date.now(), v: null }; }
  return balanceCache.v;
}
