import { stems } from './consent.js';

// Проверка ответа перед отправкой: ни одной цены, которой нет в базе или в расчётах кода.
const NUM = /(\d{1,3}(?:[ \u00a0\u202f]\d{3})+|\d+)\s*(?:₸|тг(?![а-яё])|тенге|теңге)/gi;
const toInt = (s) => Number(s.replace(/\D/g, ''));
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Названия ресторанов в тексте. Afsona Family ищем раньше, чем AFSONA.
const NAMES = [['afsonafamily', /afsona\s*family|афсона\s*фэмили/gi], ['afsona', /afsona|афсона/gi], ['wokpoint', /wok\s*point/gi], ['taksim', /taksim/gi], ['friday', /friday/gi], ['cakesbakes', /nan\s*cakes|cakes\s*&\s*bakes/gi], ['sarqyt', /sarqyt|сарқыт|саркыт/gi], ['travelers', /traveler/gi]];
const mentioned = (text) => { let t = text; return NAMES.flatMap(([id, re]) => { const next = t.replace(re, ' '); const hit = next !== t; t = next; return hit ? [id] : []; }); };
const core = (name) => name.toLowerCase().replace(/^салат\s+/, '').replace(/[«»"]/g, '').trim();

/**
 * said: слова гостя (бюджет можно повторять), results: ответы функций в этом разговоре.
 * Возвращает список ошибок для ИИ, пустой список значит, что всё сходится.
 */
export function priceErrors(cat, text, { said = '', results = '' } = {}) {
  const d = cat.info.delivery, only = mentioned(text);
  // Если в ответе названы рестораны, цены берём только из их меню: «Плов» и «Греческий» есть в разных по разной цене.
  const items = only.length ? cat.items.filter((x) => only.includes(x.restaurant)) : cat.items;
  const prices = new Set(items.flatMap((x) => [x.price, x.old_price, x.old_price && x.old_price - x.price]).filter(Boolean));
  const ok = new Set([d.fee, d.city_free_from, d.suburb_free_from, ...(said.match(/\d{1,3}(?:[ \u00a0\u202f]\d{3})+|\d+/g) ?? []).map(toInt)]);
  for (const m of said.matchAll(/(\d+(?:[.,]\d+)?)\s*(?:к(?![а-яё])|k\b|тыс|мың|мын)/gi)) ok.add(Math.round(parseFloat(m[1].replace(',', '.')) * 1000));
  const computed = new Set([...results.matchAll(/"(?:subtotal|total|new_total|sum|delivery_fee|to_free_delivery|budget_left|saving)":(-?\d+)/g)].map((m) => Math.abs(m[1])));
  const totals = new Set([...results.matchAll(/"(?:subtotal|total|new_total)":(\d+)/g)].map((m) => Number(m[1])));
  const errors = [];
  // Цена сразу после названия блюда должна быть ценой именно этого блюда (или кратной ей).
  const byName = new Map();
  for (const x of items) for (const n of new Set([x.name.toLowerCase().replace(/[«»"]/g, ''), core(x.name)])) byName.set(n, [...new Set([...(byName.get(n) ?? []), x.price])]);
  // «Чайханский плов 3 390 ₸»: короткое имя «плов» подходит ко всем пловам, а точное блюдо проверяем ниже по всем словам.
  const words = items.map((x) => [stems(x.name), x.price]);
  for (const [n, p] of byName) { const w = stems(n); if (w.length === 1) byName.set(n, [...new Set([...p, ...words.filter(([ws]) => ws.includes(w[0])).map(([, price]) => price)])]); }
  let rest = text.toLowerCase().replace(/[«»"*]/g, '');
  for (const name of [...byName.keys()].sort((a, b) => b.length - a.length)) {
    if (!rest.includes(name)) continue;
    const re = new RegExp(`(?<![а-яёa-z])${escape(name)}(?![а-яёa-z])[^\\n₸;,+]{0,25}?(?<!\\d)(\\d{1,3}(?:[ \\u00a0\\u202f]\\d{3})+|\\d{3,})\\s*(?:₸|тг|тенге|теңге)`, 'g');
    rest = rest.replace(re, (all, n) => {
      const v = toInt(n);
      if (!totals.has(v) && !byName.get(name).some((p) => v % p === 0 && v / p <= 50)) errors.push(`«${name}» стоит ${byName.get(name).join(' или ')} ₸, а не ${v} ₸`);
      return ' ';
    });
  }
  // То же при другом порядке слов: «чайханский плов стоит 3 390 ₸», «3 390 ₸ (Плов чайханский)».
  const named = items.map((x) => ({ x, words: stems(x.name) })).filter((n) => n.words.length > 1), flat = text.replace(/[«»"*]/g, '');
  let from = 0;
  for (const m of flat.matchAll(NUM)) {
    const v = toInt(m[1]), end = m.index + m[0].length, inBrackets = /^\s*\(([^)\d]*)\)/.exec(flat.slice(end))?.[1] ?? '';
    for (const part of [flat.slice(from, m.index).split(/[\n;•]/).at(-1), inBrackets]) {
      const have = stems(part), hits = named.filter((n) => n.words.every((w) => have.includes(w))), most = Math.max(...hits.map((n) => n.words.length), 0), best = hits.filter((n) => n.words.length === most);
      if (best.length && !ok.has(v) && !computed.has(v) && !best.some((n) => v % n.x.price === 0 && v / n.x.price <= 50)) errors.push(`«${best[0].x.name}» стоит ${[...new Set(best.map((n) => n.x.price))].join(' или ')} ₸, а не ${v} ₸`);
    }
    from = end;
  }
  // Простая арифметика от верных сумм: блюдо с доставкой и сколько не хватает до бесплатной.
  for (const m of text.matchAll(NUM)) { const v = toInt(m[1]); if (prices.has(v) || computed.has(v)) for (const x of [v + d.fee, d.city_free_from - v, d.suburb_free_from - v]) if (x > 0) ok.add(x); }
  // Остальные суммы: цена из меню, условия доставки, слова гостя или результат расчёта.
  for (const m of rest.matchAll(NUM)) { const v = toInt(m[1]); if (!ok.has(v) && !prices.has(v) && !computed.has(v)) errors.push(`${v} ₸: такой суммы нет ни в меню, ни в расчётах`); }
  // «6 780 ₸ + 600 ₸ доставка», когда 6 780 ₸ это уже итог с доставкой.
  const subtotals = new Set([...results.matchAll(/"subtotal":(\d+)/g)].map((m) => Number(m[1])));
  for (const m of text.replace(/\*/g, '').matchAll(/(\d{1,3}(?:[ \u00a0\u202f]\d{3})+|\d{3,})\s*(?:₸|тг|тенге|теңге)?[\s,)]*(?:\+|плюс|және|и(?=\s))[^\n\d.]{0,30}(\d{1,3}(?:[ \u00a0\u202f]\d{3})+|\d+)\s*(?:₸|тг|тенге|теңге)([^\n\d.]{0,20})/gi)) {
    const v = toInt(m[1]);
    if (toInt(m[2]) % d.fee === 0 && toInt(m[2]) && /доставк|жеткіз/i.test(m[0]) && !/включ|учт|учит|кірді|кіреді/i.test(m[0]) && totals.has(v) && !subtotals.has(v) && !prices.has(v)) errors.push(`${v} ₸ это итог, доставка в нём уже есть, второй раз её не прибавляй`);
  }
  return [...new Set(errors)];
}
