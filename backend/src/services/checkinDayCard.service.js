// Чекин одной «карточкой дня» (12.12.2026, по просьбе пользователя — вместо
// отдельного сообщения на каждое занятие). HTML-виджеты Telegram для
// обычных ботов отключены (tdlib/telegram-bot-api#947), поэтому карточка —
// обычное сообщение: текст в HTML-разметке + inline-кнопки.
//
// Здесь только оформление: из состояния дня получается текст и клавиатура.
// Пока его использует демо /checkindemo (botController.js); настоящие
// чекины переключатся на него после проверки демо пользователем.
//
// Цвет кнопок — поле style у InlineKeyboardButton (Bot API 9.4): "success"
// зелёная, "danger" красная, "primary" синяя. Старые клиенты Telegram его
// просто игнорируют. Telegraf 4.16 о нём не знает, поэтому кнопки
// собираются обычными объектами, а не через Markup.

const ICON = { done: '✅', no: '❌', other: '🔄', wait: '⏳', future: '⚪' };

const DAY_REASONS = [
  ['trainer_absent', 'Специалист отсутствовал'],
  ['sick', 'Болезнь'],
  ['holiday', 'Праздник'],
  ['reschedule', 'Перенос'],
  ['none', 'Без причины'],
];

function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function isMarked(item) {
  return item.status === 'done' || item.status === 'no' || item.status === 'other';
}

function currentItem(day) {
  return day.items.find((i) => i.status === 'wait') || null;
}

function itemLine(item) {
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
      return `${head} — <u>состоялось?</u>`;
    default:
      return `${ICON.future} ${escapeHtml(item.time)} ${escapeHtml(item.name)} — ещё не закончилось`;
  }
}

function dayCardText(day) {
  const marked = day.items.filter(isMarked).length;
  const total = day.items.length;
  const allDone = marked === total;
  const title = allDone
    ? `✅ <b>День отмечен · ${escapeHtml(day.dateLabel)}</b>`
    : `📅 <b>${escapeHtml(day.dateLabel)}</b>`;
  const lines = [title, `Отмечено ${marked} из ${total}`, '', ...day.items.map(itemLine)];
  if (day.note) lines.push('', `<i>${escapeHtml(day.note)}</i>`);
  return lines.join('\n');
}

function btn(text, data, style) {
  const b = { text, callback_data: data };
  if (style) b.style = style;
  return b;
}

// prefix — начало callback_data ("cday" у демо). Все данные короче 64 байт.
// trainers — [{ id, name }] для «Провёл другой специалист».
function dayCardKeyboard(day, prefix, { trainers = [], extraRows = [] } = {}) {
  const cur = currentItem(day);
  let rows;
  if (day.mode === 'reason' && cur) {
    rows = DAY_REASONS.map(([key, label]) => [btn(label, `${prefix}:r:${key}`)]);
    rows.push([btn('← Назад', `${prefix}:back`)]);
  } else if (day.mode === 'other' && cur) {
    const list = trainers.filter((t) => t.name !== cur.name);
    rows = [];
    for (let i = 0; i < list.length; i += 2) {
      rows.push(list.slice(i, i + 2).map((t) => btn(t.name, `${prefix}:o:${t.id}`)));
    }
    rows.push([btn('← Назад', `${prefix}:back`)]);
  } else if (day.mode === 'pick') {
    rows = day.items
      .map((item, idx) => ({ item, idx }))
      .filter(({ item }) => isMarked(item))
      .map(({ item, idx }) => [btn(`${ICON[item.status]} ${item.time} ${item.name}`, `${prefix}:p:${idx}`)]);
    rows.push([btn('← Назад', `${prefix}:back`)]);
  } else if (cur) {
    rows = [
      [btn('✅ Было', `${prefix}:y`, 'success'), btn('❌ Не было', `${prefix}:n`, 'danger')],
      [btn('🔄 Провёл другой специалист', `${prefix}:oth`)],
    ];
  } else if (day.items.some(isMarked)) {
    rows = [[btn('Изменить', `${prefix}:edit`)]];
  } else {
    rows = [];
  }
  return { inline_keyboard: [...rows, ...extraRows] };
}

module.exports = { dayCardText, dayCardKeyboard, currentItem, isMarked, DAY_REASONS, escapeHtml };
