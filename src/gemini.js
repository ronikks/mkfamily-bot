// Google Gemini вместо Claude. Снаружи выглядит как клиент Anthropic: beta.messages.create(...),
// поэтому диалог в agent.js одинаков для обоих ИИ.
const API = 'https://generativelanguage.googleapis.com/v1beta/models/';
// Сначала модели с большим бесплатным лимитом, потом запасные. У каждой модели свой счётчик запросов.
export const GEMINI_MODELS = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3.8-flash', 'gemini-3.6-flash'];
const lite = (model) => /lite/.test(model); // большие модели думают дольше, поэтому им даём меньше размышлений и больше времени
const FULL_TURNS = 2; // последние реплики гостя храним вместе с вызовами функций, более старые только текстом

export class QuotaError extends Error {}

/** Ключ часто вставляют с телефона вместе с кавычками, пробелами или названием настройки. */
export const cleanKey = (s) => (s ?? '').replace(/^\s*(?:GEMINI|D360)_API_KEY\s*[=:]/i, '').replace(/[^\x21-\x7e]|["'`]/g, '');

/** История в формате Anthropic -> contents для Gemini. */
export function toContents(messages, model) {
  const isTurn = (m) => m.role === 'user' && typeof m.content === 'string' && !m.content.startsWith('[Проверка цен]');
  const turns = messages.flatMap((m, i) => (isTurn(m) ? [i] : []));
  const fullFrom = turns.at(-FULL_TURNS) ?? 0, names = new Map(), out = [];
  const push = (role, parts) => { if (!parts.length) return; if (out.at(-1)?.role === role) out.at(-1).parts.push(...parts); else out.push({ role, parts }); };
  messages.forEach((m, i) => {
    const full = i >= fullFrom;
    // Время и профиль нужны только для текущего сообщения.
    if (m.role === 'system') { if (i > (turns.at(-1) ?? 0)) push('user', [{ text: `[Служебные данные, не от гостя] ${m.content}` }]); return; }
    if (typeof m.content === 'string') return push('user', [{ text: m.content }]);
    if (m.role === 'user') return full && push('user', m.content.map((b) => ({ functionResponse: { id: b.tool_use_id, name: names.get(b.tool_use_id), response: b.is_error ? { error: b.content } : { result: JSON.parse(b.content) } } })));
    m.content.forEach((b) => b.type === 'tool_use' && names.set(b.id, b.name));
    const raw = m.content.find((b) => b.type === 'gemini');
    if (!full) return push('model', m.content.filter((b) => b.type === 'text' && b.text).map((b) => ({ text: b.text })));
    if (raw?.model === model) return push('model', raw.parts);
    let first = true; // подпись другой модели не подходит, Google разрешает пропустить проверку
    push('model', m.content.flatMap((b) => {
      if (b.type === 'text' && b.text) return [{ text: b.text }];
      if (b.type !== 'tool_use') return [];
      const part = { functionCall: { id: b.id, name: b.name, args: b.input }, ...(first && { thoughtSignature: 'skip_thought_signature_validator' }) };
      first = false; return [part];
    }));
  });
  return out;
}

export function createGemini({ key, models = GEMINI_MODELS, thinking = 'MEDIUM', hedgeMs = 6000, onError = () => {}, fetchFn = fetch, maxWaitMs = 35000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now }) {
  const blocked = new Map(); // модель -> { until, day }
  let n = 0;
  async function ask(model, p) {
    const res = await fetchFn(`${API}${model}:generateContent`, {
      method: 'POST', headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(lite(model) ? 15000 : 25000),
      body: JSON.stringify({
        systemInstruction: { parts: p.system.map((s) => ({ text: s.text })) }, contents: toContents(p.messages, model),
        tools: [{ functionDeclarations: p.tools.map((t) => ({ name: t.name, description: t.description, parametersJsonSchema: t.input_schema })) }],
        generationConfig: { maxOutputTokens: 8192, thinkingConfig: { thinkingLevel: lite(model) ? thinking : 'LOW' } },
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const details = data.error?.details ?? [];
      throw Object.assign(new Error(`Gemini ${model} ответил ${res.status}: ${String(data.error?.message ?? '').slice(0, 200)}`), {
        status: res.status, reason: details.find((d) => d.reason)?.reason ?? data.error?.status, day: JSON.stringify(details).includes('PerDay'), quota: JSON.stringify(details).match(/"quotaId":"([^"]+)"/)?.[1], wait: parseFloat(details.find((d) => d.retryDelay)?.retryDelay ?? '') * 1000 || 0,
      });
    }
    const c = data.candidates?.[0], parts = c?.content?.parts ?? [];
    const calls = parts.filter((x) => x.functionCall), text = parts.filter((x) => x.text && !x.thought).map((x) => x.text).join('').trim();
    if (!calls.length && (!text || c.finishReason === 'MALFORMED_FUNCTION_CALL')) throw Object.assign(new Error(`Gemini ${model}: пустой ответ (${c?.finishReason ?? data.promptFeedback?.blockReason ?? 'нет причины'})`), { empty: true });
    for (const x of calls) x.functionCall.id ??= `call_${now()}_${n++}`;
    return { stop_reason: calls.length ? 'tool_use' : 'end_turn', content: [...(text ? [{ type: 'text', text }] : []), ...calls.map((x) => ({ type: 'tool_use', id: x.functionCall.id, name: x.functionCall.name, input: x.functionCall.args ?? {} })), { type: 'gemini', model, parts }] };
  }
  // Одна модель: короткие повторы при перегрузке. Не вышло: запоминаем, до какого времени её не трогать.
  async function attempt(model, p) {
    for (let n = 0; ; n++) {
      try { return await ask(model, p); } catch (e) {
        if (e.empty && !n) continue;
        if (e.status === 503 && n < 2) { onError(`${model} 503`); await sleep(1500 * (n + 1)); continue; } // перегрузка обычно длится секунды
        e.fatal = e.status === 401 || e.status === 403 || /API key/i.test(e.message); // дело в ключе: другая модель не поможет
        const ms = e.status === 429 ? (e.day ? 3600e3 : e.wait || 30000) : e.status === 404 ? 600e3 : e.empty || e.status === 400 ? 0 : 5000;
        if (!e.fatal) blocked.set(model, { until: now() + ms, day: !!e.day });
        console.error(e.message);
        onError(`${model} ${e.status ?? (e.empty ? 'empty' : e.name)}${e.quota ? ' ' + e.quota : ''}${e.status === 400 ? ' ' + e.message.slice(0, 220) : ''}`);
        throw e;
      }
    }
  }
  // Если модель молчит дольше hedgeMs, параллельно спрашиваем следующую и берём первый готовый ответ.
  const round = (p) => new Promise((ok, bad) => {
    const list = models.filter((m) => (blocked.get(m)?.until ?? 0) <= now());
    let i = 0, running = 0, done = false, timer, last;
    const end = (f, x) => { if (!done) { done = true; clearTimeout(timer); f(x); } };
    const next = () => {
      clearTimeout(timer);
      if (done) return;
      if (i >= list.length) { if (!running) end(ok, { last }); return; }
      running++; timer = setTimeout(next, hedgeMs);
      attempt(list[i++], p).then((res) => end(ok, { res }), (e) => { running--; last = e; if (e.fatal) end(bad, e); else if (!running) next(); });
    };
    next();
  });
  async function create(p) {
    const start = now(); let last;
    for (;;) {
      const r = await round(p);
      if (r.res) return r.res;
      last = r.last ?? last;
      const wait = Math.min(...models.map((m) => blocked.get(m)?.until ?? 0)) - now();
      if (wait <= 0 && (last?.empty || last?.status === 400)) throw last;
      if (now() - start + wait > maxWaitMs) throw Object.assign(new QuotaError(`Все модели Gemini заняты. Последняя ошибка: ${last?.message ?? 'лимит'}`), { day: models.every((m) => blocked.get(m)?.day) });
      await sleep(Math.max(wait, 500));
    }
  }
  return { beta: { messages: { create } } };
}
