require('dotenv').config();
const express = require('express');
const cors = require('cors');
const multer = require('multer');
const { parse } = require('csv-parse/sync');
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const nodemailer = require('nodemailer');
const fetch = require('node-fetch');

// ── CONFIGURACION ─────────────────────────────────────────────────────────────
const TUTU_BOT_URL    = process.env.TUTU_BOT_URL    || 'https://tutu-chat-agent-production.up.railway.app';
const EVO_URL         = process.env.EVO_URL         || 'https://evolution-api-production-a132.up.railway.app';
const EVO_APIKEY      = process.env.EVO_APIKEY      || 'b0aeeb8fd07ecb732ef096d805087cab8c155b57c46ec6086b036615ab314605';
const EVO_INSTANCE    = process.env.EVO_INSTANCE    || 'tutu';
// Bot de VENTA
const EVO_URL2      = process.env.EVO_URL2      || 'https://evolution-api-production-8e853.up.railway.app';
const EVO_APIKEY2   = process.env.EVO_APIKEY2   || 'tutuventas2026';
const EVO_INSTANCE2 = process.env.EVO_INSTANCE2 || 'tutu-venta';
const TUTU_VENTA_URL = process.env.TUTU_VENTA_URL || 'https://tutu-ventas-production.up.railway.app';
const conversaciones  = {};
const cooldowns       = {}; // evita procesar multiples imagenes seguidas
const COOLDOWN_MS     = 10000; // 10 segundos entre respuestas por numero
const ultimoMensaje   = {}; // timestamp del ultimo mensaje de cada usuario
const recontactoTimer = {}; // timers de recontacto
const convCerradas    = {}; // tel -> timestamp de cierre (no responder mas)
// ── Números de prueba: el bot NUNCA los ignora. Se pueden cambiar con la variable
// TEST_NUMBERS en Railway (separados por coma). Se comparan los últimos 10 dígitos.
const NUMEROS_PRUEBA = (process.env.TEST_NUMBERS || '3704415138').split(',').map(n => n.replace(/\D/g,'').slice(-10)).filter(Boolean);
function esNumeroDePrueba(tel) {
  const t = String(tel || '').replace(/\D/g,'').slice(-10);
  return !!t && NUMEROS_PRUEBA.includes(t);
}
// Deja al número de prueba como si nunca hubiera hablado con el bot
function resetearNumeroDePrueba(tel, tipo) {
  try {
    if (tipo === 'compra') delete conversaciones[tel]; else delete conversaciones['v_'+tel];
    if (recontactoTimer[tel]) { clearTimeout(recontactoTimer[tel]); delete recontactoTimer[tel]; }
    delete leadsAcumuladosCache[tipo + ':' + tel];
    db.prepare('DELETE FROM leads_acumulados WHERE telefono = ? AND tipo = ?').run(tel, tipo);
    db.prepare('DELETE FROM conversaciones_cerradas WHERE telefono = ? AND tipo = ?').run(tel, tipo);
    delete cooldowns[tel]; delete cooldowns['v_'+tel];
    delete ultimoMensaje[tel];
    console.log(`[PRUEBA] ${tel} (${tipo}) reiniciado para la próxima prueba`);
  } catch(e) { console.error('[PRUEBA] Error al reiniciar:', e.message); }
}
const CIERRE_TTL      = 30 * 24 * 60 * 60 * 1000; // 30 dias
const RECONTACTO_MS   = 3 * 60 * 60 * 1000;  // 3 horas
const RETOMA_MS       = 12 * 60 * 60 * 1000; // 12 horas para retomar
const MSG_RECONTACTO  = '¡Hola! 👋 ¿Seguís ahí? Estoy acá para ayudarte, avisame y seguimos la charla 😊';

function programarRecontacto(tel, tipo) {
  // Cancelar timer previo si existe
  if (recontactoTimer[tel]) { clearTimeout(recontactoTimer[tel]); delete recontactoTimer[tel]; }
  // Programar nuevo recontacto en 3 horas
  recontactoTimer[tel] = setTimeout(async () => {
    // Solo enviar si no hubo mensajes nuevos
    const ahora = Date.now();
    if (ultimoMensaje[tel] && ahora - ultimoMensaje[tel] < RECONTACTO_MS) return;
    try {
      if (tipo === 'venta') {
        await evoSendText2(tel, MSG_RECONTACTO);
        db.prepare("INSERT INTO mensajes_venta (telefono, nombre, direccion, contenido, tipo) VALUES (?,?,?,?,?)").run(tel, tel, 'saliente', MSG_RECONTACTO, 'texto');
      } else {
        await evoSendText(tel, MSG_RECONTACTO);
        db.prepare("INSERT INTO mensajes (telefono, nombre, direccion, contenido, tipo) VALUES (?,?,?,?,?)").run(tel, tel, 'saliente', MSG_RECONTACTO, 'texto');
      }
      console.log(`[RECONTACTO] -> ${tel} (${tipo})`);
      delete recontactoTimer[tel];
    } catch(e) { console.error('[RECONTACTO] Error:', e.message); }
  }, RECONTACTO_MS);
}

const app         = express();
const PORT        = process.env.PORT || 3000;
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || 'tutu2024';
const UPLOADS_DIR = path.join(__dirname, 'uploads');
if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR, { recursive: true });

app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.static(__dirname));
app.use('/uploads', express.static(UPLOADS_DIR));

const db = new Database('./tutu_wapp.db');
db.exec(`
  CREATE TABLE IF NOT EXISTS contacts (id INTEGER PRIMARY KEY AUTOINCREMENT, nombre TEXT NOT NULL, email TEXT, telefono TEXT NOT NULL UNIQUE, status TEXT DEFAULT 'pendiente', created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
  CREATE TABLE IF NOT EXISTS tandas (id INTEGER PRIMARY KEY AUTOINCREMENT, nombre TEXT NOT NULL, template TEXT NOT NULL, imagen_path TEXT, imagen_caption INTEGER DEFAULT 0, delay_segundos INTEGER DEFAULT 20, max_por_dia INTEGER DEFAULT 350, status TEXT DEFAULT 'pendiente', total INTEGER DEFAULT 0, enviados INTEGER DEFAULT 0, fallidos INTEGER DEFAULT 0, fecha_programada TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
  CREATE TABLE IF NOT EXISTS tanda_contactos (id INTEGER PRIMARY KEY AUTOINCREMENT, tanda_id INTEGER, contact_id INTEGER, status TEXT DEFAULT 'pendiente', enviado_at DATETIME, error_msg TEXT);
  CREATE TABLE IF NOT EXISTS historial (id INTEGER PRIMARY KEY AUTOINCREMENT, tanda_id INTEGER, contact_id INTEGER, telefono TEXT, nombre TEXT, status TEXT, error_msg TEXT, sent_at DATETIME DEFAULT CURRENT_TIMESTAMP);
  CREATE TABLE IF NOT EXISTS mensajes (id INTEGER PRIMARY KEY AUTOINCREMENT, telefono TEXT NOT NULL, nombre TEXT, direccion TEXT NOT NULL, contenido TEXT NOT NULL, tipo TEXT DEFAULT 'texto', leido INTEGER DEFAULT 0, created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
  CREATE TABLE IF NOT EXISTS mensajes_venta (id INTEGER PRIMARY KEY AUTOINCREMENT, telefono TEXT NOT NULL, nombre TEXT, direccion TEXT NOT NULL, contenido TEXT NOT NULL, tipo TEXT DEFAULT 'texto', leido INTEGER DEFAULT 0, created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
  CREATE TABLE IF NOT EXISTS email_contacts (id INTEGER PRIMARY KEY AUTOINCREMENT, nombre TEXT NOT NULL, email TEXT NOT NULL UNIQUE, telefono TEXT, tags TEXT DEFAULT '', status TEXT DEFAULT 'pendiente', created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
  CREATE TABLE IF NOT EXISTS email_campanas (id INTEGER PRIMARY KEY AUTOINCREMENT, nombre TEXT NOT NULL, asunto TEXT NOT NULL, cuerpo_html TEXT NOT NULL, from_name TEXT DEFAULT 'Tutu Automotores', reply_to TEXT, delay_segundos INTEGER DEFAULT 5, max_por_dia INTEGER DEFAULT 300, status TEXT DEFAULT 'pendiente', total INTEGER DEFAULT 0, enviados INTEGER DEFAULT 0, fallidos INTEGER DEFAULT 0, created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
  CREATE TABLE IF NOT EXISTS email_campana_contactos (id INTEGER PRIMARY KEY AUTOINCREMENT, campana_id INTEGER, contact_id INTEGER, status TEXT DEFAULT 'pendiente', enviado_at DATETIME, error_msg TEXT);
  CREATE TABLE IF NOT EXISTS email_historial (id INTEGER PRIMARY KEY AUTOINCREMENT, campana_id INTEGER, contact_id INTEGER, email TEXT, nombre TEXT, status TEXT, error_msg TEXT, sent_at DATETIME DEFAULT CURRENT_TIMESTAMP);
  CREATE TABLE IF NOT EXISTS leads_cargados (id INTEGER PRIMARY KEY AUTOINCREMENT, telefono TEXT NOT NULL, tipo TEXT NOT NULL, nombre TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, UNIQUE(telefono, tipo));
  CREATE TABLE IF NOT EXISTS conversaciones_cerradas (telefono TEXT NOT NULL, tipo TEXT NOT NULL, cerrada_at INTEGER NOT NULL, PRIMARY KEY (telefono, tipo));
  CREATE TABLE IF NOT EXISTS lead_envios (telefono TEXT NOT NULL, tipo TEXT NOT NULL, ruthina_id INTEGER, origen TEXT, enviado_at INTEGER NOT NULL, PRIMARY KEY (telefono, tipo));
  CREATE TABLE IF NOT EXISTS leads_acumulados (telefono TEXT NOT NULL, tipo TEXT NOT NULL, datos TEXT NOT NULL DEFAULT '{}', updated_at INTEGER NOT NULL, PRIMARY KEY (telefono, tipo));
`);
try { db.exec("ALTER TABLE tandas ADD COLUMN imagen_path TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE tandas ADD COLUMN imagen_caption INTEGER DEFAULT 0"); } catch(e) {}

// ── Cierre de conversación persistente (antes vivía solo en memoria y se
// perdía en cada reinicio de Railway; además el flujo de VENTA nunca lo
// revisaba al recibir un mensaje nuevo, por eso seguía respondiendo aunque
// ya hubiera terminado el flujo) ─────────────────────────────────────────────
function estaCerradaDB(tel, tipo) {
  const row = db.prepare('SELECT cerrada_at FROM conversaciones_cerradas WHERE telefono = ? AND tipo = ?').get(tel, tipo);
  return !!(row && Date.now() - row.cerrada_at < CIERRE_TTL);
}
function marcarCerradaDB(tel, tipo) {
  db.prepare(`
    INSERT INTO conversaciones_cerradas (telefono, tipo, cerrada_at) VALUES (?,?,?)
    ON CONFLICT(telefono, tipo) DO UPDATE SET cerrada_at = excluded.cerrada_at
  `).run(tel, tipo, Date.now());
}

