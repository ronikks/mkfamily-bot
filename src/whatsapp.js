import { createHmac, timingSafeEqual } from 'node:crypto';

export function validSignature(secret, rawBody, header) {
  const want = Buffer.from('sha256=' + createHmac('sha256', secret).update(rawBody).digest('hex'));
  const got = Buffer.from(String(header ?? ''));
  return want.length === got.length && timingSafeEqual(want, got);
}

/** Достаёт входящие сообщения из уведомления Meta. text === null: тип, который бот не читает. */
export function parseWebhook(body, phoneId) {
  const out = [];
  for (const entry of body?.entry ?? []) for (const ch of entry.changes ?? []) {
    const v = ch.value ?? {};
    if (ch.field !== 'messages' || (phoneId && v.metadata?.phone_number_id !== phoneId)) continue;
    for (const m of v.messages ?? []) {
      if (!m.id || !m.from || ['reaction', 'system', 'unsupported'].includes(m.type)) continue;
      const loc = m.location;
      const text = m.text?.body ?? m.button?.text ?? m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title ?? m.image?.caption
        ?? (loc ? `Геолокация: ${[loc.name, loc.address, `${loc.latitude}, ${loc.longitude}`].filter(Boolean).join(', ')}` : null);
      out.push({ id: m.id, from: m.from, type: m.type, text: text?.slice(0, 4000) ?? null });
    }
  }
  return out;
}

export function splitText(text, max = 3900) {
  const parts = [];
  while (text.length > max) {
    let cut = text.lastIndexOf('\n', max);
    if (cut < max / 2) cut = text.lastIndexOf(' ', max);
    if (cut < max / 2) cut = max;
    parts.push(text.slice(0, cut).trim());
    text = text.slice(cut).trim();
  }
  return text ? [...parts, text] : parts;
}

export function createWhatsApp({ token, phoneId, version = 'v26.0', fetchFn = fetch }) {
  const call = async (payload) => {
    const r = await fetchFn(`https://graph.facebook.com/${version}/${phoneId}/messages`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', ...payload }), signal: AbortSignal.timeout(20000),
    });
    if (!r.ok) throw new Error(`WhatsApp ответил ${r.status}: ${(await r.text()).slice(0, 300)}`);
  };
  return {
    send: async (to, text) => { for (const body of splitText(text)) await call({ recipient_type: 'individual', to, type: 'text', text: { body, preview_url: false } }); },
    typing: (messageId) => call({ status: 'read', message_id: messageId, typing_indicator: { type: 'text' } }),
  };
}

// ---------- песочница Twilio ----------
/** Подпись Twilio: адрес вебхука + поля формы по алфавиту, HMAC-SHA1 с Auth Token (как в официальной библиотеке twilio). */
export function validTwilio(authToken, url, params, header) {
  const data = Object.keys(params).sort().reduce((s, k) => s + k + params[k], url);
  const want = Buffer.from(createHmac('sha1', authToken).update(data, 'utf8').digest('base64')), got = Buffer.from(String(header ?? ''));
  return want.length === got.length && timingSafeEqual(want, got);
}

/** Гостей Twilio помечаем «tw:», чтобы ответ ушёл через тот же канал. */
export function parseTwilio(p) {
  const from = /^whatsapp:\+(\d{8,15})$/.exec(p.From ?? '')?.[1];
  if (!from || !p.MessageSid) return null;
  const loc = p.Latitude && `Геолокация: ${[p.Label, p.Address, `${p.Latitude}, ${p.Longitude}`].filter(Boolean).join(', ')}`;
  return { id: p.MessageSid, from: 'tw:' + from, type: Number(p.NumMedia) ? 'media' : 'text', text: (p.Body || loc || null)?.slice(0, 4000) ?? null };
}

export function createTwilio({ sid, token, from = '+14155238886', fetchFn = fetch, pauseMs = 3100 }) {
  return {
    send: async (guest, text) => {
      const parts = splitText(text, 1500); // предел Twilio 1600 знаков
      for (const [i, body] of parts.entries()) {
        if (i) await new Promise((r) => setTimeout(r, pauseMs)); // песочница принимает одно сообщение в 3 секунды
        const r = await fetchFn(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
          method: 'POST', headers: { Authorization: 'Basic ' + Buffer.from(`${sid}:${token}`).toString('base64') },
          body: new URLSearchParams({ From: `whatsapp:${from}`, To: `whatsapp:+${guest.replace(/^tw:/, '')}`, Body: body }), signal: AbortSignal.timeout(20000),
        });
        if (!r.ok) throw new Error(`Twilio ответил ${r.status}: ${(await r.text()).slice(0, 300)}`);
      }
    },
  };
}

// ---------- песочница 360dialog ----------
/** 360dialog не подписывает уведомления, поэтому адрес вебхука содержит секрет, который знает только бот. */
export const d360Path = (key) => '/d360/' + createHmac('sha256', key).update('webhook').digest('hex').slice(0, 32);

/** Формат такой же, как у Meta. Если номер скрыт, вместо него приходит from_user_id. */
export function parseD360(body) {
  const copy = structuredClone(body ?? {});
  for (const entry of copy.entry ?? []) for (const ch of entry.changes ?? []) for (const m of ch.value?.messages ?? []) m.from = m.from ? 'd3:' + m.from : m.from_user_id && 'd3u:' + m.from_user_id;
  return parseWebhook(copy);
}

/** В песочнице всего 25 сообщений на ключ и один получатель, поэтому статус «печатает» не отправляем. */
export function createD360({ key, base = 'https://waba-sandbox.360dialog.io', fetchFn = fetch }) {
  const call = async (path, payload) => {
    const r = await fetchFn(base + path, { method: 'POST', headers: { 'D360-API-KEY': key, 'Content-Type': 'application/json' }, body: JSON.stringify(payload), signal: AbortSignal.timeout(20000) });
    if (!r.ok) throw new Error(r.status === 429 ? '360dialog: закончились 25 сообщений песочницы' : `360dialog ответил ${r.status}: ${(await r.text()).slice(0, 300)}`);
  };
  return {
    setWebhook: (publicUrl) => call('/v1/configs/webhook', { url: publicUrl.replace(/\/$/, '') + d360Path(key) }),
    send: async (guest, text) => {
      const [kind, id] = guest.split(/:(.*)/s);
      for (const body of splitText(text)) await call('/v1/messages', { messaging_product: 'whatsapp', recipient_type: 'individual', [kind === 'd3u' ? 'recipient' : 'to']: id, type: 'text', text: { body } });
    },
  };
}
