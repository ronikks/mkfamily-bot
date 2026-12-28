import Anthropic from '@anthropic-ai/sdk';
import { priceErrors } from './guard.js';
import { runTool, systemPrompt, toolDefs, turnContext } from './core.js';

const NEW_CHAT_AFTER = 12 * 3600e3;
const MAX_STEPS = 12;
const CHECK = '[Проверка цен]';
const UNSURE = 'Не могу точно посчитать цену. Напишите, пожалуйста, какие блюда и сколько порций вы хотите, и я посчитаю заново.\nБағаны дәл есептей алмадым. Қай тағамнан қанша порция керек екенін жазыңызшы.';

/** Один ход диалога: сообщение гостя -> ответ бота. Историю храним целиком и только дописываем в конец. */
export function createAgent({ catalog, db, notify, client = new Anthropic(), model = 'claude-opus-5-6', effort = 'medium', demo = true }) {
  const tools = toolDefs(catalog);
  const system = [{ type: 'text', text: systemPrompt(catalog, { demo }), cache_control: { type: 'ephemeral', ttl: '1h' } }];
  const store = {
    getGuest: db.getGuest, saveGuest: db.saveGuest,
    saveOrder: (g, o) => { const t = db.order(g, o); if (!t.duplicate) notify('order', t.number, g, o); return t; },
    saveBooking: (g, b) => { const t = db.booking(g, b); if (!t.duplicate) notify('booking', t.number, g, b); return t; },
    handoff: (g, reason) => { const t = db.question(g, { reason }); if (!t.duplicate) notify('handoff', t.number, g, { reason }); return t; },
  };

  return async function reply(guest, text) {
    const chat = db.getChat(guest);
    const fresh = Date.now() - chat.lastAt > NEW_CHAT_AFTER || chat.history.length > 300;
    const before = fresh ? [] : chat.history;
    const messages = [...before, { role: 'user', content: text }, { role: 'system', content: turnContext(catalog, db.getGuest(guest) ?? {}) }];
    let said = '', fixed = 0;
    const blocks = (type) => messages.flatMap((m) => (Array.isArray(m.content) ? m.content.filter((b) => b.type === type) : []));
    for (let step = 0; step < MAX_STEPS; step++) {
      const res = await client.beta.messages.create({
        model, max_tokens: 16000, system, tools, messages,
        cache_control: { type: 'ephemeral' },
        output_config: { effort },
        betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default',
      });
      const out = res.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
      if (res.stop_reason === 'tool_use') {
        if (out) said = out;
        messages.push({ role: 'assistant', content: res.content });
        const results = [];
        for (const b of res.content.filter((x) => x.type === 'tool_use')) {
          try {
            results.push({ type: 'tool_result', tool_use_id: b.id, content: JSON.stringify(await runTool(catalog, store, guest, b.name, b.input)) });
          } catch (e) {
            results.push({ type: 'tool_result', tool_use_id: b.id, is_error: true, content: e.message });
          }
        }
        messages.push({ role: 'user', content: results });
        // Сохраняем после каждого шага: если сервер упадёт после оформления, бот не забудет заказ.
        db.saveChat(guest, messages);
        continue;
      }
      if (res.stop_reason !== 'end_turn' || !(out || said)) throw new Error(`Модель остановилась: ${res.stop_reason}`);
      messages.push({ role: 'assistant', content: res.content });
      const errors = priceErrors(catalog, out || said, {
        said: messages.filter((m) => m.role === 'user' && typeof m.content === 'string' && !m.content.startsWith(CHECK)).map((m) => m.content).join('\n'),
        results: blocks('tool_result').map((b) => b.content).join('\n'),
      });
      if (errors.length && fixed < 2) { // гость этого ответа не видел, просим исправить
        fixed++; said = '';
        messages.push({ role: 'user', content: `${CHECK} Гость ещё не видел твой ответ, в нём ошибка: ${errors.join('; ')}. Возьми верные цены из меню, суммы из quote_order и напиши весь ответ заново. Об ошибке не упоминай.` });
        continue;
      }
      db.saveChat(guest, messages);
      return errors.length ? UNSURE : out || said;
    }
    throw new Error('Слишком много шагов подряд');
  };
}
