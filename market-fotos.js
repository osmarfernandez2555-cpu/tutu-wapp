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
  // Todos los campos donde Evolution puede guardar el teléfono (con el formato nuevo @lid de WhatsApp
  // el remoteJid ya no es el número, y el teléfono viene en remoteJidAlt / senderPn)
  function telefonosDe(m) {
    const k = m.key || {};
    return [k.remoteJid, k.remoteJidAlt, k.senderPn, k.participant, k.participantAlt, m.remoteJidAlt, m.senderPn]
      .filter(x => x && !/@g\.us$/.test(x))
      .map(x => String(x).split('@')[0].split(':')[0].replace(/\D/g, ''))
      .filter(x => x.length >= 10);
  }
  async function correr(soloTel) {
    importacion = { estado: 'buscando autos', instancia: EVO_INSTANCE, inicio: new Date().toISOString(), autos: 0, autos_con_fotos: 0, imagenes_revisadas: 0, imagenes_sin_telefono: 0, fotos_ok: 0, repetidas: 0, sin_archivo: 0, errores: [], por_auto: [] };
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
      const porDiez = {}, porCompleto = {};
      for (const t of tels) { porDiez[t.slice(-10)] = t; porCompleto[t] = t; } // porCompleto: autos cargados con el número interno @lid
      const fotos = {}; // tel -> [mensajes]
      const todas = [], lidATel = {};

      // Recorre todas las fotos guardadas en Evolution (de a 100) y las reparte por teléfono
      importacion.estado = 'revisando fotos de Evolution';
      for (let page = 1; page <= 400; page++) {
        const r = await fetch(`${EVO_URL}/chat/findMessages/${EVO_INSTANCE}`, {
          method: 'POST', headers: evoHeaders,
          body: JSON.stringify({ where: { messageType: 'imageMessage' }, page, offset: 100 })
        });
        if (!r.ok) throw new Error('Evolution findMessages ' + r.status + ' ' + (await r.text()).slice(0, 160));
        const d = await r.json();
        const recs = Array.isArray(d) ? d : (d.messages?.records || d.records || []);
        for (const m of recs) {
          if (!m?.message?.imageMessage || m.key?.fromMe) continue;
          importacion.imagenes_revisadas++;
          todas.push(m);
          // Aprende qué teléfono corresponde a cada número interno @lid
          const lid = /@lid$/.test(m.key?.remoteJid || '') ? m.key.remoteJid : null;
          const tel = [m.key?.remoteJidAlt, m.key?.senderPn].find(x => x && /@s\.whatsapp\.net$/.test(x));
          if (lid && tel) lidATel[lid] = tel;
        }
        const pages = d.messages?.pages || 1;
        if (page >= pages || !recs.length) break;
      }

      // Reparte las fotos por auto (las fotos de un chat @lid sin teléfono usan el que se aprendió de otra foto del mismo chat)
      for (const m of todas) {
        const lid = m.key?.remoteJid;
        const extra = lidATel[lid] ? [lidATel[lid].split('@')[0].replace(/\D/g, '')] : [];
        const ts = [...telefonosDe(m), ...extra];
        const t = ts.map(x => porCompleto[x] || porDiez[x.slice(-10)]).find(Boolean);
        if (t) (fotos[t] = fotos[t] || []).push(m);
        else if (/@lid$/.test(lid || '') && !lidATel[lid]) importacion.imagenes_sin_telefono++;
      }

      importacion.estado = 'importando';
      for (const tel of tels) {
        const msgs = fotos[tel] || [];
        const fila = { tel: tapar(tel), encontradas: msgs.length, subidas: 0 };
        if (msgs.length) importacion.autos_con_fotos++;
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
        importacion.por_auto.push(fila);
      }
      importacion.por_auto.sort((a, b) => b.encontradas - a.encontradas);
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
    // Cómo vienen guardadas las fotos (números tapados): sirve para ver si usan @lid
    const img = await llamar('POST', `/chat/findMessages/${EVO_INSTANCE}`, { where: { messageType: 'imageMessage' }, page: 1, offset: 5 });
    const recs = img.json ? (Array.isArray(img.json) ? img.json : (img.json.messages?.records || [])) : [];
    const tapa = v => typeof v === 'string' ? v.replace(/\d(?=\d{4})/g, '•') : v;
    out.fotos_guardadas = img.json?.messages?.total;
    out.muestra_claves = recs.slice(0, 5).map(m => {
      const k = m.key || {}, o = {};
      for (const c of ['remoteJid', 'remoteJidAlt', 'senderPn', 'participant', 'participantAlt', 'fromMe', 'addressingMode']) if (k[c] !== undefined) o[c] = tapa(k[c]);
      o.tipo = m.messageType; o.es_foto = !!m.message?.imageMessage;
      return o;
    });
    res.json(out);
  });

  return { subirFoto };
};
