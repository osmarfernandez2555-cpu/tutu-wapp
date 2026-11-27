// ═══════════════════════════════════════════════════════════════════════════
//  FOTOS DEL BOT DE VENTA / CONSIGNACIÓN -> TUTU MARKET (Ruthina)
//
//  1. Automático: cada foto que manda un cliente al WhatsApp de venta se baja de Evolution
//     y se guarda en Ruthina (/api/market/fotos-wa) con su teléfono. El market la muestra sola
//     en el auto del stock que tenga ese teléfono (el que carga enviarAStock).
//  2. Importación de fotos viejas (una vez):
//       /admin/importar-fotos?clave=ADMIN_TOKEN              -> arranca o muestra cómo va
//       /admin/importar-fotos?clave=ADMIN_TOKEN&otra=1       -> correr otra vez
//       /admin/importar-fotos?clave=ADMIN_TOKEN&tel=351...   -> solo ese número
//     Las fotos repetidas no se duplican.
//  3. Diagnóstico de Evolution: /admin/diag-evolution?clave=ADMIN_TOKEN
//
//  Variable necesaria en Railway (este servicio): MARKET_KEY = la misma que en compara-conejo.
// ═══════════════════════════════════════════════════════════════════════════
const fetch = require('node-fetch');

module.exports = function (app, cfg) {
  const { EVO_URL, EVO_APIKEY, EVO_INSTANCE, RUTHINA_URL, ADMIN_TOKEN } = cfg;
  const evoHeaders = { 'Content-Type': 'application/json', 'apikey': EVO_APIKEY };

  async function subirFoto(msg, tel) {
    try {
      if (!process.env.MARKET_KEY) { console.log('[FOTO] Falta MARKET_KEY: la foto no se sube al market'); return 'falta MARKET_KEY'; }
      let base64 = msg.message?.base64 || msg.base64 || '';
      let mime = msg.message?.imageMessage?.mimetype || 'image/jpeg';
      if (!base64) {
        const r = await fetch(`${EVO_URL}/chat/getBase64FromMediaMessage/${EVO_INSTANCE}`, {
          method: 'POST', headers: evoHeaders,
          body: JSON.stringify({ message: { key: msg.key, message: msg.message }, convertToMp4: false })
        });
        if (!r.ok) { console.error('[FOTO] Evolution no devolvió la foto:', r.status); return 'sin_archivo'; }
        const d = await r.json();
        base64 = d.base64 || '';
        mime = d.mimetype || mime;
      }
      if (!base64) return 'sin_archivo';
      const r2 = await fetch(`${RUTHINA_URL}/api/market/fotos-wa`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-market-key': process.env.MARKET_KEY },
        body: JSON.stringify({ telefono: tel, mime, base64 })
      });
      const d2 = await r2.json().catch(() => ({}));
      if (r2.ok) { console.log(`[FOTO] Foto de ${tel} guardada en el market`, d2.repetida ? '(repetida)' : (d2.ignorada || '')); return d2.repetida ? 'repetida' : d2.ignorada ? 'tope' : 'ok'; }
      console.error('[FOTO] Ruthina rechazó la foto:', d2.error || r2.status);
      return 'rechazada: ' + (d2.error || r2.status);
    } catch (e) { console.error('[FOTO] Error subiendo la foto:', e.message); return 'error: ' + e.message; }
  }

  // ── Importación de fotos viejas ──
  let importacion = null;
  const tapar = tel => tel.slice(0, -4).replace(/\d/g, '•') + tel.slice(-4);
  function jidsDe(tel) {
    const d = String(tel || '').replace(/\D/g, '').replace(/^54/, '');
    const diez = d.slice(-10);
    return [...new Set(['54' + d, '549' + diez, '54' + diez])].map(n => n + '@s.whatsapp.net');
  }
  async function mensajesConFoto(tel) {
    const fotos = [];
    for (const jid of jidsDe(tel)) {
      for (let page = 1; page <= 5; page++) {
        const r = await fetch(`${EVO_URL}/chat/findMessages/${EVO_INSTANCE}`, {
          method: 'POST', headers: evoHeaders,
          body: JSON.stringify({ where: { key: { remoteJid: jid } }, page, offset: 100 })
        });
        if (!r.ok) throw new Error('Evolution findMessages ' + r.status + ' ' + (await r.text()).slice(0, 160));
        const d = await r.json();
        const recs = Array.isArray(d) ? d : (d.messages?.records || d.records || []);
        for (const m of recs) if (m?.message?.imageMessage && !m.key?.fromMe) fotos.push(m);
        const pages = d.messages?.pages || 1;
        if (page >= pages || !recs.length) break;
      }
      if (fotos.length) break;
    }
    return fotos;
  }
  async function correr(soloTel) {
    importacion = { estado: 'buscando autos', instancia: EVO_INSTANCE, inicio: new Date().toISOString(), autos: 0, revisados: 0, fotos_ok: 0, repetidas: 0, sin_archivo: 0, errores: [], por_auto: [] };
    try {
      let tels;
      if (soloTel) tels = [String(soloTel).replace(/\D/g, '')];
      else {
        const r = await fetch(`${RUTHINA_URL}/api/stock`);
        const stock = await r.json();
        tels = [...new Set((Array.isArray(stock) ? stock : [])
          .filter(a => a.telefono && (/bot de venta/i.test(a.notas || '') || /compra whatsapp/i.test(a.ubicacion || '')))
          .map(a => String(a.telefono).replace(/\D/g, '')))];
      }
      importacion.autos = tels.length;
      importacion.estado = 'importando';
      for (const tel of tels) {
        const fila = { tel: tapar(tel), encontradas: 0, subidas: 0 };
        try {
          const msgs = await mensajesConFoto(tel);
          fila.encontradas = msgs.length;
          for (const m of msgs.slice(-15)) {
            const res = await subirFoto(m, tel);
            if (res === 'ok') { importacion.fotos_ok++; fila.subidas++; }
            else if (res === 'repetida') importacion.repetidas++;
            else if (res === 'sin_archivo') importacion.sin_archivo++;
            else if (res && res !== 'tope') {
              importacion.errores.push(`${fila.tel}: ${res}`);
              if (/MARKET_KEY|Clave/.test(res)) { importacion.estado = 'cortada: ' + res; return; }
            }
            await new Promise(r => setTimeout(r, 400));
          }
        } catch (e) {
          importacion.errores.push(`${fila.tel}: ${e.message}`);
          if (/findMessages 40[14]/.test(e.message) && importacion.revisados === 0) { importacion.estado = 'cortada: Evolution no deja leer el historial (ver errores y /admin/diag-evolution)'; return; }
        }
        importacion.por_auto.push(fila);
        importacion.revisados++;
      }
      importacion.estado = 'terminada';
    } catch (e) { importacion.estado = 'error: ' + e.message; }
    finally { importacion.fin = new Date().toISOString(); }
  }

  app.get('/admin/importar-fotos', (req, res) => {
    if (req.query.clave !== ADMIN_TOKEN) return res.status(401).json({ error: 'Clave incorrecta' });
    if (importacion && /buscando|importando/.test(importacion.estado)) return res.json({ mensaje: 'Ya está corriendo. Recargá para ver cómo va.', ...importacion });
    if (importacion && !req.query.otra) return res.json({ mensaje: 'Última importación (para correr otra, agregá &otra=1 al link).', ...importacion });
    correr(req.query.tel);
    res.json({ mensaje: 'Arrancó la importación. Recargá esta página en un rato para ver cómo va.' });
  });

  // ── Diagnóstico de Evolution (sin datos de clientes) ──
  app.get('/admin/diag-evolution', async (req, res) => {
    if (req.query.clave !== ADMIN_TOKEN) return res.status(401).json({ error: 'Clave incorrecta' });
    const llamar = async (metodo, ruta, body) => {
      try {
        const r = await fetch(`${EVO_URL}${ruta}`, { method: metodo, headers: evoHeaders, body: body ? JSON.stringify(body) : undefined });
        const texto = await r.text();
        let json = null; try { json = JSON.parse(texto); } catch (e) {}
        return { status: r.status, texto, json };
      } catch (e) { return { status: 0, texto: e.message, json: null }; }
    };
    const out = { instancia_configurada: EVO_INSTANCE };
    const est = await llamar('GET', `/instance/connectionState/${EVO_INSTANCE}`);
    out.estado_conexion = { status: est.status, respuesta: est.texto.slice(0, 200) };
    const chats = await llamar('POST', `/chat/findChats/${EVO_INSTANCE}`, {});
    out.findChats = { status: chats.status, cantidad: Array.isArray(chats.json) ? chats.json.length : undefined, respuesta: Array.isArray(chats.json) ? undefined : chats.texto.slice(0, 300) };
    const msgs = await llamar('POST', `/chat/findMessages/${EVO_INSTANCE}`, { where: {}, page: 1, offset: 1 });
    const total = msgs.json && (msgs.json.messages?.total ?? (Array.isArray(msgs.json) ? msgs.json.length : undefined));
    out.findMessages = { status: msgs.status, mensajes_guardados: total, respuesta: msgs.status === 200 ? undefined : msgs.texto.slice(0, 300) };
    res.json(out);
  });

  return { subirFoto };
};