// ── Anti-duplicados: Evolution a veces manda el mismo mensaje más de una vez.
// La clave incluye el flujo (compra/venta) para que un webhook no "gaste" el
// mensaje del otro: si el mismo id llega a los dos, cada uno lo evalúa por separado.
const mensajesProcesados = new Set();
function esMensajeDuplicado(msgId, flujo) {
  if (!msgId) return false;
  const clave = flujo + ':' + msgId;
  if (mensajesProcesados.has(clave)) return true;
  mensajesProcesados.add(clave);
  if (mensajesProcesados.size > 2000) {
    const primero = mensajesProcesados.values().next().value;
    mensajesProcesados.delete(primero);
  }
  return false;
}

// ── Cada bot atiende UNA sola instancia de Evolution. Un webhook acepta solamente los eventos
// de su instancia; cualquier otro (una instancia vieja o duplicada de Evolution que todavía
// apunta a este webhook, otro servidor, otro número) se ignora, para que el cliente no reciba
// respuestas desde la línea equivocada. Si el evento no trae el nombre de la instancia, se acepta.
const origenesAjenosAvisados = new Set();
function esEventoAjeno(body, instanciaPropia, flujo) {
  const recibida = String((body && body.instance) || '').trim().toLowerCase();
  const propia = String(instanciaPropia || '').trim().toLowerCase();
  if (!recibida || !propia || recibida === propia) return false;
  const k = flujo + ':' + recibida + ':' + String(body.server_url || '');
  if (!origenesAjenosAvisados.has(k)) {
    origenesAjenosAvisados.add(k);
    console.log(`[${flujo}] ⚠️ Se ignoran los eventos de ${datosDeOrigen(body)}: este webhook es solo para la instancia "${propia}". Esa instancia sigue mandando mensajes acá; desconectala o sacale el webhook en Evolution.`);
  }
  return true;
}

// Diagnóstico: una línea por mensaje con la instancia, la línea (número dueño) y el servidor
// de Evolution de donde vino el evento. Sirve para ver cuándo un webhook recibe algo ajeno.
function datosDeOrigen(body) {
  let host = '?';
  try { host = new URL(body.server_url).host.replace('.up.railway.app', ''); } catch (e) {}
  const linea = String(body.sender || '?').replace(/@.*/, '');
  return `instancia="${body.instance || '?'}" linea="${linea}" servidor="${host}"`;
}

// ── Envío automático al stock de Ruthina cuando cierra una conversación de venta
const RUTHINA_URL = process.env.RUTHINA_URL || 'https://compara-conejo-production.up.railway.app';

// Fotos que mandan los clientes al WhatsApp de venta -> Tutu Market (ver market-fotos.js)
const marketFotos = require('./market-fotos')(app, { EVO_URL: EVO_URL2, EVO_APIKEY: EVO_APIKEY2, EVO_INSTANCE: EVO_INSTANCE2, RUTHINA_URL, ADMIN_TOKEN });
// Filtra placeholders que a veces se cuelan si el modelo copia el formato de ejemplo
// en vez de completar el dato real (p.ej. "X", "si/no", "n/a"). Sin esto, si pasa,
// Ruthina terminaría guardando literalmente "X" como si fuera el nombre del cliente.
function limpio(v) {
  const s = String(v || '').trim();
  if (!s || /^(x|xx+|si\/no|n\/a|na|-|\.)$/i.test(s)) return '';
  return s;
}

// ── Acumulador de datos del lead ─────────────────────────────────────────────
// La IA re-emite el JSON completo de clasificación en CADA respuesta, pero a veces en
// el mensaje de cierre no vuelve a incluir un dato que sí había dado bien varios
// turnos antes (por ejemplo, el auto buscado en el Paso 1). Si solo usáramos la
// clasificación del último mensaje, ese dato se perdería aunque el cliente lo haya
// dicho clarísimo al principio. Por eso vamos guardando, turno a turno, cada campo
// que venga con un valor válido — y nunca lo borramos si un turno posterior lo manda
// vacío. Queda en disco para sobrevivir a un reinicio del servicio.
const leadsAcumuladosCache = {};
function cargarLeadAcumulado(tel, tipo) {
  const key = tipo + ':' + tel;
  if (leadsAcumuladosCache[key]) return leadsAcumuladosCache[key];
  const row = db.prepare('SELECT datos FROM leads_acumulados WHERE telefono = ? AND tipo = ?').get(tel, tipo);
  let datos = {};
  if (row) { try { datos = JSON.parse(row.datos); } catch(e) {} }
  leadsAcumuladosCache[key] = datos;
  return datos;
}
function acumularLead(tel, tipo, ld) {
  if (!ld) return cargarLeadAcumulado(tel, tipo);
  const acumulado = cargarLeadAcumulado(tel, tipo);
  for (const campo of Object.keys(ld)) {
    const valor = limpio(ld[campo]);
    if (valor) acumulado[campo] = valor; // solo pisa si el dato nuevo es válido; nunca lo vacía
  }
  db.prepare(`
    INSERT INTO leads_acumulados (telefono, tipo, datos, updated_at) VALUES (?,?,?,?)
    ON CONFLICT(telefono, tipo) DO UPDATE SET datos = excluded.datos, updated_at = excluded.updated_at
  `).run(tel, tipo, JSON.stringify(acumulado), Date.now());
  return acumulado;
}

