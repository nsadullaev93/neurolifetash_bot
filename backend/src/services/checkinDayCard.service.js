// Чекин одной «карточкой дня» (12.12.2026, по просьбе пользователя — вместо
// отдельного сообщения на каждое занятие). HTML-виджеты Telegram для
// обычных ботов отключены (tdlib/telegram-bot-api#947), поэтому карточка —
// обычное сообщение: текст в HTML-разметке + inline-кнопки.
//
// Здесь только оформление: из состояния дня получается текст и клавиатура.
// Состояние дня собирает checkin.service.js (настоящие чекины, префикс
// кнопок "dc") или демо /checkindemo в botController.js (префикс "cday").
//
// Цвет кнопок — поле style у InlineKeyboardButton (Bot API 9.4): "success"
// зелёная, "danger" красная, "primary" синяя. Старые клиенты Telegram его
// просто игнорируют. Telegraf 4.16 о нём не знает, поэтому кнопки
// собираются обычными объектами, а не через Markup.
//
// Состояние дня: { dateLabel, note?, mode, items: [{ id?, rev?, time, name,
// status: done|no|other|wait|future, by?, reason?, other?, notes?, editing? }] }.
// mode — что открыто в этой копии: main | reason | other | pick | notepick.

const ICON = { done: '✅', no: '❌', other: '🔄', wait: '⏳', future: '⚪' };

const DAY_REASONS = [
  ['trainer_absent', 'Специалист отсутствовал'],
  ['sick', 'Болезнь'],
  ['holiday', 'Праздник'],
  ['reschedule', 'Перенос'],
  ['none', 'Без причины'],
];

const WEEKDAYS = ['Воскресенье', 'Понедельник', 'Вторник', 'Среда', 'Четверг', 'Пятница', 'Суббота'];
const MONTHS = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];

