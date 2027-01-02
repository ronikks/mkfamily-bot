// Что гость просил, на что согласился и от чего отказался. Решает код по словам гостя, а не языковая модель.
const L = 'а-яёәғқңөұүһіa-z';
const has = (words) => new RegExp(`(?<![${L}])(?:${words})(?![${L}])`, 'i');
const YES = has('да|ага|угу|ок|окей|давай|давайте|хорошо|конечно|добавь|добавьте|добавляй|добавляйте|беру|берем|берём|бери|возьму|возьмем|возьмём|согласен|согласна|согласны|подходит|устраивает|оформляй|оформляйте|оформи|оформите|верно|первый|первое|первую|первая|второй|второе|вторую|вторая|оба|обе|можно|пойдет|пойдёт|супер|отлично|ия|иа|иә|йа|жарайды|болады|жаксы|жақсы|косыныз|қосыңыз|косып|қосып|косайык|қосайық|дұрыс|дурыс|аламын|аламыз|алайын|бірінші|биринши|екінші|екинши');
const NO = has('нет|не|неа|жоқ|жок|емес|без');
const DROP = has('не надо|не нужно|не нужен|не нужна|не нужны|не хочу|не хотим|не буду|не будем|не бери|не берите|не добавляй|не добавляйте|не добавлять|убери|уберите|убрать|удали|удалите|отмени|отмените|исключи|исключите|откажусь|отказываюсь|керек емес|қажет емес|кажет емес|алып таста|алып тастаңыз|алып тастаныз|қоспа|коспа|қоспаңыз|коспаныз');
const ONLY = new RegExp(`(?<![${L}])(?:только|лишь|тек)(?![${L}])(?!\\s+(?:не|без)(?![${L}]))|(?<![${L}])(?:ғана|гана)(?![${L}])`, 'i');
const OTHER = has('друг(?:ой|ое|ую|ие|ого)|ещ[её]|вариант\\S*|подешевле|дешевле|подороже|замени|замените|поменяй|поменяйте|вместо|посоветуй|посоветуйте|предложи|предложите|подбери|подберите|собери|соберите|накорми|накормите|бюджет\\S*|басқа|баска|арзан\\S*|ұсын\\S*|усын\\S*|нұсқа\\S*|нуска\\S*|ауыстыр\\S*');