async function enviarAStock(ld, tel, nombreWA) {
  try {
    if (!ld) return;
    const modelo = limpio(ld.modelo) || limpio(ld.vehiculo);
    if (!modelo) { console.log('[STOCK] No se envía: sin modelo/vehiculo identificado para', tel); return; }
    const marca = limpio(ld.marca);
    const nombreCliente = limpio(ld.nombre) || limpio(nombreWA);
    const body = {
      marca: marca || 'Sin especificar',
      modelo,
      version: limpio(ld.version),
      anio: limpio(ld.anio),
      km: (ld.km || '').toString().replace(/\D/g, '') || 0,
      precio: (ld.monto || '').toString().replace(/[^\d]/g, '') || '',
      moneda: 'ARS',
      estado: 'A revisar',
      notas: `Cargado automático desde bot de venta WhatsApp. Precio pedido por el vendedor (${nombreCliente || 'sin nombre'}), sujeto a tasación e inspección de Tutu.`,
      ubicacion: `${nombreCliente || 'Sin nombre'} - ${tel}`,
      telefono: tel
    };
    const r = await fetch(`${RUTHINA_URL}/api/stock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const data = await r.json();
    if (data.ok) console.log(`[STOCK] Auto de ${tel} enviado a Ruthina (${data.accion}):`, marca, modelo);
    else console.error('[STOCK] Error de Ruthina al guardar:', data.error);
  } catch(e) { console.error('[STOCK] Error enviando a Ruthina:', e.message); }
}

// ── Envío automático del lead al panel de clientes de Ruthina cuando cierra una
// conversación de compra (distinto del stock: acá va al buscador de clientes/matches)
async function enviarALead(ld, tel, nombreWA, opts = {}) {
  try {
    ld = ld || {};
    const abandonado = !!opts.abandonado;
    // Un lead abandonado se carga igual, con lo que haya; el cierre normal sigue exigiendo auto
    const modelo = limpio(ld.vehiculo) || (abandonado ? 'Sin especificar' : '');
    if (!modelo) { console.log('[LEAD] No se envía: sin auto identificado para', tel); return; }
    const nombre = limpio(ld.nombre) || limpio(nombreWA) || (abandonado ? 'Sin nombre (' + tel + ')' : '');
    if (!nombre) { console.log('[LEAD] No se envía: sin nombre identificado para', tel); return; }
    const esSi = v => ['si','sí','true','yes'].includes(String(v || '').trim().toLowerCase());
    const notasBase = [ld.financiacion ? 'Financiación: ' + limpio(ld.financiacion) : '', ld.cuota ? 'Cuota: ' + limpio(ld.cuota) : '', limpio(ld.comentario)].filter(Boolean).join(' | ');
    const aviso = abandonado
      ? `⚠️ LEAD INCOMPLETO: el cliente dejó la conversación sin terminar${opts.horas ? ' (hace ' + opts.horas + ' h)' : ''}. Contactarlo para completar los datos.` + (opts.ultimoMensaje ? ` Su último mensaje: "${opts.ultimoMensaje}".` : '')
      : '';
    const body = {
      nombre, telefono: tel,
      dni: limpio(ld.dni),
      sexo: /^(m|f)$/i.test(limpio(ld.sexo)) ? limpio(ld.sexo).toUpperCase() : '',   // lo deduce el bot por la charla; Ruthina lo usa para armar el CUIL
      modelo,
      anio: limpio(ld.anio),
      presupuesto: (ld.presupuesto || '').toString().replace(/[^\d]/g, '') || '',
      notas: [aviso, notasBase].filter(Boolean).join(' | '),
      tiene_permuta: esSi(ld.tiene_permuta) ? 'si' : 'no',
      auto_permuta: esSi(ld.tiene_permuta) ? limpio(ld.permuta_detalle) : '',
      tiene_garantes: esSi(ld.tiene_garantes) ? 'si' : 'no',
      nombre_garante: esSi(ld.tiene_garantes) ? limpio(ld.nombre_garante) : '',
      dni_garante: esSi(ld.tiene_garantes) ? limpio(ld.dni_garante) : ''
    };
    // Si ya habíamos cargado a este cliente (por ejemplo como incompleto), se actualiza esa
    // misma tarjeta en vez de crear un duplicado
    const previo = db.prepare('SELECT ruthina_id FROM lead_envios WHERE telefono = ? AND tipo = ?').get(tel, 'compra');
    if (previo && previo.ruthina_id) {
      try {
        const pr = await fetch(`${RUTHINA_URL}/api/clientes/${previo.ruthina_id}`, {
          method: 'PATCH', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ nombre: body.nombre, dni: body.dni, sexo: body.sexo, modelo: body.modelo, anio: body.anio, presupuesto: body.presupuesto, notas: body.notas,
            tiene_permuta: body.tiene_permuta, auto_permuta: body.auto_permuta, tiene_garantes: body.tiene_garantes, nombre_garante: body.nombre_garante, dni_garante: body.dni_garante })
        });
        const pd = await pr.json();
        if (pr.ok && pd.updated !== 0) {
          console.log(`[LEAD] Cliente de ${tel} ACTUALIZADO en Ruthina (id ${previo.ruthina_id}):`, nombre, modelo);
          db.prepare('UPDATE lead_envios SET enviado_at = ?, origen = ? WHERE telefono = ? AND tipo = ?').run(Date.now(), abandonado ? 'abandono' : 'cierre', tel, 'compra');
          return true;
        }
        console.log(`[LEAD] La tarjeta ${previo.ruthina_id} ya no existe en Ruthina, se crea una nueva`);
      } catch(e) { console.error('[LEAD] No se pudo actualizar, se crea una nueva:', e.message); }
    }
    const r = await fetch(`${RUTHINA_URL}/api/clientes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const data = await r.json();
    if (r.ok) {
      console.log(`[LEAD] Cliente de ${tel} enviado a Ruthina${abandonado ? ' (INCOMPLETO)' : ''}:`, nombre, modelo);
      db.prepare(`INSERT INTO lead_envios (telefono, tipo, ruthina_id, origen, enviado_at) VALUES (?,?,?,?,?)
        ON CONFLICT(telefono, tipo) DO UPDATE SET ruthina_id = excluded.ruthina_id, origen = excluded.origen, enviado_at = excluded.enviado_at`)
        .run(tel, 'compra', data.id || null, abandonado ? 'abandono' : 'cierre', Date.now());
      return true;
    }
    console.error('[LEAD] Error de Ruthina al guardar:', data.error);
  } catch(e) { console.error('[LEAD] Error enviando a Ruthina:', e.message); }
  return false;
}

// ── Conversaciones abandonadas ───────────────────────────────────────────────
// Mucha gente escribe "busco un auto" (o contesta algunas preguntas) y se va. Si pasan
// ABANDONO_HORAS sin que la conversación se haya cerrado, se carga igual como lead con
// lo que se haya juntado, marcado como INCOMPLETO para que un vendedor lo contacte.
const ABANDONO_HORAS = parseFloat(process.env.ABANDONO_HORAS || '24');
const ABANDONO_MAX_DIAS = parseFloat(process.env.ABANDONO_MAX_DIAS || '7'); // no rescatar conversaciones más viejas que esto
const ABANDONO_CADA_MIN = 15;
let barriendoAbandonados = false;
async function barrerAbandonados() {
  if (barriendoAbandonados) return;
  barriendoAbandonados = true;
  try {
    const limite = Date.now() - ABANDONO_HORAS * 3600 * 1000;
    const filas = db.prepare(`
      SELECT a.telefono, a.tipo, a.datos, a.updated_at
      FROM leads_acumulados a
      LEFT JOIN conversaciones_cerradas c ON c.telefono = a.telefono AND c.tipo = a.tipo
      LEFT JOIN lead_envios e ON e.telefono = a.telefono AND e.tipo = a.tipo
      WHERE a.updated_at < ?
        AND (c.cerrada_at IS NULL OR c.cerrada_at < a.updated_at)
        AND (e.enviado_at IS NULL OR e.enviado_at < a.updated_at)
        AND a.updated_at > ?
      ORDER BY a.updated_at ASC LIMIT 30
    `).all(limite, Date.now() - ABANDONO_MAX_DIAS * 86400000);
    for (const f of filas) {
      if (esNumeroDePrueba(f.telefono)) {
        // los números de prueba no generan leads
        db.prepare(`INSERT INTO lead_envios (telefono, tipo, ruthina_id, origen, enviado_at) VALUES (?,?,?,?,?)
          ON CONFLICT(telefono, tipo) DO UPDATE SET enviado_at = excluded.enviado_at`).run(f.telefono, f.tipo, null, 'prueba', Date.now());
        continue;
      }
      let ld = {}; try { ld = JSON.parse(f.datos) || {}; } catch(e) {}
      const horas = Math.round((Date.now() - f.updated_at) / 3600000);
      const tabla = f.tipo === 'venta' ? 'mensajes_venta' : 'mensajes';
      const ult = db.prepare(`SELECT contenido, nombre FROM ${tabla} WHERE telefono = ? AND direccion = 'entrante' AND contenido NOT IN ('[foto]') ORDER BY id DESC LIMIT 1`).get(f.telefono);
      const ultimoMensaje = ult && ult.contenido ? ult.contenido.replace(/\s+/g, ' ').slice(0, 160) : '';
      const nombreWA = ult && ult.nombre && ult.nombre !== f.telefono ? ult.nombre : '';
      let ok = false;
      if (f.tipo === 'venta') {
        if (limpio(ld.modelo) || limpio(ld.vehiculo)) { await enviarAStock(ld, f.telefono, nombreWA); ok = true; }
        else console.log(`[ABANDONO] Venta de ${f.telefono} sin auto identificado: no hay nada que cargar al stock`);
        db.prepare(`INSERT INTO lead_envios (telefono, tipo, ruthina_id, origen, enviado_at) VALUES (?,?,?,?,?)
          ON CONFLICT(telefono, tipo) DO UPDATE SET enviado_at = excluded.enviado_at, origen = excluded.origen`).run(f.telefono, 'venta', null, ok ? 'abandono' : 'abandono-vacio', Date.now());
      } else {
        ok = await enviarALead(ld, f.telefono, nombreWA, { abandonado: true, horas, ultimoMensaje });
        // si falló el envío no se marca: se reintenta en la próxima pasada
      }
      if (ok) console.log(`[ABANDONO] ${f.tipo} de ${f.telefono} cargado a Ruthina (sin actividad hace ${horas} h)`);
    }
  } catch(e) { console.error('[ABANDONO] Error en el barrido:', e.message); }
  finally { barriendoAbandonados = false; }
}

function auth(req, res, next) {
  const token = req.headers['x-admin-token'] || req.query.token;
  if (token !== ADMIN_TOKEN) return res.status(401).json({ error: 'No autorizado' });
  next();
}

// ── EVOLUTION API HELPERS ─────────────────────────────────────────────────────
function evoHeaders() {
  return { 'Content-Type': 'application/json', 'apikey': EVO_APIKEY };
}

async function evoSendText(telefono, texto) {
  const r = await fetch(`${EVO_URL}/message/sendText/${EVO_INSTANCE}`, {
    method: 'POST',
    headers: evoHeaders(),
    body: JSON.stringify({ number: '54' + telefono, text: texto })
  });
  return r.json();
}

async function evoSendText2(telefono, texto) {
  const url = `${EVO_URL2}/message/sendText/${EVO_INSTANCE2}`;
  // Agregar 9 para celulares argentinos si no lo tiene
  const numFmt = telefono.startsWith('9') ? '54' + telefono : '549' + telefono;
  const body = { number: numFmt, text: texto };
  console.log('[EVO2] Enviando a:', url, '| number:', body.number, '| apikey:', EVO_APIKEY2.slice(0,8));
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'apikey': EVO_APIKEY2 },
    body: JSON.stringify(body)
  });
  const result = await r.json();
  console.log('[EVO2] Respuesta:', JSON.stringify(result).slice(0,100));
  return result;
}

async function evoStatus2() {
  try {
    const r = await fetch(`${EVO_URL2}/instance/connectionState/${EVO_INSTANCE2}`, { headers: { 'apikey': EVO_APIKEY2 } });
    const d = await r.json();
    return d.instance?.state || 'unknown';
  } catch(e) { return 'error'; }
}

async function evoSendImage(telefono, imageBase64, caption) {
  const r = await fetch(`${EVO_URL}/message/sendMedia/${EVO_INSTANCE}`, {
    method: 'POST',
    headers: evoHeaders(),
    body: JSON.stringify({
      number: '54' + telefono,
      mediatype: 'image',
      media: imageBase64,
      caption: caption || ''
    })
  });
  return r.json();
}

async function evoStatus() {
  try {
    const r = await fetch(`${EVO_URL}/instance/connectionState/${EVO_INSTANCE}`, { headers: evoHeaders() });
    const d = await r.json();
    return d.instance?.state || 'unknown';
  } catch(e) { return 'error'; }
}


// ── AUDIOS: entender (voz → texto) y responder con voz (texto → voz) ─────────
// Opciones GRATIS (sin tarjeta):
//   Entender audios  → GROQ_API_KEY   (console.groq.com, Whisper gratis: ~2.000 audios por día)
//   Responder en voz → GEMINI_API_KEY (aistudio.google.com, voz de Gemini gratis con cupo diario limitado;
//                       si se acaba el cupo el bot contesta en texto, no se cae nada)
// Opción paga (más simple, centavos por audio): OPENAI_API_KEY sirve para las dos cosas.
//   AUDIO_STT_PROVIDER = groq | openai   (por defecto: groq si hay GROQ_API_KEY, si no openai)
//   AUDIO_TTS_PROVIDER = gemini | openai (por defecto: gemini si hay GEMINI_API_KEY, si no openai)
//   AUDIO_ENTENDER  = si | no                  (por defecto si)
//   RESPONDER_AUDIO = espejo | siempre | no    (por defecto espejo: si el cliente manda audio, el bot contesta con audio)
//   AUDIO_VOZ       = voz (Gemini: Kore, Aoede, Puck, Charon… · OpenAI: nova, shimmer, alloy…)
//   AUDIO_STT_MODEL / AUDIO_TTS_MODEL = para cambiar de modelo
//   AUDIO_MAX_CHARS = largo máximo de una respuesta para mandarla en audio (por defecto 600; si es más larga va en texto)
const OPENAI_API_KEY  = process.env.OPENAI_API_KEY || '';
const GROQ_API_KEY    = process.env.GROQ_API_KEY || '';
const GEMINI_API_KEY  = process.env.GEMINI_API_KEY || '';
const STT_PROVIDER    = (process.env.AUDIO_STT_PROVIDER || (GROQ_API_KEY ? 'groq' : 'openai')).toLowerCase();
const TTS_PROVIDER    = (process.env.AUDIO_TTS_PROVIDER || (GEMINI_API_KEY ? 'gemini' : 'openai')).toLowerCase();
const HAY_STT = STT_PROVIDER === 'groq' ? !!GROQ_API_KEY : !!OPENAI_API_KEY;
const HAY_TTS = TTS_PROVIDER === 'gemini' ? !!GEMINI_API_KEY : !!OPENAI_API_KEY;
const AUDIO_ENTENDER  = (process.env.AUDIO_ENTENDER || 'si').toLowerCase() !== 'no';
const RESPONDER_AUDIO = (process.env.RESPONDER_AUDIO || 'espejo').toLowerCase();
const AUDIO_VOZ       = process.env.AUDIO_VOZ || (TTS_PROVIDER === 'gemini' ? 'Kore' : 'nova');
const AUDIO_STT_MODEL = process.env.AUDIO_STT_MODEL || (STT_PROVIDER === 'groq' ? 'whisper-large-v3-turbo' : 'whisper-1');
const AUDIO_TTS_MODEL = process.env.AUDIO_TTS_MODEL || (TTS_PROVIDER === 'gemini' ? 'gemini-2.5-flash-preview-tts' : 'gpt-4o-mini-tts');
const AUDIO_MAX_CHARS = Math.max(100, Number(process.env.AUDIO_MAX_CHARS || 600));
console.log(`[AUDIO] entender: ${AUDIO_ENTENDER && HAY_STT ? STT_PROVIDER + ' (' + AUDIO_STT_MODEL + ')' : 'APAGADO'} · responder: ${RESPONDER_AUDIO !== 'no' && HAY_TTS ? TTS_PROVIDER + ' (' + AUDIO_TTS_MODEL + ', modo ' + RESPONDER_AUDIO + ')' : 'APAGADO'}`);