// «Пятница, 12 декабря» — дата занятий хранится полуночью UTC.
function dayLabel(date) {
  const d = new Date(date);
  return `${WEEKDAYS[d.getUTCDay()]}, ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
}

function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function isMarked(item) {
  return item.status === 'done' || item.status === 'no' || item.status === 'other';
}

// На какое занятие сейчас действуют кнопки: то, отметку которого правят
// («Изменить»), иначе самое раннее, ждущее ответа.
function currentItem(day) {
  return day.items.find((i) => i.editing) || day.items.find((i) => i.status === 'wait') || null;
}

// Заметки к занятию (как «📝 Заметка» в Mini App — SessionNote, попадают в
// «Дневник»). В карточке — последняя, обрезанная, и число остальных: текст
// карточки должен уместиться в 4096 символов Telegram.
const NOTE_PREVIEW = 70;

function noteLine(item) {
  const notes = item.notes || [];
  if (notes.length === 0) return null;
  const last = notes[notes.length - 1];
  const text = last.length > NOTE_PREVIEW ? `${last.slice(0, NOTE_PREVIEW - 1)}…` : last;
  const more = notes.length > 1 ? ` <i>(ещё ${notes.length - 1})</i>` : '';
  return `      📝 <i>${escapeHtml(text)}</i>${more}`;
}

function statusLine(item) {
  const head = `${ICON[item.status]} <b>${escapeHtml(item.time)} ${escapeHtml(item.name)}</b>`;
  const by = item.by ? ` · <i>${escapeHtml(item.by)}</i>` : '';
  switch (item.status) {
    case 'done':
      return `${head} — было${by}`;
    case 'no':
      return `${head} — не было (${escapeHtml(item.reason)})${by}`;
    case 'other':
      return `${head} — провёл(а) ${escapeHtml(item.other)}${by}`;
    case 'wait':
      return `${head} — ждёт ответа`;
    default:
      return `${ICON.future} ${escapeHtml(item.time)} ${escapeHtml(item.name)} — ещё не закончилось`;
  }
}

function itemLine(item) {
  const note = noteLine(item);
  return note ? `${statusLine(item)}\n${note}` : statusLine(item);
}

// К каким занятиям можно написать заметку: ко всем, что уже закончились
// (отмеченным и ждущим ответа), но не к будущим.
function noteCandidates(day) {
  return day.items.map((item, idx) => ({ item, idx })).filter(({ item }) => item.status !== 'future');
}

// Первая строка — то, что видно в уведомлении на телефоне. Пока есть
// занятие, ждущее ответа, она — вопрос о нём (как в прежних чекинах:
// «⏳ 17:20 Ли — занятие состоялось?»), а дата и счётчик — ниже.
function dayCardText(day) {
  const marked = day.items.filter(isMarked).length;
  const total = day.items.length;
  const cur = currentItem(day);
  const date = escapeHtml(day.dateLabel);
  let head;
  if (cur && cur.editing) {
    head = [
      `✏️ <b>${escapeHtml(cur.time)} ${escapeHtml(cur.name)} — изменить отметку</b>`,
      `📅 ${date} · отмечено ${marked} из ${total}`,
    ];
  } else if (cur) {
    head = [
      `⏳ <b>${escapeHtml(cur.time)} ${escapeHtml(cur.name)} — занятие состоялось?</b>`,
      `📅 ${date} · отмечено ${marked} из ${total}`,
    ];
  } else if (marked === total) {
    head = [`✅ <b>День отмечен · ${date}</b>`, `Отмечено ${marked} из ${total}`];
  } else {
    head = [`📅 <b>${date}</b>`, `Отмечено ${marked} из ${total}`];
  }
  const lines = [...head, '', ...day.items.map(itemLine)];
  if (day.note) lines.push('', `<i>${escapeHtml(day.note)}</i>`);
  return lines.join('\n');
}

function btn(text, data, style) {
  const b = { text, callback_data: data };
  if (style) b.style = style;
  return b;
}

// Ссылка на занятие в callback_data: id из базы (настоящие чекины) или
// порядковый номер (демо). Для кнопок, которые пишут отметку, — ещё токен
// ревизии занятия: если к нажатию его уже отметил кто-то другой, токен не
// совпадёт, и отметка не перезапишется молча (см. checkin.rev).
function ref(item, idx) {
  return item.id != null ? String(item.id) : String(idx);
}
function revPart(item) {
  return item.rev ? `:${item.rev}` : '';
}

// prefix — начало callback_data ("dc" настоящие, "cday" демо). Все данные
// короче 64 байт. trainers — [{ id, name }] для «Провёл другой специалист»;
// bulk — показать «🏠 Сегодня не идём».
function dayCardKeyboard(day, prefix, { trainers = [], extraRows = [], bulk = false } = {}) {
  const cur = currentItem(day);
  const curIdx = cur ? day.items.indexOf(cur) : -1;
  const back = [btn('← Назад', `${prefix}:back`)];
  let rows;
  if (day.mode === 'reason' && cur) {
    rows = DAY_REASONS.map(([key, label]) => [btn(label, `${prefix}:r:${key}:${ref(cur, curIdx)}${revPart(cur)}`)]);
    rows.push(back);
  } else if (day.mode === 'other' && cur) {
    const list = trainers.filter((t) => t.name !== cur.name);
    rows = [];
    for (let i = 0; i < list.length; i += 2) {
      rows.push(list.slice(i, i + 2).map((t) => btn(t.name, `${prefix}:o:${t.id}:${ref(cur, curIdx)}${revPart(cur)}`)));
    }
    rows.push(back);
  } else if (day.mode === 'pick') {
    rows = day.items
      .map((item, idx) => ({ item, idx }))
      .filter(({ item }) => isMarked(item))
      .map(({ item, idx }) => [btn(`${ICON[item.status]} ${item.time} ${item.name}`, `${prefix}:p:${ref(item, idx)}`)]);
    rows.push(back);
  } else if (day.mode === 'notepick') {
    rows = noteCandidates(day).map(({ item, idx }) => [btn(`📝 ${item.time} ${item.name}`, `${prefix}:np:${ref(item, idx)}`)]);
    rows.push(back);
  } else if (cur) {
    const r = ref(cur, curIdx);
    rows = [
      [btn('✅ Было', `${prefix}:y:${r}${revPart(cur)}`, 'success'), btn('❌ Не было', `${prefix}:n:${r}`, 'danger')],
      [btn('🔄 Провёл другой специалист', `${prefix}:oth:${r}`)],
      [btn('📝 Заметка', `${prefix}:note`)],
    ];
    if (cur.editing) rows.push([btn('← Отмена', `${prefix}:back`)]);
  } else if (day.items.some(isMarked)) {
    rows = [[btn('Изменить', `${prefix}:edit`), btn('📝 Заметка', `${prefix}:note`)]];
  } else {
    rows = [];
  }
  if (bulk && (day.mode === 'main' || !day.mode) && !(cur && cur.editing)) {
    rows.push([btn('🏠 Сегодня не идём', `${prefix}:bulk`)]);
  }
  return { inline_keyboard: [...rows, ...extraRows] };
}

module.exports = {
  dayCardText,
  dayCardKeyboard,
  dayLabel,
  currentItem,
  isMarked,
  noteCandidates,
  DAY_REASONS,
  escapeHtml,
};