const SAME = { шай: 'чай', шәй: 'чай', чая: 'чай', чаю: 'чай', чаи: 'чай', палау: 'плов', палоу: 'плов', пилав: 'плов', cola: 'кола', coca: 'кока' };
const STOP = new Set(['для', 'или', 'как', 'что', 'это', 'мне', 'нам', 'нас', 'вас', 'ещё', 'еще', 'его', 'под', 'при', 'про', 'все', 'всё', 'два', 'две', 'три', 'дом', 'двоих', 'троих', 'обед', 'ужин', 'город', 'мини', 'сет', 'набор', 'комбо', 'порция', 'порции', 'блюда', 'блюдо', 'меню', 'персон', 'горячие', 'холодные', 'основные', 'мясо', 'мяса', 'мясом', 'соус', 'соусом', 'сыр', 'сыром', 'овощами', 'острый', 'острая', 'острое', 'большой', 'маленький', 'домашний', 'турецкая', 'японская', 'азия', 'кухня', 'сладости', 'детское', 'family', 'тамак', 'тамақ']);
const strip = (w) => w.replace(/(?<=[а-яёәғқңөұүһі]{4})(?:ами|ями|ов|ев|ой|ей|ом|ем|ам|ах|дың|дын|ның|нын|тың|тын|лар|лер|дар|дер|тар|тер|ды|ді|ты|ті|ни|ны|ні|мен|бен|пен|а|я|ы|и|у|ю|е|о)$/, '').replace(/(?<=[а-яё]{3})[аяыиуюео]$/, '');
export const stems = (s) => [...new Set((s.toLowerCase().replace(/ к чаю/g, '').match(new RegExp(`[${L}]{3,}`, 'g')) ?? []).map((w) => SAME[w] ?? w).filter((w) => !STOP.has(w)).map(strip))];
const plain = (s) => s.toLowerCase().replace(/[«»"*]/g, '').replace(/\s+/g, ' ');

const textOf = (m) => (typeof m.content === 'string' ? m.content : m.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n'));
const parse = (s) => { try { return JSON.parse(s); } catch { return null; } };

/** Разбирает разговор: реплики гостя с предыдущим ответом бота, блюда из прошлых расчётов и предложенные допродажи. */
function read(history, text, results) {
  const turns = []; let shown = '';
  for (const m of history) {
    if (m.role === 'assistant') { const t = textOf(m); if (t) shown = t; } else if (m.role === 'user' && typeof m.content === 'string' && !m.content.startsWith('[Проверка')) { turns.push({ text: m.content, shown: plain(shown) }); shown = ''; }
  }
  turns.push({ text, shown: plain(shown) });
  const quoted = new Set(), offered = new Set(); let total = null;
  const collect = (r, past) => {
    if (!r) return;
    for (const g of [...(r.parts ?? []), ...(r.sets ?? []).map((s) => ({ lines: s.items }))]) if (past) for (const l of g.lines) quoted.add(l.id);
    if (past) for (const c of [...(r.combos ?? []), ...(r.cheapest_for_all ? [r.cheapest_for_all] : [])]) quoted.add(c.id);
    for (const u of [r.upsell, ...(r.sets ?? []).map((s) => s.upsell), ...(r.not_added ?? [])]) if (u) offered.add(u.id);
    if (past && r.parts) total = r.total;
  };
  for (const m of history) if (m.role === 'user' && Array.isArray(m.content)) for (const b of m.content) if (b.type === 'tool_result' && !b.is_error) collect(parse(b.content), true);
  for (const s of results) collect(parse(s), false);
  return { turns, quoted, offered, total };
}

/** Что гость решил про одно блюдо: 'yes', 'no' или undefined, если ничего не говорил. */
function decision(x, items, turns) {
  const mine = stems(`${x.name} ${/апит|салат|десерт|суп|донер|бургер|пицц|лимонад/i.test(x.category) ? x.category : ''}`);
  const hit = (s, words = mine) => stems(s).some((w) => words.includes(w));
  let out;
  for (const t of turns) {
    const parts = t.text.split(/[,.;!?\n]|(?<![а-яё])(?:но|а)(?![а-яё])/i).filter((p) => p.trim());
    const refused = parts.some((p) => (DROP.test(p) && hit(p)) || [...p.matchAll(/(?<![а-яё])без\s+(\S+(?:\s+\S+)?)/gi)].some((m) => hit(m[1], mine.slice(0, 1))));
    if (refused) { out = 'no'; continue; }
    if (hit(t.text)) { out = 'yes'; continue; }
    // «только плов»: остаётся то, что гость назвал, если хоть одно такое блюдо есть в заказе.
    if (ONLY.test(t.text) && items.some((y) => y !== x && stems(`${y.name} ${y.category}`).some((w) => stems(t.text).includes(w)))) { out = 'no'; continue; }
    if (YES.test(t.text) && !NO.test(t.text) && t.shown.includes(plain(x.name))) out = 'yes';
  }
  return out;
}

/**
 * Делит корзину на то, что можно считать заказом, и то, чего гость не просил.
 * history: разговор до текущей реплики, text: текущая реплика, results: ответы функций в этом ходе.
 */
export function splitCart(cat, items, history, text, results = []) {
  const { turns, quoted, offered } = read(history, text, results), xs = items.map((i) => cat.byId.get(i.id)).filter(Boolean);
  const asksOther = OTHER.test(text), keep = [], drop = [];
  for (const i of items) {
    const x = cat.byId.get(i.id), d = x && decision(x, xs, turns);
    const why = d === 'no' ? 'refused' : d === 'yes' || !x || quoted.has(i.id) ? '' : offered.has(i.id) || (quoted.size && !asksOther) ? 'not_asked' : '';
    if (why) drop.push({ ...i, why }); else keep.push(i);
  }
  return keep.length ? { keep, drop } : { keep: items, drop: [] };
}
export const lastTotal = (history) => read(history, '', []).total;

/** В каких ресторанах есть то, что назвал гость, а в каких нет: «чай» есть только в Traveler's Coffee. */
export function menuFacts(cat, text) {
  const facts = [];
  for (const w of stems(text)) {
    const found = cat.items.filter((x) => x.price && stems(x.name).includes(w));
    const where = new Map();
    for (const x of found) if (!where.has(x.restaurant) || where.get(x.restaurant).price > x.price) where.set(x.restaurant, x);
    if (!where.size || where.size > 6) continue;
    const name = (id) => cat.restaurants.get(id).name;
    facts.push(`«${w}» по названиям блюд: есть в ${[...where].map(([id, x]) => `${name(id)} (от ${x.price} ₸, ${x.name})`).join(', ')}; в названиях нет у ${cat.info.restaurants.filter((r) => !where.has(r.id)).map((r) => r.name).join(', ')}`);
    if (facts.length === 3) break;
  }
  return facts;
}

const DISCOUNT = /скидк|промокод|жеңілдік|женилдик|жеңілдет|женилдет|бесплатно|даром|уступ/i;
const DELIVERY = /(?:доставк|курьер)[^.!?]*(?:почему|платн|бесплатн|сколько|стоит|дорог|цен|убер|за что)|(?:почему|платн|бесплатн|сколько|стоит|дорог|за что)[^.!?]*(?:доставк|курьер)|жеткіз[^.!?]*(?:неге|ақылы|тегін|қанша)|жеткиз[^.!?]*(?:неге|акылы|тегин|канша)|(?:неге|ақылы|акылы|тегін|тегин|қанша|канша)[^.!?]*жетк[іи]з/i;
/** Просьба о скидке или вопрос о доставке: в ответе обязательно должны быть настоящие цифры. */
export function moneyQuestion(text) { return DISCOUNT.test(text) ? 'discount' : DELIVERY.test(text) ? 'delivery' : ''; }