// baja el audio desde Evolution (base64) → { buffer, mimetype }
async function evoBajarAudio(baseUrl, apikey, instancia, msg, body) {
  let b64 = msg.message?.base64 || msg.base64 || body?.data?.base64 || '';
  let mime = msg.message?.audioMessage?.mimetype || 'audio/ogg';
  if (!b64) {
    const r = await fetch(`${baseUrl}/chat/getBase64FromMediaMessage/${instancia}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'apikey': apikey },
      body: JSON.stringify({ message: { key: msg.key }, convertToMp4: false }), timeout: 30000
    });
    const d = await r.json();
    if (!r.ok || !d.base64) throw new Error('Evolution no devolvió el audio: ' + JSON.stringify(d).slice(0, 150));
    b64 = d.base64; mime = d.mimetype || mime;
  }
  return { buffer: Buffer.from(String(b64).replace(/^data:[^,]+,/, ''), 'base64'), mimetype: String(mime).split(';')[0] };
}

// voz → texto (Groq u OpenAI: misma API)
async function transcribirAudio(buffer, mimetype) {
  if (!HAY_STT) throw new Error('Falta ' + (STT_PROVIDER === 'groq' ? 'GROQ_API_KEY' : 'OPENAI_API_KEY'));
  if (typeof FormData === 'undefined' || typeof Blob === 'undefined') throw new Error('Este Node no tiene FormData nativo (usar Node 18+)');
  const ext = /mpeg|mp3/.test(mimetype) ? 'mp3' : /mp4|m4a/.test(mimetype) ? 'm4a' : /wav/.test(mimetype) ? 'wav' : /webm/.test(mimetype) ? 'webm' : 'ogg';
  const fd = new FormData();
  fd.append('file', new Blob([buffer], { type: mimetype || 'audio/ogg' }), 'audio.' + ext);
  fd.append('model', AUDIO_STT_MODEL);
  fd.append('language', 'es');
  fd.append('prompt', 'Conversación por WhatsApp con una concesionaria de autos usados en Córdoba, Argentina: Tutu Automotores. Palabras: permuta, prendario, Bancor, Banco Nación, Galicia, CUIL, DNI, cuotas, anticipo, kilómetros, patente, Etios, Onix, Cronos, Hilux.');
  const url = STT_PROVIDER === 'groq' ? 'https://api.groq.com/openai/v1/audio/transcriptions' : 'https://api.openai.com/v1/audio/transcriptions'
  const r = await globalThis.fetch(url, {
    method: 'POST', headers: { Authorization: 'Bearer ' + (STT_PROVIDER === 'groq' ? GROQ_API_KEY : OPENAI_API_KEY) }, body: fd, signal: AbortSignal.timeout(60000)
  });
  const d = await r.json();
  if (!r.ok) throw new Error(STT_PROVIDER + ' transcripción: ' + ((d.error && d.error.message) || r.status));
  return String(d.text || '').trim();
}

// texto → voz (OpenAI) → base64 (mp3)
function textoParaVoz(t) {
  return String(t || '').replace(/https?:\/\/\S+/g, '').replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}]/gu, '')
    .replace(/[*_`#>~]/g, '').replace(/\s+/g, ' ').trim();
}
// PCM 16 bits mono → WAV (Gemini devuelve PCM crudo; Evolution lo convierte a nota de voz con encoding:true)
function pcmAWav(pcm, rate = 24000) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVE', 8); h.write('fmt ', 12);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}
async function textoAVoz(texto) {
  if (!HAY_TTS) throw new Error('Falta ' + (TTS_PROVIDER === 'gemini' ? 'GEMINI_API_KEY' : 'OPENAI_API_KEY'));
  if (TTS_PROVIDER === 'gemini') {
    const r = await globalThis.fetch(`https://generativelanguage.googleapis.com/v1beta/models/${AUDIO_TTS_MODEL}:generateContent`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': GEMINI_API_KEY },
      body: JSON.stringify({
        contents: [{ parts: [{ text: 'Decí en español rioplatense (Argentina), con tono cálido, natural y amable, como un asesor de ventas de una concesionaria: ' + texto }] }],
        generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: AUDIO_VOZ } } } }
      }), signal: AbortSignal.timeout(60000)
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error('Gemini voz ' + r.status + ': ' + ((d.error && d.error.message) || '').slice(0, 150));
    const part = (((d.candidates || [])[0] || {}).content || {}).parts || [];
    const inline = (part.find(x => x.inlineData) || {}).inlineData;
    if (!inline || !inline.data) throw new Error('Gemini no devolvió audio');
    const m = /rate=(\d+)/.exec(inline.mimeType || '');
    return pcmAWav(Buffer.from(inline.data, 'base64'), m ? Number(m[1]) : 24000).toString('base64');
  }
  const body = { model: AUDIO_TTS_MODEL, voice: AUDIO_VOZ, input: texto, response_format: 'mp3' };
  if (/gpt-4o/.test(AUDIO_TTS_MODEL)) body.instructions = 'Hablá en español rioplatense (Argentina), con tono cálido, natural y amable, como un asesor de ventas de una concesionaria. Ritmo tranquilo.';
  const r = await globalThis.fetch('https://api.openai.com/v1/audio/speech', {
    method: 'POST', headers: { Authorization: 'Bearer ' + OPENAI_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(60000)
  });
  if (!r.ok) { let m = r.status; try { const d = await r.json(); m = (d.error && d.error.message) || m } catch (e) {} throw new Error('OpenAI voz: ' + m); }
  return Buffer.from(await r.arrayBuffer()).toString('base64');
}

