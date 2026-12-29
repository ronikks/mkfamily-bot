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
  const d = cat.info.delivery, prices = new Set(cat.items.flatMap((x) => [x.price, x.old_price, x.old_price && x.old_price - x.price]).filter(Boolean));
  const ok = new Set([d.fee, d.city_free_from, d.suburb_free_from, ...(said.match(/\d{1,3}(?:[ \u00a0\u202f]\d{3})+|\d+/g) ?? []).map(toInt)]);
  for (const m of said.matchAll(/(\d+(?:[.,]\d+)?)\s*(?:к(?![а-яё])|k\b|тыс|мың|мын)/gi)) ok.add(Math.round(parseFloat(m[1].replace(',', '.')) * 1000));
  const computed = new Set([...results.matchAll(/"(?:subtotal|total|new_total|sum|delivery_fee|to_free_delivery|budget_left|saving)":(-?\d+)/g)].map((m) => Math.abs(m[1])));
  const totals = new Set([...results.matchAll(/"(?:subtotal|total|new_total)":(\d+)/g)].map((m) => Number(m[1])));
  const errors = [];
  // Цена сразу после названия блюда должна быть ценой именно этого блюда (или кратной ей).
  const byName = new Map();
  // Если в ответе назван один ресторан, цена должна быть именно из его меню: «Греческий» есть в двух.
  const only = mentioned(text), items = only.length === 1 ? cat.items.filter((x) => x.restaurant === only[0]) : cat.items;
  for (const x of items) for (const n of new Set([x.name.toLowerCase().replace(/[«»"]/g, ''), core(x.name)])) byName.set(n, [...new Set([...(byName.get(n) ?? []), x.price])]);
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
