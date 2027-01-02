import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { catalog } from './catalog.js';
import { openDb } from './db.js';
import { createAgent } from './agent.js';
import { cleanKey, createGemini, QuotaError } from './gemini.js';
import { createD360, createTwilio, createWhatsApp, d360Path, parseD360, parseTwilio, parseWebhook, validSignature, validTwilio } from './whatsapp.js';

const SORRY = `Извините, у меня технический сбой. Напишите ещё раз через минуту.\nКешіріңіз, техникалық ақау. Бір минуттан кейін қайта жазыңыз.`;
const BUSY = 'Сейчас слишком много запросов, бесплатный лимит ИИ на время исчерпан. Напишите ещё раз через пару минут.\nҚазір сұраныс көп. Екі минуттан кейін қайта жазыңызшы.';
const TOMORROW = 'Бесплатный лимит ИИ на сегодня закончился. Он обновится днём, около 13:00 по Актобе.\nБүгінгі тегін лимит бітті. Ертең қайта жазыңызшы.';
const aiState = { provider: 'none', error: null, retries: [], rejected: [] };
const waState = { d360: 'не подключён' }; // видно на /health, без ключей и текстов
const trouble = (e) => ((aiState.error = [e.status, e.reason ?? e.name].filter(Boolean).join(' ')), e instanceof QuotaError ? (e.day ? TOMORROW : BUSY) : SORRY);
const TEXT_ONLY = 'Пока я понимаю только текст. Напишите, пожалуйста, словами 🙂\nӘзірге тек мәтінді түсінемін. Сөзбен жазып жіберіңізші.';

const isWeb = (g) => /^(test|web):/.test(g);