// manda una nota de voz por Evolution
async function evoSendAudio(baseUrl, apikey, instancia, numero, base64) {
  const r = await fetch(`${baseUrl}/message/sendWhatsAppAudio/${instancia}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'apikey': apikey },
    body: JSON.stringify({ number: numero, audio: base64, delay: 1500, encoding: true }), timeout: 60000
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('Evolution sendWhatsAppAudio ' + r.status + ': ' + JSON.stringify(d).slice(0, 150));
  return d;
}

// Audio del cliente → texto. Devuelve '' si no se pudo.
async function audioATexto(canal, baseUrl, apikey, instancia, msg, body) {
  if (!AUDIO_ENTENDER || !HAY_STT) { console.log(`[${canal}] audio recibido pero no hay clave para entenderlo (GROQ_API_KEY u OPENAI_API_KEY) o AUDIO_ENTENDER=no`); return ''; }
  try {
    const { buffer, mimetype } = await evoBajarAudio(baseUrl, apikey, instancia, msg, body);
    const txt = await transcribirAudio(buffer, mimetype);
    console.log(`[${canal}] 🎤 audio transcripto (${Math.round(buffer.length / 1024)} KB): ${txt.slice(0, 80)}`);
    return txt;
  } catch (e) { console.error(`[${canal}] no pude transcribir el audio:`, e.message); return ''; }
}

// Respuesta del bot: por audio si corresponde, si no (o si falla) por texto. Devuelve 'audio' | 'texto'.
async function enviarRespuestaBot(canal, respuesta, viaAudio, enviarTexto, baseUrl, apikey, instancia, numero) {
  const hablar = HAY_TTS && (RESPONDER_AUDIO === 'siempre' || (RESPONDER_AUDIO === 'espejo' && viaAudio));
  const limpio = textoParaVoz(respuesta);
  if (hablar && limpio && !/https?:\/\//.test(respuesta) && limpio.length <= AUDIO_MAX_CHARS) {
    try {
      const b64 = await textoAVoz(limpio);
      await evoSendAudio(baseUrl, apikey, instancia, numero, b64);
      console.log(`[${canal}] 🔊 respuesta enviada como audio (${limpio.length} caracteres)`);
      return 'audio';
    } catch (e) { console.error(`[${canal}] falló el audio, mando texto:`, e.message); }
  }
  await enviarTexto();
  return 'texto';
}

// ── WEBHOOK — mensajes entrantes de Evolution API ─────────────────────────────
app.post('/webhook/evolution', async (req, res) => {
  res.sendStatus(200); // responder rapido
  if (String(process.env.COMPRA_BOT || '').toLowerCase() === 'off') return; // este número ya no se usa: atiende ARA en el número único
  try {
    const body = req.body;
    if (!body || body.event !== 'messages.upsert') return;
    if (esEventoAjeno(body, EVO_INSTANCE, 'BOT')) return;
    const msg = body.data;
    if (!msg || msg.key?.fromMe) return;
    if (msg.key?.remoteJid?.endsWith('@g.us')) return; // ignorar grupos
    if (esMensajeDuplicado(msg.key?.id, 'compra')) { console.log('[BOT] Mensaje duplicado ignorado:', msg.key?.id); return; }
    console.log('[BOT] evento de ' + datosDeOrigen(body));

    const jid = msg.key.remoteJid;
    const tel = jid.replace('@s.whatsapp.net','').replace('@c.us','').replace(/[^0-9]/g,'').replace(/^54/,'');
    if (!tel || tel.length < 8) return;

    // Si la conversacion fue cerrada hace menos de 30 dias, ignorar (persistente en disco)
    if (!esNumeroDePrueba(tel) && estaCerradaDB(tel, 'compra')) {
      console.log(`[BOT] Ignorando mensaje de ${tel} - conversacion cerrada`);
      return;
    }
    const esImagen = !!msg.message?.imageMessage;
    const esAudio  = !!msg.message?.audioMessage;
    let contenido = msg.message?.conversation || msg.message?.extendedTextMessage?.text || msg.message?.imageMessage?.caption || '';
    // Si es imagen sin texto igual continuar el flujo
    if (!esImagen && !esAudio && (!contenido || contenido.length > 2000)) return;

    // Audio del cliente: se transcribe y sigue el flujo como si hubiera escrito
    let viaAudio = false;
    if (esAudio && !contenido) {
      const txt = await audioATexto('BOT', EVO_URL, EVO_APIKEY, EVO_INSTANCE, msg, body);
      if (!txt) {
        await evoSendText(tel, 'No pude escuchar bien tu audio 🙏 ¿Me lo escribís por acá?').catch(() => {});
        return;
      }
      contenido = txt.slice(0, 2000); viaAudio = true;
    }

    const tipo = esImagen ? 'imagen' : viaAudio ? 'audio' : 'texto';
    const nombre = msg.pushName || tel;
    const contacto = db.prepare("SELECT nombre FROM contacts WHERE telefono = ?").get(tel);
    const nombreFinal = contacto?.nombre || nombre;

    // Cooldown: solo aplica a imagenes para evitar procesar multiples fotos seguidas
    const ahora = Date.now();
    if (esImagen && cooldowns[tel] && ahora - cooldowns[tel] < COOLDOWN_MS) {
      db.prepare("INSERT INTO mensajes (telefono, nombre, direccion, contenido, tipo) VALUES (?,?,?,?,?)").run(tel, nombreFinal, 'entrante', contenido || '[foto]', tipo);
      return;
    }
    if (esImagen) cooldowns[tel] = ahora;

    db.prepare("INSERT INTO mensajes (telefono, nombre, direccion, contenido, tipo) VALUES (?,?,?,?,?)").run(tel, nombreFinal, 'entrante', viaAudio ? '🎤 ' + contenido : (contenido || '[foto]'), tipo);
    console.log(`[MSG] <- ${nombreFinal} (${tel}): ${(viaAudio ? '🎤 ' : '') + (contenido||'[foto]').slice(0,50)}`);

    // Actualizar timestamp y cancelar recontacto
    ultimoMensaje[tel] = Date.now();
    programarRecontacto(tel, 'compra');

    // Si el cliente no escribió en más de 12 horas, limpiar historial (nueva conversación)
    const tiempoUltimo = ultimoMensaje[tel + '_prev'] || 0;
    if (Date.now() - tiempoUltimo > RETOMA_MS && conversaciones[tel] && conversaciones[tel].length > 0) {
      console.log(`[RETOMA] ${tel} - más de 12hs, nueva conversación`);
      delete conversaciones[tel];
    }
    ultimoMensaje[tel + '_prev'] = Date.now();

    // Si es imagen, enviar mensaje especial al bot para que continúe el flujo
    const mensajeParaBot = esImagen ? '[El cliente envió una foto]' : contenido;

    // Llamar al bot
    if (!conversaciones[tel]) conversaciones[tel] = [];
    conversaciones[tel].push({ role: 'user', content: mensajeParaBot });
    if (conversaciones[tel].length > 30) conversaciones[tel] = conversaciones[tel].slice(-30);
    // la API exige que el historial arranque con un mensaje del cliente
    while (conversaciones[tel].length > 1 && conversaciones[tel][0].role !== 'user') conversaciones[tel].shift();

    const mensajesRecortados = conversaciones[tel].map(m => ({ role: m.role, content: m.content.slice(0,500) }));
    const resp = await fetch(`${TUTU_BOT_URL}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: mensajesRecortados, sessionId: 'wa_' + tel, datosConocidos: cargarLeadAcumulado(tel, 'compra') }),
      timeout: 30000
    });
    const data = await resp.json();
    if (data.error) throw new Error(data.error);
    const respuesta = data.message;
    if (!respuesta) return;

    const leadCompra = acumularLead(tel, 'compra', data.lead);

    conversaciones[tel].push({ role: 'assistant', content: respuesta });
    const viaSalida = await enviarRespuestaBot('BOT', respuesta, viaAudio, () => evoSendText(tel, respuesta.replace(/\n+/g, ' ').trim()), EVO_URL, EVO_APIKEY, EVO_INSTANCE, '54' + tel);
    db.prepare("INSERT INTO mensajes (telefono, nombre, direccion, contenido, tipo) VALUES (?,?,?,?,?)").run(tel, nombreFinal, 'saliente', viaSalida === 'audio' ? '🔊 ' + respuesta : respuesta, viaSalida);
    console.log(`[BOT] -> ${nombreFinal}: ${respuesta.slice(0,60)}`);
    // Detectar si la conversacion cerro para NO enviar recontacto
    const FRASES_CIERRE = ['solo nos contactaremos', 'si encontramos una propuesta', 'gracias por tu tiempo', 'muchas gracias por', 'te vamos a contactar', 'nos pondremos en contacto'];
    const convCerrada = FRASES_CIERRE.some(f => respuesta.toLowerCase().includes(f));
    if (convCerrada) {
      // Cancelar recontacto y marcar como cerrada (persistente)
      if (recontactoTimer[tel]) { clearTimeout(recontactoTimer[tel]); delete recontactoTimer[tel]; }
      if (!esNumeroDePrueba(tel)) marcarCerradaDB(tel, 'compra');
      console.log(`[BOT] Conversacion cerrada para ${tel} - sin recontacto ni respuesta futura`);
      await enviarALead(leadCompra, tel, nombreFinal);
      if (esNumeroDePrueba(tel)) resetearNumeroDePrueba(tel, 'compra');
    } else {
      programarRecontacto(tel, 'compra');
    }

  } catch(e) { console.error('[WEBHOOK] Error:', e.message); }
});

// ── WP STATUS (usando Evolution API) ─────────────────────────────────────────
// ── Webhook Bot de VENTA ─────────────────────────────────────────────────────
app.post('/webhook/venta', async (req, res) => {
  res.sendStatus(200);
  if (String(process.env.VENTA_BOT || '').toLowerCase() === 'off') return; // el número de consignas lo atiende ARA en el CRM
  try {
    const body = req.body;
    if (!body || body.event !== 'messages.upsert') return;
    if (esEventoAjeno(body, EVO_INSTANCE2, 'VENTA')) return;
    const msg = body.data;
    if (!msg || msg.key?.fromMe) return;
    if (msg.key?.remoteJid?.endsWith('@g.us')) return;
    if (esMensajeDuplicado(msg.key?.id, 'venta')) { console.log('[VENTA] Mensaje duplicado ignorado:', msg.key?.id); return; }
    console.log('[VENTA] evento de ' + datosDeOrigen(body));
    const esImagen = !!msg.message?.imageMessage;
    const esAudio  = !!msg.message?.audioMessage;
    let contenido = msg.message?.conversation || msg.message?.extendedTextMessage?.text || msg.message?.imageMessage?.caption || '';
    if (!esImagen && !esAudio && (!contenido || contenido.length > 2000)) return;
    const tel = msg.key.remoteJid.replace('@s.whatsapp.net','').replace('@c.us','').replace(/[^0-9]/g,'').replace(/^54/,'');
    if (!tel || tel.length < 8) return;

    // Toda foto va al Tutu Market, aunque la charla esté cerrada (no frena la respuesta del bot)
    if (esImagen) marketFotos.subirFoto(msg, tel);

    // Si la conversacion de venta ya fue cerrada, ignorar (esto faltaba del todo antes)
    if (!esNumeroDePrueba(tel) && estaCerradaDB(tel, 'venta')) {
      console.log(`[VENTA] Ignorando mensaje de ${tel} - conversacion cerrada`);
      return;
    }

    // Audio del cliente: se transcribe y sigue el flujo como si hubiera escrito
    let viaAudio = false;
    if (esAudio && !contenido) {
      const txt = await audioATexto('VENTA', EVO_URL2, EVO_APIKEY2, EVO_INSTANCE2, msg, body);
      if (!txt) {
        await evoSendText2(tel, 'No pude escuchar bien tu audio 🙏 ¿Me lo escribís por acá?').catch(() => {});
        return;
      }
      contenido = txt.slice(0, 2000); viaAudio = true;
    }

    const ahoraV = Date.now();
    if (esImagen && cooldowns['v_'+tel] && ahoraV - cooldowns['v_'+tel] < COOLDOWN_MS) return;
    if (esImagen) cooldowns['v_'+tel] = ahoraV;
    const nombre = msg.pushName || tel;
    const mensajeParaBot = esImagen ? '[El cliente envió una foto]' : contenido;
    db.prepare("INSERT INTO mensajes_venta (telefono, nombre, direccion, contenido, tipo) VALUES (?,?,?,?,?)").run(tel, nombre, 'entrante', viaAudio ? '🎤 ' + contenido : (contenido || '[foto]'), esImagen ? 'imagen' : viaAudio ? 'audio' : 'texto');
    console.log(`[VENTA] <- ${nombre} (${tel}): ${mensajeParaBot.slice(0,50)}`);

    // Actualizar timestamp y programar recontacto
    ultimoMensaje['v_'+tel] = Date.now();
    programarRecontacto(tel, 'venta');
    // Historial de conversacion de venta por numero
    if (!conversaciones['v_'+tel]) conversaciones['v_'+tel] = [];
    conversaciones['v_'+tel].push({ role: 'user', content: mensajeParaBot });
    if (conversaciones['v_'+tel].length > 20) conversaciones['v_'+tel] = conversaciones['v_'+tel].slice(-20);
    const mensajesVenta = conversaciones['v_'+tel].map(m => ({ role: m.role, content: m.content.slice(0,500) }));

    try {
      // Reintentar una vez si la API de Anthropic devuelve "saturado" (pico pasajero)
      async function llamarBotVenta() {
        const r = await fetch(`${TUTU_VENTA_URL}/api/chat`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ messages: mensajesVenta, sessionId: 'wa_venta_' + tel }),
          signal: AbortSignal.timeout(30000)
        });
        const d = await r.json();
        if (d.error && /overloaded/i.test(JSON.stringify(d.error))) {
          console.log('[VENTA BOT] Anthropic saturado, reintentando en 2s...');
          await new Promise(res => setTimeout(res, 2000));
          const r2 = await fetch(`${TUTU_VENTA_URL}/api/chat`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ messages: mensajesVenta, sessionId: 'wa_venta_' + tel }),
            signal: AbortSignal.timeout(30000)
          });
          return await r2.json();
        }
        return d;
      }
      const data = await llamarBotVenta();
      if (data.error) throw new Error(typeof data.error === 'string' ? data.error : JSON.stringify(data.error));
      const respuesta = data.message;
      if (!respuesta) return;
      const leadVenta = acumularLead(tel, 'venta', data.lead);
      conversaciones['v_'+tel].push({ role: 'assistant', content: respuesta });
      const numVenta = tel.startsWith('9') ? '54' + tel : '549' + tel;
      const viaSalidaV = await enviarRespuestaBot('VENTA', respuesta, viaAudio, () => evoSendText2(tel, respuesta.replace(/\n+/g, ' ').trim()), EVO_URL2, EVO_APIKEY2, EVO_INSTANCE2, numVenta);
      db.prepare("INSERT INTO mensajes_venta (telefono, nombre, direccion, contenido, tipo) VALUES (?,?,?,?,?)").run(tel, nombre, 'saliente', viaSalidaV === 'audio' ? '🔊 ' + respuesta : respuesta, viaSalidaV);
      console.log(`[VENTA BOT] -> ${nombre}: ${respuesta.slice(0,60)}`);
      // Detectar cierre para NO enviar recontacto, y mandar el auto a Ruthina
      const FRASES_CIERRE_V = ['si tenemos un comprador', 'muchas gracias por la info', 'gracias por la info', 'consignacion', 'consignación', 'te contactamos'];
      const convCerradaV = FRASES_CIERRE_V.some(f => respuesta.toLowerCase().includes(f));
      if (convCerradaV) {
        if (recontactoTimer[tel]) { clearTimeout(recontactoTimer[tel]); delete recontactoTimer[tel]; }
        if (!esNumeroDePrueba(tel)) marcarCerradaDB(tel, 'venta');
        console.log(`[VENTA BOT] Conversacion cerrada para ${tel} - sin recontacto`);
        await enviarAStock(leadVenta, tel, nombre);
        if (esNumeroDePrueba(tel)) resetearNumeroDePrueba(tel, 'venta');
      } else {
        programarRecontacto(tel, 'venta');
      }
    } catch(e) { console.error('[VENTA BOT] Error:', e.message); }
  } catch(e) { console.error('[VENTA WEBHOOK] Error:', e.message); }
});

