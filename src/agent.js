import Anthropic from '@anthropic-ai/sdk';
import { priceErrors } from './guard.js';
import { lastTotal, menuFacts, moneyQuestion, splitCart, stems } from './consent.js';
import { quote, runTool, systemPrompt, toolDefs, turnContext } from './core.js';

const NEW_CHAT_AFTER = 12 * 3600e3;
const MAX_STEPS = 12;
const CHECK = '[Проверка цен]';
const UNSURE = 'Не могу точно посчитать цену. Напишите, пожалуйста, какие блюда и сколько порций вы хотите, и я посчитаю заново.\nБағаны дәл есептей алмадым. Қай тағамнан қанша порция керек екенін жазыңызшы.';

// Набор «до суммы» сначала уточняем: если в первом сообщении нет ни слова о вкусе, код не отдаёт набор.
// Для компании и для нереального бюджета ответ нужен сразу.
const ASK = 'Гость ещё не сказал, какую еду хочет. Набор не предлагай и цены не называй. Задай одной короткой фразой вопрос: острое или не острое, какая кухня ближе, и на сколько человек, если он не назвал число. Пиши как официант: про правила, бюджетный запрос и уточнение деталей не упоминай.';
// Общие слова вроде «накорми» или «тамак керек» о вкусе не говорят.
const GENERIC = /[^а-яёәғқңөұүһі ]|(?<![а-яёәғқңөұүһі])(?:маған|маган|бізге|бизге|екі|еки|үш|уш|төрт|торт|бір|бир|адам\S*|тамақ\S*|тамак\S*|ас|бірдеңе|бирдене|бирдеме|керек|тенге\S*|тг|тыс\S*|дейін|дейин|сәлем|салем|хочу|хотим|поесть|покушать|еда|еды|еду|накорми\S*|что|нибудь|либо|то|на|до|для|нас|мне|нам|я|один|одного|двое|двоих|двоим|трое|троих|человек\S*|недорог\S*|арзан\S*|бюджет\S*|заказ\S*|привет|здравствуйте|и|за|в)(?![а-яёәғқңөұүһі])/g;
const askFirst = (input, texts, result) => {
  const quote = String(input.taste_quote ?? '').trim().toLowerCase();
  return texts.length === 1 && input.people <= 3 && (result.sets?.length > 0 || result.combos?.length > 0) && !(quote.replace(GENERIC, '').trim() && texts[0].toLowerCase().includes(quote));
};
// Модель иногда пишет обычной разметкой, а WhatsApp понимает только одну звёздочку.
const MONTHS = { ru: ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'], kk: ['қаңтар', 'ақпан', 'наурыз', 'сәуір', 'мамыр', 'маусым', 'шілде', 'тамыз', 'қыркүйек', 'қазан', 'қараша', 'желтоқсан'] };
export const tidy = (s, lang) => s.replace(/\*\*(.+?)\*\*/g, '*$1*').replace(/^[ \t]*[*-][ \t]+/gm, '• ')
  .replace(/\b20\d\d-(0[1-9]|1[0-2])-([0-3]\d)\b/g, (_, m, d) => `${Number(d)} ${MONTHS[lang === 'казахский' ? 'kk' : 'ru'][m - 1]}`).trim();

const KK = /[әғқңөұүһі]|(?<![а-яё])(?:маган|бизге|керек|емес|жок|бар ма|барма|канша|кайда|кашан|еки|екеумиз|адамга|тамак|бирдене|бирдеме|ашшы|ащы|арзан|кымбат|казакша|рахмет|рақмет|салем|жарайды|дурыс|бари|ертен|бугин|сагат|жеткиз\S*|бериниз\S*|алып кет\S*|устел|болады|болама|турады|кандай|кайсы\S*|екинши\S*|биринши\S*|пияз|балага|ия|иа|жаксы|калай|тенгеге|дейин|косып|косыныз|менин|менде|бизде)(?![а-яё])/i;
/** Язык ответа выбирает код: короткое «да» или адрес язык разговора не меняют. */
export function languageOf(texts) {
  let lang = '';
  for (const t of texts) { if (KK.test(t)) lang = 'казахский'; else if (/[а-яё]/i.test(t) && (!lang || (t.match(/[а-яё]{2,}/gi) ?? []).length >= 3 && !/\d{6,}/.test(t))) lang = 'русский'; }
  return lang;
}

/** Ошибка, если ответ написан не на языке разговора. Названия блюд бывают на любом языке, поэтому судим по нескольким словам. */
export function languageError(lang, reply) {
  const words = reply.match(/[а-яёәғқңөұүһі]{2,}/gi) ?? [], kk = words.filter((w) => /[әғқңөұүһі]/i.test(w)).length;
  if (lang === 'русский' && kk && kk / words.length > 0.25) return 'ответ написан по-казахски, а гость говорит по-русски';
  if (lang === 'казахский' && words.length >= 5 && !kk) return 'ответ написан по-русски, а гость говорит по-казахски';
  return '';
}

const digits = (s) => s.replace(/(?<=\d)[\s\u00a0\u202f](?=\d)/g, '');
/** Заказ уходит оператору, только если в прошлом ответе гость видел его итог и время. Повтор уже принятого заказа не проверяем. */
export function assertShown(order, history) {
  const last = history.findLast((m) => m.role === 'assistant')?.content ?? '';
  const seen = digits(typeof last === 'string' ? last : last.filter((b) => b.type === 'text').map((b) => b.text).join('\n'));
  const placed = history.some((m) => Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_result' && /"order_number"/.test(b.content) && b.content.includes(`"total":${order.total},`)));
  const time = order.when.slice(-5);
  if (placed || (new RegExp(`(?<!\\d)${order.total}(?!\\d)`).test(seen) && seen.includes(time))) return;
  throw new Error(`Заказ ещё не оформлен: гость не видел его целиком. Покажи блюда с ценами, доставку, итог ${order.total} ₸, адрес, время ${time}, оплату и спроси «Всё верно?». Номер заказа не называй. Оформишь после согласия гостя.`);
}

/** Запасной ответ о скидке и доставке, если модель дважды ошиблась в цифрах. Все суммы из базы. */
export function moneyAnswer(cat, about, lang, total) {
  const d = cat.info.delivery, n = (x) => String(x).replace(/\B(?=(\d{3})+$)/g, ' ') + ' ₸';
  if (lang === 'казахский') return `${about === 'discount' ? 'Өкінішке қарай, жеңілдік жасай алмаймын, бағалар мәзір бойынша. ' : ''}Қала ішінде жеткізу ${n(d.fee)}-ден, ${n(d.city_free_from)}-ден бастап тегін. Қала сыртында ${n(d.suburb_free_from)}-ден бастап тегін.${total ? ` Қазір тапсырысыңыз ${n(total)}.` : ''} Жалғастырамыз ба?`;
  return `${about === 'discount' ? 'Скидку сделать не могу, цены по меню. ' : ''}Курьер стоит от ${n(d.fee)}. По городу доставка бесплатная от ${n(d.city_free_from)}, за городом от ${n(d.suburb_free_from)}.${total ? ` Сейчас ваш заказ ${n(total)}.` : ''} Продолжим?`;
}

/** Замечания к ответу, которые не про цены: язык, цифры при отказе, список блюд для компании. */
export function replyErrors(reply, { lang = '', text = '', total = null, sets = [], dishes = [], shown = '' } = {}) {
  const errors = [languageError(lang, reply)], digit = digits(reply), about = moneyQuestion(text), money = /\d{3,}\s*(?:₸|тг|тенге|теңге)/i;
  if (about && (!money.test(digit) || (total && !new RegExp(`(?<!\\d)${total}(?!\\d)`).test(digit)))) errors.push(`в ответе ${about === 'discount' ? 'на просьбу о скидке' : 'о доставке'} нет настоящих цифр: назови ${about === 'delivery' ? 'стоимость доставки, порог бесплатной и ' : ''}${total ? `текущий итог ${total} ₸` : 'цену подходящего блюда из меню'}`);
  // Совет без цены: блюдо названо полным именем, а ни одной суммы ни сейчас, ни раньше гость не видел.
  const bare = money.test(digit) ? [] : dishes.filter((x) => stems(x.name).length > 1 && digit.toLowerCase().replace(/[«»"*]/g, '').includes(x.name.toLowerCase().replace(/[«»"]/g, '')) && !shown.includes(x.name.toLowerCase().replace(/[«»"]/g, '')));
  if (bare.length) errors.push(`назови цену каждого блюда: ${bare.slice(0, 4).map((x) => `${x.name} ${x.price} ₸`).join(', ')}`);
  const low = digit.toLowerCase(), set = sets.find((s) => low.includes(String(s.total)));
  const missing = set && set.items.filter((l) => !low.replace(/[«»"*]/g, '').split('\n').some((row) => row.includes(l.name.toLowerCase().replace(/[«»"]/g, '')) && new RegExp(`(?<!\\d)${l.qty}(?!\\d)`).test(row)));
  if (missing?.length) errors.push(`для компании нужен список всех блюд с числом порций, каждое с новой строки. Вот он:\n${set.list}`);
  return errors.filter(Boolean);
}

const past = (chat) => (Date.now() - chat.lastAt > NEW_CHAT_AFTER || chat.history.length > 300 ? [] : chat.history);

/** Один ход диалога: сообщение гостя -> ответ бота. Историю храним целиком и только дописываем в конец. */
export function createAgent({ catalog, db, notify, client = new Anthropic(), model = 'claude-opus-5-6', effort = 'medium', onReject = () => {} }) {
  const tools = toolDefs(catalog);
  const system = [{ type: 'text', text: systemPrompt(catalog), cache_control: { type: 'ephemeral', ttl: '1h' } }];
  const store = {
    getGuest: db.getGuest, saveGuest: db.saveGuest,
    saveOrder: (g, o) => { const t = db.order(g, o); if (!t.duplicate) notify('order', t.number, g, o); return t; },
    saveBooking: (g, b) => { const t = db.booking(g, b); if (!t.duplicate) notify('booking', t.number, g, b); return t; },
    handoff: (g, reason) => { const t = db.question(g, { reason }); if (!t.duplicate) notify('handoff', t.number, g, { reason }); return t; },
  };

  return async function reply(guest, text) {
    const size = past(db.getChat(guest)).length;
    try { return await turn(guest, text); } catch (e) {
      // ИИ не ответил: просьбу гостя всё равно помним, иначе следующий ответ будет без неё.
      const history = past(db.getChat(guest));
      if (history.length <= size) db.saveChat(guest, [...history, { role: 'user', content: text }]);
      throw e;
    }
  };

  async function turn(guest, text) {
    const before = past(db.getChat(guest));
    const messages = [...before, { role: 'user', content: text }, { role: 'system', content: '' }];
    const checked = { ...store, saveOrder: (g, o) => { assertShown(o, before); return store.saveOrder(g, o); } };
    let said = '', fixed = 0;
    const texts = () => messages.filter((m) => m.role === 'user' && typeof m.content === 'string' && !m.content.startsWith(CHECK)).map((m) => m.content);
    const lang = languageOf(texts());
    const total = lastTotal(before), hints = menuFacts(catalog, text), about = moneyQuestion(text);
    if (about) hints.push(`${about === 'discount' ? 'скидок нет' : 'гость спрашивает о доставке'}, назови настоящие цифры${total ? `, текущий итог ${total} ₸` : ''}`);
    messages.at(-1).content = turnContext(catalog, db.getGuest(guest) ?? {}, new Date(), hints) + (lang ? ` Отвечай на языке: ${lang}.` : '');
    const blocks = (type) => messages.flatMap((m) => (Array.isArray(m.content) ? m.content.filter((b) => b.type === type) : []));
    const newQuote = () => messages.slice(before.length).some((m) => Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_result' && !b.is_error && /"parts":/.test(b.content)));
    // Корзину проверяет код: без согласия гостя в неё не попадают ни замены, ни допродажа, ни то, от чего он отказался.
    const run = async (name, input) => {
      if (!['quote_order', 'place_order'].includes(name) || !Array.isArray(input.items)) return runTool(catalog, checked, guest, name, input);
      const now = messages.slice(before.length).flatMap((m) => (Array.isArray(m.content) ? m.content.filter((b) => b.type === 'tool_result' && !b.is_error).map((b) => b.content) : []));
      const { keep, drop } = splitCart(catalog, input.items, before, text, now);
      const names = (why) => drop.filter((d) => d.why === why).map((d) => catalog.byId.get(d.id).name).join(', ');
      if (!drop.length) return runTool(catalog, checked, guest, name, input);
      if (name === 'place_order') throw new Error(`Заказ не оформлен: гость не соглашался на ${drop.map((d) => catalog.byId.get(d.id).name).join(', ')}. Посчитай quote_order без этого, покажи верный итог и спроси «Всё верно?».`);
      const result = await runTool(catalog, checked, guest, name, { ...input, items: keep });
      const refused = names('refused'), asked = drop.filter((d) => d.why === 'not_asked');
      return {
        ...result,
        ...(refused && { removed: `Гость отказался от: ${refused}. В расчёте этого нет. Скажи, что убрал, и назови новый итог.`, upsell: null }),
        ...(asked.length && { not_added: asked.map((d) => ({ id: d.id, name: catalog.byId.get(d.id).name, price: catalog.byId.get(d.id).price, new_total: quote(catalog, { ...input, items: [...keep, { id: d.id, qty: d.qty }] }).total })), not_added_rule: 'Гость этого не просил, в расчёте этого нет. Если это замена или допродажа, предложи с ценой и спроси согласие.' }),
      };
    };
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
            const result = await run(b.name, b.input);
            results.push({ type: 'tool_result', tool_use_id: b.id, content: JSON.stringify(b.name === 'build_set' && askFirst(b.input, texts(), result) ? { ask_first: ASK } : result) });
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
        said: texts().join('\n'),
        results: blocks('tool_result').map((b) => b.content).join('\n'),
      });
      const sets = messages.slice(before.length).flatMap((m) => (Array.isArray(m.content) ? m.content.filter((b) => b.type === 'tool_result' && !b.is_error) : [])).flatMap((b) => JSON.parse(b.content).sets ?? []).filter((s) => s.list);
      const remarks = replyErrors(out || said, { lang, text, total: newQuote() ? null : total, sets, dishes: catalog.items, shown: before.filter((m) => m.role === 'assistant').flatMap((m) => m.content).map((b) => b.text ?? '').join('\n').toLowerCase().replace(/[«»"*]/g, '') });
      if (errors.length || remarks.length) onReject([...errors, ...remarks].join('; ').slice(0, 200));
      if (remarks.length && !errors.length && fixed < 2) {
        fixed++; said = '';
        messages.push({ role: 'user', content: `${CHECK} Гость ещё не видел твой ответ, исправь его: ${remarks.join('; ')}. Напиши весь ответ заново${lang ? ` на языке: ${lang}` : ''}. Об ошибке не упоминай.` });
        continue;
      }
      if (errors.length && fixed < 2) { // гость этого ответа не видел, просим исправить
        fixed++; said = '';
        messages.push({ role: 'user', content: `${CHECK} Гость ещё не видел твой ответ, в нём ошибка: ${errors.join('; ')}. Возьми верные цены из меню, суммы из quote_order и напиши весь ответ заново. Об ошибке не упоминай.` });
        continue;
      }
      const answer = !errors.length ? tidy(out || said, lang) : about ? moneyAnswer(catalog, about, lang, total) : UNSURE;
      if (errors.length) messages[messages.length - 1] = { role: 'assistant', content: [{ type: 'text', text: answer }] }; // помним то, что гость увидел
      db.saveChat(guest, messages);
      return answer;
    }
    throw new Error('Слишком много шагов подряд');
  }
}