export function createApp({ db, reply, wa, twilio, d360, notify = () => {}, cfg, debounceMs = 1500 }) {
  const chains = new Map();
  const timers = new Map();
  const channel = (g) => { const c = g.startsWith('tw:') ? twilio : /^d3u?:/.test(g) ? d360 : wa; if (!c) throw new Error('Этот канал WhatsApp сейчас не подключён'); return c; };
  const say = async (guest, text) => { if (!isWeb(guest)) await channel(guest).send(guest, text); };

  // Сообщения одного гостя обрабатываем строго по очереди, разных гостей параллельно.
  function enqueue(guest, job) {
    const next = (chains.get(guest) ?? Promise.resolve()).then(job).catch((e) => console.error('Ошибка обработки:', e.message));
    chains.set(guest, next);
    next.finally(() => { if (chains.get(guest) === next) chains.delete(guest); });
    return next;
  }
  async function processGuest(guest) {
    const batch = db.pending(guest);
    if (!batch.length) return;
    const text = batch.map((b) => b.text).join('\n');
    if (!db.getChat(guest).paused) {
      if (/^\d/.test(guest)) wa?.typing?.(batch.at(-1).wa_id).catch(() => {});
      let answer;
      try { answer = await reply(guest, text); } catch (e) {
        console.error('ИИ не ответил:', e.message);
        notify('error', null, guest, { reason: `Бот не смог ответить: ${e.message}` });
        answer = trouble(e);
      }
      db.finish(batch.map((b) => b.wa_id)); // до отправки, чтобы при сбое сети не обработать дважды
      db.log(guest, 'bot', answer);
      try { await say(guest, answer); } catch (e) {
        console.error('Не отправлено:', e.message);
        db.log(guest, 'system', 'Последний ответ не доставлен в WhatsApp');
        notify('error', null, guest, { reason: 'Ответ бота не доставлен в WhatsApp' });
      }
    } else {
      db.finish(batch.map((b) => b.wa_id));
      notify('message', null, guest, { reason: text });
    }
  }
  // Ждём полторы секунды: люди часто пишут мысль несколькими сообщениями.
  function schedule(guest) {
    clearTimeout(timers.get(guest));
    timers.set(guest, setTimeout(() => { timers.delete(guest); enqueue(guest, () => processGuest(guest)); }, debounceMs));
  }
  function incoming(m) {
    if (!db.receive(m.id, m.from, m.text ?? '')) return;
    if (m.text === null) {
      db.finish([m.id]);
      db.log(m.from, 'guest', `[${m.type}]`);
      if (!db.getChat(m.from).paused) enqueue(m.from, () => say(m.from, TEXT_ONLY));
      return;
    }
    // В демо номер WhatsApp в заказ не подставляем: по условиям хакатона данные только тестовые.
    if (!cfg.demo && !db.getGuest(m.from)?.wa) db.saveGuest(m.from, { ...(db.getGuest(m.from) ?? {}), ...(!m.from.startsWith('d3u:') && { wa: '+' + m.from.replace(/^\w+:/, '') }) });
    db.log(m.from, 'guest', m.text);
    schedule(m.from);
  }

  // Открытый веб-чат платит за каждое сообщение, поэтому ограничиваем частоту.
  const hits = new Map();
  function limited(key, max, ms) {
    const now = Date.now(), h = (hits.get(key) ?? []).filter((t) => t > now - ms);
    if (hits.size > 5000) hits.clear();
    if (h.length >= max) return true;
    hits.set(key, [...h, now]); return false;
  }
  // Бесплатный хостинг стирает базу при перезапуске. Поэтому страница хранит у себя копию разговора с подписью сервера
  // и возвращает её, если сервер всё забыл. Подделать копию нельзя: без пароля подпись не сойдётся.
  const sign = (g, data) => createHmac('sha256', `chat:${cfg.adminPassword}`).update(`${g}:${data}`).digest('hex');
  const webView = (g) => {
    const view = { messages: db.messages(g).filter((m) => m.who !== 'system').map(({ who, text }) => ({ who, text })), tickets: db.ticketsOf(g) };
    const data = JSON.stringify({ messages: view.messages.slice(-40), tickets: view.tickets, profile: db.getGuest(g) ?? {} });
    return { ...view, ...(view.messages.length && { state: { data, sign: sign(g, data) } }) };
  };
  const restore = (g, state) => {
    if (typeof state?.data !== 'string' || typeof state.sign !== 'string' || db.messages(g).length) return;
    if (timingSafeEqual(digest(state.sign), digest(sign(g, state.data)))) db.restore(g, JSON.parse(state.data));
  };

  const digest = (s) => createHash('sha256').update(String(s)).digest();
  const isStaff = (req) => {
    const pass = Buffer.from((req.headers.authorization ?? '').replace(/^Basic /, ''), 'base64').toString().split(':').slice(1).join(':');
    return !!cfg.adminPassword && timingSafeEqual(digest(pass), digest(cfg.adminPassword));
  };
  const body = (req) => new Promise((ok, bad) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => { size += c.length; if (size > 3e6) { bad(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => ok(Buffer.concat(chunks))); req.on('error', bad);
  });
  const send = (res, code, data, type = 'application/json; charset=utf-8', extra = {}) => { res.writeHead(code, { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff', ...extra }); res.end(typeof data === 'string' ? data : JSON.stringify(data)); };

  async function handle(req, res) {
    const url = new URL(req.url, 'http://x');
    const route = `${req.method} ${url.pathname}`;
    if (route === 'GET /health') return send(res, 200, { ok: true, version: process.env.RENDER_GIT_COMMIT?.slice(0, 7), uptime: Math.round(process.uptime()), memory: Math.round(process.memoryUsage().rss / 1048576), ai: aiState, whatsapp: waState });
    if (route === 'GET /webhook') {
      const q = url.searchParams;
      return cfg.verifyToken && q.get('hub.mode') === 'subscribe' && q.get('hub.verify_token') === cfg.verifyToken
        ? send(res, 200, q.get('hub.challenge') ?? '', 'text/plain') : send(res, 403, 'forbidden', 'text/plain');
    }
    if (route === 'POST /webhook') {
      const raw = await body(req);
      if (!cfg.appSecret || !validSignature(cfg.appSecret, raw, req.headers['x-hub-signature-256'])) return send(res, 401, 'bad signature', 'text/plain');
      let data; try { data = JSON.parse(raw); } catch { return send(res, 400, 'bad json', 'text/plain'); }
      parseWebhook(data, cfg.phoneId).forEach(incoming);
      return send(res, 200, 'ok', 'text/plain');
    }
    if (d360 && req.method === 'POST' && url.pathname === cfg.d360Path) {
      let data; try { data = JSON.parse(await body(req)); } catch { return send(res, 400, 'bad json', 'text/plain'); }
      parseD360(data).forEach(incoming);
      return send(res, 200, 'ok', 'text/plain');
    }
    if (route === 'POST /twilio') {
      const params = Object.fromEntries(new URLSearchParams((await body(req)).toString()));
      const self = (cfg.publicUrl || `https://${req.headers.host}`).replace(/\/$/, '') + req.url;
      if (!twilio || !validTwilio(cfg.twilioToken, self, params, req.headers['x-twilio-signature'])) return send(res, 403, 'bad signature', 'text/plain');
      const m = parseTwilio(params);
      if (m) incoming(m);
      return send(res, 200, '<Response/>', 'text/xml');
    }
    if (route === 'GET /') return send(res, 200, readFileSync(new URL('../public/chat.html', import.meta.url), 'utf8'), 'text/html; charset=utf-8');
    if (url.pathname === '/chat') { // открытый веб-чат: та же логика, что в WhatsApp
      const b = req.method === 'POST' && /^application\/json/.test(req.headers['content-type'] ?? '') ? JSON.parse((await body(req)).toString() || '{}') : { session: url.searchParams.get('session') };
      if (!/^[\w-]{20,40}$/.test(b?.session ?? '')) return send(res, 400, { error: 'Обновите страницу' });
      const g = 'web:' + b.session;
      if (req.method === 'GET') return send(res, 200, webView(g));
      restore(g, b.state);
      const text = String(b.text ?? '').trim().slice(0, 2000);
      if (!text && b.state) return send(res, 200, webView(g));
      if (!text) return send(res, 400, { error: 'Пустое сообщение' });
      if (limited(g, 10, 60e3) || limited('all', cfg.webDailyLimit ?? 1500, 864e5)) return send(res, 429, { error: 'Слишком много сообщений. Подождите минуту.' });
      await enqueue(g, async () => {
        db.log(g, 'guest', text);
        if (db.getChat(g).paused) { notify('message', null, g, { reason: text }); return; }
        let answer; try { answer = await reply(g, text); } catch (e) { console.error('ИИ не ответил:', e.message); answer = trouble(e); }
        db.log(g, 'bot', answer);
      });
      return send(res, 200, webView(g));
    }
    if (!url.pathname.startsWith('/admin')) return send(res, 404, 'not found', 'text/plain');
    if (!isStaff(req)) return send(res, 401, 'Нужен пароль', 'text/plain; charset=utf-8', { 'WWW-Authenticate': 'Basic realm="staff", charset="UTF-8"' });
    if (route === 'GET /admin') return send(res, 200, readFileSync(new URL('../public/admin.html', import.meta.url), 'utf8'), 'text/html; charset=utf-8');
    if (route === 'GET /admin/data') return send(res, 200, { tickets: db.tickets(), chats: db.chats() });
    if (route === 'GET /admin/chat') return send(res, 200, db.messages(url.searchParams.get('guest') ?? ''));
    if (req.method !== 'POST') return send(res, 404, { error: 'not found' });
    if (!/^application\/json/.test(req.headers['content-type'] ?? '')) return send(res, 415, { error: 'json' }); // защита от чужих форм
    const b = JSON.parse((await body(req)).toString() || '{}');
    const guest = String(b.guest ?? '');
    if (route === 'POST /admin/status') return send(res, ['new', 'confirmed', 'done', 'cancelled'].includes(b.status) && db.setStatus(Number(b.number), b.status) ? 200 : 400, {});
    if (route === 'POST /admin/pause') { db.pause(guest, !!b.paused, 'Диалог взял сотрудник'); return send(res, 200, {}); }
    if (route === 'POST /admin/send') {
      const text = String(b.text ?? '').trim();
      if (!text || !db.getGuest(guest)) return send(res, 400, { error: 'Пустое сообщение или нет такого гостя' });
      try { await say(guest, text); } catch (e) { return send(res, 502, { error: e.message }); }
      db.log(guest, 'staff', text); db.pause(guest, true, 'Диалог взял сотрудник');
      return send(res, 200, {});
    }
    if (route === 'POST /admin/test') { // пробный чат внутри панели, без WhatsApp
      const text = String(b.text ?? '').trim().slice(0, 4000), id = 'test:' + String(b.session ?? '1').replace(/\W/g, '').slice(0, 20);
      if (!text) return send(res, 400, { error: 'Пусто' });
      let answer;
      await enqueue(id, async () => { db.log(id, 'guest', text); try { answer = await reply(id, text); } catch (e) { answer = `Ошибка: ${e.message}`; } db.log(id, 'bot', answer); });
      return send(res, 200, { answer });
    }
    return send(res, 404, { error: 'not found' });
  }
  const server = createServer((req, res) => handle(req, res).catch((e) => { console.error(e.message); if (!res.headersSent) send(res, 500, { error: 'Ошибка сервера' }); }));
  return { server, resume: () => db.pendingGuests().forEach(schedule), idle: () => Promise.all(chains.values()) };
}

const KIND = { order: 'Новый заказ', booking: 'Заявка на бронь', handoff: 'Вопрос оператору', message: 'Сообщение гостя (бот на паузе)', error: 'Сбой' };
export function ticketText(kind, number, guest, d) {
  const head = `${KIND[kind]}${number ? ` №${number}` : ''}`;
  if (kind === 'order') return [head, ...d.parts.flatMap((g) => [`${g.restaurant}:`, ...g.lines.map((l) => `${l.name} × ${l.qty} = ${l.sum} ₸`), `Доставка: ${g.delivery_fee ? `от ${g.delivery_fee} ₸` : 'бесплатно'}`]), `Итого: ${d.total} ₸`, `${d.fulfilment === 'delivery' ? 'Доставка' : 'Самовывоз'}: ${d.address}`, `Когда: ${d.when}${d.when === d.ready_by ? '' : `, не раньше ${d.ready_by}`}`, `${d.name}, ${d.phone}`, `Оплата: ${d.payment}`, d.cutlery != null && `Приборы: ${d.cutlery}`, d.allergies.length && `ПРОВЕРИТЬ СОСТАВ, нельзя: ${d.allergies.join(', ')}`, d.diet && `О госте: ${d.diet}`, d.comment && `Комментарий: ${d.comment}`].filter(Boolean).join('\n');
  if (kind === 'booking') return [head, `${d.restaurant}, ${d.address}`, `${d.date} ${d.time}, гостей: ${d.guests}`, `${d.name}, ${d.phone}`, d.comment].filter(Boolean).join('\n');
  return `${head}\n${guest}\n${d.reason}`;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const e = process.env;
  if (!e.ADMIN_PASSWORD || e.ADMIN_PASSWORD.length < 8) { console.error('Задайте ADMIN_PASSWORD (от 8 символов) в файле .env'); process.exit(1); }
  const cfg = { adminPassword: e.ADMIN_PASSWORD, verifyToken: e.WHATSAPP_VERIFY_TOKEN, appSecret: e.WHATSAPP_APP_SECRET, phoneId: e.WHATSAPP_PHONE_ID };
  const demo = e.DEMO !== '0';
  Object.assign(cfg, { demo, twilioToken: e.TWILIO_AUTH_TOKEN, publicUrl: e.PUBLIC_URL || e.RENDER_EXTERNAL_URL, webDailyLimit: Number(e.WEB_DAILY_LIMIT) || undefined });
  const twilio = e.TWILIO_ACCOUNT_SID && e.TWILIO_AUTH_TOKEN ? createTwilio({ sid: e.TWILIO_ACCOUNT_SID, token: e.TWILIO_AUTH_TOKEN, from: e.TWILIO_FROM || undefined }) : null;
  const d360Key = cleanKey(e.D360_API_KEY);
  const d360 = d360Key ? createD360({ key: d360Key }) : null;
  if (d360) cfg.d360Path = d360Path(d360Key);
  const wa = e.WHATSAPP_TOKEN && cfg.phoneId ? createWhatsApp({ token: e.WHATSAPP_TOKEN, phoneId: cfg.phoneId, version: e.GRAPH_VERSION || undefined })
    : { send: async () => { throw new Error('WhatsApp не подключён'); }, typing: async () => {} };
  const notify = (...a) => {
    if (!e.TELEGRAM_BOT_TOKEN || !e.TELEGRAM_CHAT_ID || a[2].startsWith('test:')) return;
    fetch(`https://api.telegram.org/bot${e.TELEGRAM_BOT_TOKEN}/sendMessage`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: e.TELEGRAM_CHAT_ID, text: ticketText(...a).slice(0, 4000) }), signal: AbortSignal.timeout(15000) })
      .then((r) => { if (!r.ok) console.error('Telegram ответил', r.status); }).catch(() => console.error('Telegram недоступен'));
  };
  const db = openDb(e.DB_PATH || './storage/bot.db');
  const key = cleanKey(e.GEMINI_API_KEY);
  const gemini = key ? createGemini({ key, onError: (x) => { aiState.retries = [...aiState.retries, `${new Date().toISOString().slice(11, 19)} ${x}`].slice(-12); }, models: e.GEMINI_MODELS?.split(',').map((x) => x.trim()).filter(Boolean) || undefined }) : null;
  const reply = createAgent({ catalog, db, notify, client: gemini ?? undefined, model: e.MODEL || undefined, effort: e.EFFORT || undefined, onReject: (x) => { aiState.rejected = [...aiState.rejected, x].slice(-8); } });
  const days = Number(e.KEEP_DAYS) || 14;
  db.purge(days); setInterval(() => db.purge(days), 6 * 3600e3).unref();
  const app = createApp({ db, reply, wa, twilio, d360, notify, cfg });
  const port = Number(e.PORT) || 3000;
  app.server.listen(port, () => {
    console.log(`Бот запущен. Чат: http://localhost:${port}  Панель: http://localhost:${port}/admin  Блюд в базе: ${catalog.items.length}`);
    if (d360 && !cfg.publicUrl) console.log('360dialog: нужен PUBLIC_URL, иначе сообщения не придут.');
    if (d360 && cfg.publicUrl) d360.setWebhook(cfg.publicUrl).then(() => { waState.d360 = 'подключён'; console.log('360dialog подключён. Напишите боту в WhatsApp.'); }).catch((x) => { waState.d360 = `ошибка ${x.message.match(/ответил (\d+)/)?.[1] ?? ''}`.trim(); console.error('360dialog не подключился:', x.message); });
    if (!twilio && !d360 && !(e.WHATSAPP_TOKEN && cfg.phoneId && cfg.appSecret && cfg.verifyToken)) console.log('WhatsApp пока не подключён, работает веб-чат.');
    aiState.keyLength = key.length; // обрезанный при копировании ключ видно по длине
    aiState.provider = gemini ? 'gemini' : e.ANTHROPIC_API_KEY ? 'claude' : 'none';
    console.log(gemini ? 'ИИ: Google Gemini' : e.ANTHROPIC_API_KEY ? 'ИИ: Claude' : 'Нет GEMINI_API_KEY или ANTHROPIC_API_KEY: бот не сможет отвечать.');
    app.resume();
  });
  for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => { app.server.close(); app.idle().finally(() => { db.close(); process.exit(0); }); setTimeout(() => process.exit(0), 20000).unref(); });
}