app.get('/api/wp/status', auth, async (req, res) => {
  const state = await evoStatus();
  res.json({ status: state === 'open' ? 'conectado' : state, qr: null });
});

app.post('/api/wp/connect', auth, async (req, res) => {
  try {
    const r = await fetch(`${EVO_URL}/instance/connect/${EVO_INSTANCE}`, { headers: evoHeaders() });
    const d = await r.json();
    res.json({ ok: true, msg: 'Conectar desde el panel de Evolution API', data: d });
  } catch(e) { res.json({ ok: false, error: e.message }); }
});

app.post('/api/wp/disconnect', auth, async (req, res) => {
  try {
    await fetch(`${EVO_URL}/instance/logout/${EVO_INSTANCE}`, { method: 'DELETE', headers: evoHeaders() });
    res.json({ ok: true });
  } catch(e) { res.json({ ok: false, error: e.message }); }
});

// ── BOT ───────────────────────────────────────────────────────────────────────
app.delete('/api/bot/conversacion/:telefono', auth, (req, res) => { const tel = req.params.telefono.replace(/[^0-9]/g,''); delete conversaciones[tel]; res.json({ ok: true }); });
app.get('/api/bot/conversaciones', auth, (req, res) => { res.json({ total: Object.keys(conversaciones).length, conversaciones: Object.keys(conversaciones).map(tel => ({ telefono: tel, mensajes: conversaciones[tel].length })) }); });

// ── IMAGEN ────────────────────────────────────────────────────────────────────
const imgStorage = multer.diskStorage({ destination: (req, file, cb) => cb(null, UPLOADS_DIR), filename: (req, file, cb) => cb(null, `img_${Date.now()}${path.extname(file.originalname)}`) });
const uploadImg = multer({ storage: imgStorage, limits: { fileSize: 10 * 1024 * 1024 }, fileFilter: (req, file, cb) => { if (/image\/(jpeg|jpg|png|gif|webp)/.test(file.mimetype)) cb(null, true); else cb(new Error('Solo imagenes')); } });
app.post('/api/upload-imagen', auth, uploadImg.single('imagen'), (req, res) => { if (!req.file) return res.status(400).json({ error: 'No archivo' }); res.json({ ok: true, path: req.file.filename, url: `/uploads/${req.file.filename}` }); });
app.delete('/api/upload-imagen/:filename', auth, (req, res) => { try { const fp = path.join(UPLOADS_DIR, path.basename(req.params.filename)); if (fs.existsSync(fp)) fs.unlinkSync(fp); res.json({ ok: true }); } catch(e) { res.json({ ok: false }); } });

// ── CONTACTOS ─────────────────────────────────────────────────────────────────
app.get('/api/contacts', auth, (req, res) => { const { search, status, page = 1, limit = 100 } = req.query; let q = 'SELECT * FROM contacts WHERE 1=1'; const params = []; if (search) { q += ' AND (nombre LIKE ? OR email LIKE ? OR telefono LIKE ?)'; const s = `%${search}%`; params.push(s, s, s); } if (status) { q += ' AND status = ?'; params.push(status); } const total = db.prepare(q.replace('SELECT *', 'SELECT COUNT(*) as c')).get(...params).c; q += ' ORDER BY id DESC LIMIT ? OFFSET ?'; params.push(Number(limit), (Number(page)-1)*Number(limit)); res.json({ total, page: Number(page), data: db.prepare(q).all(...params) }); });
app.post('/api/contacts', auth, (req, res) => { const { nombre, email, telefono } = req.body; if (!nombre || !telefono) return res.status(400).json({ error: 'Faltan datos' }); const tel = telefono.replace(/\D/g,''); if (tel.length < 10) return res.status(400).json({ error: 'Telefono invalido' }); try { const r = db.prepare('INSERT OR IGNORE INTO contacts (nombre, email, telefono) VALUES (?,?,?)').run(nombre, email||'', tel); res.json({ ok: true, id: r.lastInsertRowid }); } catch(e) { res.status(400).json({ error: e.message }); } });
app.put('/api/contacts/:id', auth, (req, res) => { const { nombre, email, telefono } = req.body; const tel = (telefono||'').replace(/\D/g,''); try { db.prepare('UPDATE contacts SET nombre=?, email=?, telefono=? WHERE id=?').run(nombre, email||'', tel, req.params.id); res.json({ ok: true }); } catch(e) { res.status(400).json({ error: e.message }); } });
app.delete('/api/contacts/:id', auth, (req, res) => { db.prepare('DELETE FROM contacts WHERE id = ?').run(req.params.id); res.json({ ok: true }); });
app.delete('/api/contacts', auth, (req, res) => { db.prepare('DELETE FROM contacts').run(); res.json({ ok: true }); });
const upload = multer({ storage: multer.memoryStorage() });
app.post('/api/contacts/import', auth, upload.single('file'), (req, res) => { try { const records = parse(req.file.buffer.toString('utf8'), { columns: true, skip_empty_lines: true, trim: true }); let inserted = 0, skipped = 0; const stmt = db.prepare('INSERT OR IGNORE INTO contacts (nombre, email, telefono) VALUES (?,?,?)'); db.transaction(() => { for (const row of records) { const nombre = row.nombre||row.Nombre||''; const email = row.email||row.Email||''; const tel = (row.telefono||row.Telefono||row.phone||'').toString().replace(/\D/g,''); if (!nombre || tel.length < 10) { skipped++; continue; } const r = stmt.run(nombre, email, tel); r.changes ? inserted++ : skipped++; } })(); res.json({ ok: true, inserted, skipped }); } catch(e) { res.status(400).json({ error: e.message }); } });

// ── TANDAS ────────────────────────────────────────────────────────────────────
app.get('/api/tandas', auth, (req, res) => { res.json(db.prepare('SELECT * FROM tandas ORDER BY id DESC').all()); });
app.post('/api/tandas', auth, (req, res) => { const { nombre, template, delay_segundos = 20, max_por_dia = 350, imagen_path = null, imagen_caption = 0 } = req.body; if (!nombre || (!template && !imagen_path)) return res.status(400).json({ error: 'Faltan datos' }); const pendientes = db.prepare("SELECT * FROM contacts WHERE status = 'pendiente'").all(); if (!pendientes.length) return res.status(400).json({ error: 'No hay contactos' }); const chunk = pendientes.slice(0, max_por_dia); const r = db.prepare('INSERT INTO tandas (nombre, template, imagen_path, imagen_caption, delay_segundos, max_por_dia, total) VALUES (?,?,?,?,?,?,?)').run(nombre, template||'', imagen_path, imagen_caption?1:0, delay_segundos, max_por_dia, chunk.length); const tandaId = r.lastInsertRowid; const stmtTC = db.prepare('INSERT INTO tanda_contactos (tanda_id, contact_id) VALUES (?,?)'); db.transaction(() => { chunk.forEach(c => stmtTC.run(tandaId, c.id)); })(); res.json({ ok: true, id: tandaId, total: chunk.length }); });
app.delete('/api/tandas/:id', auth, (req, res) => { db.prepare('DELETE FROM tanda_contactos WHERE tanda_id = ?').run(req.params.id); db.prepare('DELETE FROM tandas WHERE id = ?').run(req.params.id); res.json({ ok: true }); });
app.get('/api/tandas/:id/contactos', auth, (req, res) => { res.json(db.prepare('SELECT tc.id, tc.status, tc.enviado_at, tc.error_msg, c.nombre, c.telefono FROM tanda_contactos tc JOIN contacts c ON tc.contact_id = c.id WHERE tc.tanda_id = ? ORDER BY tc.id').all(req.params.id)); });

let activeSend = null;
app.post('/api/tandas/:id/send', auth, async (req, res) => {
  const evoState = await evoStatus();
  if (evoState !== 'open') return res.status(400).json({ error: 'WhatsApp no conectado' });
  if (activeSend) return res.status(400).json({ error: 'Ya hay envio en curso' });
  const tanda = db.prepare("SELECT * FROM tandas WHERE id = ?").get(req.params.id);
  if (!tanda) return res.status(404).json({ error: 'No encontrada' });
  const pendientes = db.prepare("SELECT tc.id as tc_id, c.nombre, c.telefono, c.email, c.id as contact_id FROM tanda_contactos tc JOIN contacts c ON tc.contact_id = c.id WHERE tc.tanda_id = ? AND tc.status = 'pendiente'").all(tanda.id);
  if (!pendientes.length) return res.status(400).json({ error: 'No hay pendientes' });
  db.prepare("UPDATE tandas SET status = 'en-curso' WHERE id = ?").run(tanda.id);
  res.json({ ok: true, total: pendientes.length });
  activeSend = { tandaId: tanda.id, total: pendientes.length, current: 0, stop: false };
  for (const c of pendientes) {
    if (activeSend.stop) break;
    const msg = tanda.template ? tanda.template.replace(/{nombre}/g, c.nombre).replace(/{telefono}/g, c.telefono).replace(/{email}/g, c.email||'') : '';
    try {
      if (tanda.imagen_path) {
        const imgFile = path.join(UPLOADS_DIR, tanda.imagen_path);
        if (!fs.existsSync(imgFile)) throw new Error('Imagen no encontrada');
        const imgBase64 = fs.readFileSync(imgFile).toString('base64');
        const ext = path.extname(tanda.imagen_path).replace('.','');
        const mediaBase64 = `data:image/${ext};base64,${imgBase64}`;
        await evoSendImage(c.telefono, mediaBase64, tanda.imagen_caption ? msg : '');
        if (!tanda.imagen_caption && msg) { await new Promise(r => setTimeout(r, 1500)); await evoSendText(c.telefono, msg); }
      } else {
        await evoSendText(c.telefono, msg);
      }
      db.prepare("UPDATE tanda_contactos SET status='enviado', enviado_at=datetime('now') WHERE id=?").run(c.tc_id);
      db.prepare("UPDATE contacts SET status='enviado' WHERE id=?").run(c.contact_id);
      db.prepare("UPDATE tandas SET enviados=enviados+1 WHERE id=?").run(tanda.id);
      db.prepare("INSERT INTO historial (tanda_id, contact_id, telefono, nombre, status) VALUES (?,?,?,?,?)").run(tanda.id, c.contact_id, c.telefono, c.nombre, 'enviado');
      db.prepare("INSERT INTO mensajes (telefono, nombre, direccion, contenido, tipo) VALUES (?,?,?,?,?)").run(c.telefono, c.nombre, 'saliente', msg||'[imagen]', tanda.imagen_path?'imagen':'texto');
      activeSend.current++;
    } catch(err) {
      db.prepare("UPDATE tanda_contactos SET status='fallido', error_msg=? WHERE id=?").run(err.message, c.tc_id);
      db.prepare("UPDATE tandas SET fallidos=fallidos+1 WHERE id=?").run(tanda.id);
      db.prepare("INSERT INTO historial (tanda_id, contact_id, telefono, nombre, status, error_msg) VALUES (?,?,?,?,?,?)").run(tanda.id, c.contact_id, c.telefono, c.nombre, 'fallido', err.message);
    }
    if (!activeSend.stop) await new Promise(r => setTimeout(r, tanda.delay_segundos * 1000));
  }
  db.prepare("UPDATE tandas SET status = CASE WHEN fallidos = 0 THEN 'completo' ELSE 'completo-con-errores' END WHERE id = ?").run(tanda.id);
  activeSend = null;
});
app.post('/api/tandas/stop', auth, (req, res) => { if (activeSend) { activeSend.stop = true; res.json({ ok: true }); } else res.json({ ok: false }); });
app.get('/api/send-status', auth, (req, res) => res.json(activeSend || { active: false }));
app.get('/api/historial', auth, (req, res) => { res.json(db.prepare('SELECT * FROM historial ORDER BY id DESC LIMIT 500').all()); });
app.delete('/api/historial', auth, (req, res) => { db.prepare('DELETE FROM historial').run(); res.json({ ok: true }); });

// ── EMAIL ─────────────────────────────────────────────────────────────────────
let emailTransporter = null;
let emailConfig = { user: '', pass: '', from_name: 'Tutu Automotores', reply_to: '' };
function buildTransporter(cfg) { return nodemailer.createTransport({ service: 'gmail', auth: { user: cfg.user, pass: cfg.pass } }); }
app.get('/api/email/config', auth, (req, res) => { res.json({ user: emailConfig.user, from_name: emailConfig.from_name, reply_to: emailConfig.reply_to, connected: !!emailTransporter }); });
app.post('/api/email/config', auth, async (req, res) => { const { user, pass, from_name, reply_to } = req.body; if (!user || !pass) return res.status(400).json({ error: 'Faltan datos' }); try { const t = buildTransporter({ user, pass }); await t.verify(); emailConfig = { user, pass, from_name: from_name||'Tutu Automotores', reply_to: reply_to||user }; emailTransporter = t; res.json({ ok: true }); } catch(e) { res.status(400).json({ error: e.message }); } });
app.post('/api/email/test', auth, async (req, res) => { if (!emailTransporter) return res.status(400).json({ error: 'No configurado' }); try { await emailTransporter.sendMail({ from: `"${emailConfig.from_name}" <${emailConfig.user}>`, to: req.body.to, subject: 'Test Tutu', html: '<h2>Funciona!</h2>' }); res.json({ ok: true }); } catch(e) { res.status(400).json({ error: e.message }); } });
app.get('/api/email/contacts', auth, (req, res) => { const { search, status, limit = 100 } = req.query; let q = 'SELECT * FROM email_contacts WHERE 1=1'; const params = []; if (search) { q += ' AND (nombre LIKE ? OR email LIKE ?)'; const s = `%${search}%`; params.push(s, s); } if (status) { q += ' AND status = ?'; params.push(status); } const total = db.prepare(q.replace('SELECT *','SELECT COUNT(*) as c')).get(...params).c; q += ' ORDER BY id DESC LIMIT ?'; params.push(Number(limit)); res.json({ total, data: db.prepare(q).all(...params) }); });
app.post('/api/email/contacts', auth, (req, res) => { const { nombre, email, telefono, tags } = req.body; if (!nombre || !email) return res.status(400).json({ error: 'Faltan datos' }); try { const r = db.prepare('INSERT OR IGNORE INTO email_contacts (nombre, email, telefono, tags) VALUES (?,?,?,?)').run(nombre, email.toLowerCase().trim(), telefono||'', tags||''); res.json({ ok: true, id: r.lastInsertRowid }); } catch(e) { res.status(400).json({ error: e.message }); } });
app.delete('/api/email/contacts/:id', auth, (req, res) => { db.prepare('DELETE FROM email_contacts WHERE id = ?').run(req.params.id); res.json({ ok: true }); });
app.delete('/api/email/contacts', auth, (req, res) => { db.prepare('DELETE FROM email_contacts').run(); res.json({ ok: true }); });
const uploadMem = multer({ storage: multer.memoryStorage() });
app.post('/api/email/contacts/import', auth, uploadMem.single('file'), (req, res) => { try { const records = parse(req.file.buffer.toString('utf8'), { columns: true, skip_empty_lines: true, trim: true }); let inserted = 0, skipped = 0; const stmt = db.prepare('INSERT OR IGNORE INTO email_contacts (nombre, email, telefono, tags) VALUES (?,?,?,?)'); db.transaction(() => { for (const row of records) { const nombre = row.nombre||row.Nombre||''; const email = (row.email||row.Email||'').toLowerCase().trim(); const telefono = (row.telefono||row.Telefono||'').toString().replace(/\D/g,''); const tags = row.tags||''; if (!nombre || !email || !email.includes('@')) { skipped++; continue; } const r = stmt.run(nombre, email, telefono, tags); r.changes ? inserted++ : skipped++; } })(); res.json({ ok: true, inserted, skipped }); } catch(e) { res.status(400).json({ error: e.message }); } });
app.post('/api/email/contacts/sync-from-wa', auth, (req, res) => { const waContacts = db.prepare("SELECT * FROM contacts WHERE email IS NOT NULL AND email != ''").all(); let imported = 0, skipped = 0; const stmt = db.prepare('INSERT OR IGNORE INTO email_contacts (nombre, email, telefono) VALUES (?,?,?)'); db.transaction(() => { for (const c of waContacts) { const r = stmt.run(c.nombre, c.email.toLowerCase().trim(), c.telefono||''); r.changes ? imported++ : skipped++; } })(); res.json({ ok: true, imported, skipped }); });
app.get('/api/email/campanas', auth, (req, res) => res.json(db.prepare('SELECT * FROM email_campanas ORDER BY id DESC').all()));
app.post('/api/email/campanas', auth, (req, res) => { const { nombre, asunto, cuerpo_html, from_name, reply_to, delay_segundos = 5, max_por_dia = 300 } = req.body; if (!nombre || !asunto || !cuerpo_html) return res.status(400).json({ error: 'Faltan datos' }); const pendientes = db.prepare("SELECT * FROM email_contacts WHERE status = 'pendiente'").all(); if (!pendientes.length) return res.status(400).json({ error: 'No hay contactos' }); const chunk = pendientes.slice(0, max_por_dia); const r = db.prepare('INSERT INTO email_campanas (nombre, asunto, cuerpo_html, from_name, reply_to, delay_segundos, max_por_dia, total) VALUES (?,?,?,?,?,?,?,?)').run(nombre, asunto, cuerpo_html, from_name||emailConfig.from_name, reply_to||emailConfig.reply_to||emailConfig.user, delay_segundos, max_por_dia, chunk.length); const campanaId = r.lastInsertRowid; const stmtCC = db.prepare('INSERT INTO email_campana_contactos (campana_id, contact_id) VALUES (?,?)'); db.transaction(() => { chunk.forEach(c => stmtCC.run(campanaId, c.id)); })(); res.json({ ok: true, id: campanaId, total: chunk.length }); });
app.delete('/api/email/campanas/:id', auth, (req, res) => { db.prepare('DELETE FROM email_campana_contactos WHERE campana_id = ?').run(req.params.id); db.prepare('DELETE FROM email_campanas WHERE id = ?').run(req.params.id); res.json({ ok: true }); });
app.get('/api/email/campanas/:id/contactos', auth, (req, res) => { res.json(db.prepare('SELECT cc.id, cc.status, cc.enviado_at, cc.error_msg, c.nombre, c.email FROM email_campana_contactos cc JOIN email_contacts c ON cc.contact_id = c.id WHERE cc.campana_id = ? ORDER BY cc.id').all(req.params.id)); });
let activeEmailSend = null;
app.post('/api/email/campanas/:id/send', auth, async (req, res) => { if (!emailTransporter) return res.status(400).json({ error: 'No configurado' }); if (activeEmailSend) return res.status(400).json({ error: 'Ya hay envio' }); const campana = db.prepare('SELECT * FROM email_campanas WHERE id = ?').get(req.params.id); if (!campana) return res.status(404).json({ error: 'No encontrada' }); const pendientes = db.prepare("SELECT cc.id as cc_id, c.nombre, c.email, c.id as contact_id FROM email_campana_contactos cc JOIN email_contacts c ON cc.contact_id = c.id WHERE cc.campana_id = ? AND cc.status = 'pendiente'").all(campana.id); if (!pendientes.length) return res.status(400).json({ error: 'No hay pendientes' }); db.prepare("UPDATE email_campanas SET status = 'en-curso' WHERE id = ?").run(campana.id); res.json({ ok: true, total: pendientes.length }); activeEmailSend = { campanaId: campana.id, total: pendientes.length, current: 0, stop: false }; for (const c of pendientes) { if (activeEmailSend.stop) break; try { await emailTransporter.sendMail({ from: `"${campana.from_name}" <${emailConfig.user}>`, replyTo: campana.reply_to||emailConfig.user, to: `"${c.nombre}" <${c.email}>`, subject: campana.asunto.replace(/{nombre}/g, c.nombre), html: campana.cuerpo_html.replace(/{nombre}/g, c.nombre).replace(/{email}/g, c.email) }); db.prepare("UPDATE email_campana_contactos SET status='enviado', enviado_at=datetime('now') WHERE id=?").run(c.cc_id); db.prepare("UPDATE email_contacts SET status='enviado' WHERE id=?").run(c.contact_id); db.prepare("UPDATE email_campanas SET enviados=enviados+1 WHERE id=?").run(campana.id); db.prepare("INSERT INTO email_historial (campana_id, contact_id, email, nombre, status) VALUES (?,?,?,?,?)").run(campana.id, c.contact_id, c.email, c.nombre, 'enviado'); activeEmailSend.current++; } catch(err) { db.prepare("UPDATE email_campana_contactos SET status='fallido', error_msg=? WHERE id=?").run(err.message, c.cc_id); db.prepare("UPDATE email_campanas SET fallidos=fallidos+1 WHERE id=?").run(campana.id); db.prepare("INSERT INTO email_historial (campana_id, contact_id, email, nombre, status, error_msg) VALUES (?,?,?,?,?,?)").run(campana.id, c.contact_id, c.email, c.nombre, 'fallido', err.message); } if (!activeEmailSend.stop) await new Promise(r => setTimeout(r, campana.delay_segundos * 1000)); } db.prepare("UPDATE email_campanas SET status = CASE WHEN fallidos = 0 THEN 'completo' ELSE 'completo-con-errores' END WHERE id = ?").run(campana.id); activeEmailSend = null; });
app.post('/api/email/campanas/stop', auth, (req, res) => { if (activeEmailSend) { activeEmailSend.stop = true; res.json({ ok: true }); } else res.json({ ok: false }); });
app.get('/api/email/send-status', auth, (req, res) => res.json(activeEmailSend || { active: false }));
app.get('/api/email/historial', auth, (req, res) => res.json(db.prepare('SELECT * FROM email_historial ORDER BY id DESC LIMIT 500').all()));
app.delete('/api/email/historial', auth, (req, res) => { db.prepare('DELETE FROM email_historial').run(); res.json({ ok: true }); });

// ── BANDEJA ───────────────────────────────────────────────────────────────────
app.get('/api/bandeja', auth, (req, res) => { res.json(db.prepare("SELECT m.telefono, m.nombre, MAX(m.created_at) as ultimo_at, (SELECT contenido FROM mensajes WHERE telefono = m.telefono ORDER BY id DESC LIMIT 1) as ultimo_msg, (SELECT direccion FROM mensajes WHERE telefono = m.telefono ORDER BY id DESC LIMIT 1) as ultima_dir, SUM(CASE WHEN m.leido = 0 AND m.direccion = 'entrante' THEN 1 ELSE 0 END) as no_leidos FROM mensajes m GROUP BY m.telefono ORDER BY ultimo_at DESC LIMIT 500").all()); });
app.get('/api/bandeja/:telefono', auth, (req, res) => { const tel = req.params.telefono.replace(/\D/g,''); const limit = Math.min(parseInt(req.query.limit)||500, 1000); db.prepare("UPDATE mensajes SET leido = 1 WHERE telefono = ? AND direccion = 'entrante'").run(tel); res.json({ msgs: db.prepare("SELECT * FROM mensajes WHERE telefono = ? ORDER BY id ASC LIMIT ?").all(tel, limit), contacto: db.prepare("SELECT * FROM contacts WHERE telefono = ?").get(tel) }); });
app.post('/api/bandeja/:telefono/send', auth, async (req, res) => {
  const tel = req.params.telefono.replace(/\D/g,'');
  const { mensaje } = req.body;
  if (!mensaje) return res.status(400).json({ error: 'Mensaje vacio' });
  try {
    await evoSendText(tel, mensaje);
    const contacto = db.prepare("SELECT nombre FROM contacts WHERE telefono = ?").get(tel);
    db.prepare("INSERT INTO mensajes (telefono, nombre, direccion, contenido, tipo) VALUES (?,?,?,?,?)").run(tel, contacto?.nombre||tel, 'saliente', mensaje, 'texto');
    res.json({ ok: true });
  } catch(e) { res.status(400).json({ error: e.message }); }
});
app.get('/api/bandeja/noleidos/count', auth, (req, res) => { res.json({ count: db.prepare("SELECT COUNT(*) as c FROM mensajes WHERE leido = 0 AND direccion = 'entrante'").get().c }); });

// ── STATS ─────────────────────────────────────────────────────────────────────
app.get('/api/stats', auth, async (req, res) => {
  const state = await evoStatus();
  res.json({ total_contacts: db.prepare('SELECT COUNT(*) as c FROM contacts').get().c, pendientes: db.prepare("SELECT COUNT(*) as c FROM contacts WHERE status='pendiente'").get().c, enviados: db.prepare("SELECT COUNT(*) as c FROM contacts WHERE status='enviado'").get().c, total_tandas: db.prepare('SELECT COUNT(*) as c FROM tandas').get().c, hoy: db.prepare("SELECT COUNT(*) as c FROM historial WHERE date(sent_at)=date('now')").get().c, wp_status: state === 'open' ? 'conectado' : state, no_leidos: db.prepare("SELECT COUNT(*) as c FROM mensajes WHERE leido=0 AND direccion='entrante'").get().c, email_contacts: db.prepare('SELECT COUNT(*) as c FROM email_contacts').get().c, email_pendientes: db.prepare("SELECT COUNT(*) as c FROM email_contacts WHERE status='pendiente'").get().c, email_enviados: db.prepare("SELECT COUNT(*) as c FROM email_contacts WHERE status='enviado'").get().c, email_hoy: db.prepare("SELECT COUNT(*) as c FROM email_historial WHERE date(sent_at)=date('now')").get().c, email_config: !!emailTransporter, bot_activo: true, bot_url: TUTU_BOT_URL, bot_conversaciones: Object.keys(conversaciones).length });
});

// ── BANDEJA VENTA ────────────────────────────────────────────────────────────
app.get('/api/bandeja-venta', auth, (req, res) => { res.json(db.prepare("SELECT m.telefono, m.nombre, MAX(m.created_at) as ultimo_at, (SELECT contenido FROM mensajes_venta WHERE telefono = m.telefono ORDER BY id DESC LIMIT 1) as ultimo_msg, (SELECT direccion FROM mensajes_venta WHERE telefono = m.telefono ORDER BY id DESC LIMIT 1) as ultima_dir, SUM(CASE WHEN m.leido = 0 AND m.direccion = 'entrante' THEN 1 ELSE 0 END) as no_leidos FROM mensajes_venta m GROUP BY m.telefono ORDER BY ultimo_at DESC LIMIT 500").all()); });
app.get('/api/bandeja-venta/:telefono', auth, (req, res) => { const tel = req.params.telefono.replace(/\D/g,''); const limit = Math.min(parseInt(req.query.limit)||500,1000); db.prepare("UPDATE mensajes_venta SET leido = 1 WHERE telefono = ? AND direccion = 'entrante'").run(tel); res.json({ msgs: db.prepare("SELECT * FROM mensajes_venta WHERE telefono = ? ORDER BY id ASC LIMIT ?").all(tel, limit), contacto: db.prepare("SELECT * FROM contacts WHERE telefono = ?").get(tel) }); });
app.post('/api/bandeja-venta/:telefono/send', auth, async (req, res) => { const tel = req.params.telefono.replace(/\D/g,''); const { mensaje } = req.body; if (!mensaje) return res.status(400).json({ error: 'Mensaje vacio' }); try { await evoSendText2(tel, mensaje); const contacto = db.prepare("SELECT nombre FROM contacts WHERE telefono = ?").get(tel); db.prepare("INSERT INTO mensajes_venta (telefono, nombre, direccion, contenido, tipo) VALUES (?,?,?,?,?)").run(tel, contacto?.nombre||tel, 'saliente', mensaje, 'texto'); res.json({ ok: true }); } catch(e) { res.status(400).json({ error: e.message }); } });
app.get('/api/bandeja-venta/noleidos/count', auth, (req, res) => { res.json({ count: db.prepare("SELECT COUNT(*) as c FROM mensajes_venta WHERE leido = 0 AND direccion = 'entrante'").get().c }); });

// ── Leads marcados como "Ya cargado" (compra/venta) ───────────────────────────
app.get('/api/leads-cargados', auth, (req, res) => {
  const { tipo } = req.query;
  if (!tipo) return res.status(400).json({ error: 'Falta tipo' });
  res.json(db.prepare('SELECT telefono, nombre, created_at FROM leads_cargados WHERE tipo = ? ORDER BY created_at DESC').all(tipo));
});
app.post('/api/leads-cargados', auth, (req, res) => {
  const { telefono, tipo, nombre } = req.body;
  if (!telefono || !tipo) return res.status(400).json({ error: 'Faltan datos' });
  const tel = telefono.replace(/\D/g, '');
  try {
    db.prepare('INSERT OR IGNORE INTO leads_cargados (telefono, tipo, nombre) VALUES (?,?,?)').run(tel, tipo, nombre || '');
    res.json({ ok: true });
  } catch(e) { res.status(400).json({ error: e.message }); }
});
app.delete('/api/leads-cargados/:tipo/:telefono', auth, (req, res) => {
  const tel = req.params.telefono.replace(/\D/g, '');
  db.prepare('DELETE FROM leads_cargados WHERE tipo = ? AND telefono = ?').run(req.params.tipo, tel);
  res.json({ ok: true });
});

app.get('/health', (_, res) => res.json({ status: 'ok', evo: EVO_URL, instance: EVO_INSTANCE }));

app.listen(PORT, () => {
  console.log(`[SERVER] Puerto ${PORT}`);
  console.log(`[ABANDONO] Los leads incompletos se cargan a Ruthina tras ${ABANDONO_HORAS} h sin actividad (variable ABANDONO_HORAS)`);
  setTimeout(barrerAbandonados, 60 * 1000);
  setInterval(barrerAbandonados, ABANDONO_CADA_MIN * 60 * 1000);
  console.log('[VERSION] tutu-wapp con filtro estricto por instancia (v7, leads abandonados, numeros de prueba: ' + NUMEROS_PRUEBA.join(',') + ')');
  console.log(`[EVO] Compra: ${EVO_URL} / instancia: ${EVO_INSTANCE}`);
  console.log(`[EVO] Venta:  ${EVO_URL2} / instancia: ${EVO_INSTANCE2}`);
  console.log(`[BOT] Tutusita: ${TUTU_BOT_URL}`);
  console.log('[WEBHOOK] Esperando mensajes en /webhook/evolution (compra) y /webhook/venta (venta)');
});
