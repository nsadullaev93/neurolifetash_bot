const test = require('node:test');
const assert = require('node:assert');
const dayjs = require('dayjs');
const { dayCardText, dayCardKeyboard, dayLabel } = require('../src/services/checkinDayCard.service');
const { buildDay } = require('../src/services/checkin.service');

const trainers = [
  { id: 1, name: 'Усмон' },
  { id: 2, name: 'Ван' },
  { id: 3, name: 'Лю Хеванг' },
  { id: 4, name: 'Мисс Лю' },
  { id: 5, name: 'Ли' },
];

function day(mode = 'main') {
  return {
    dateLabel: 'Пятница, 12 декабря',
    mode,
    items: [
      { id: 101, rev: 'aaa', time: '15:15', name: 'Ван', status: 'done', by: 'Shahnoza' },
      { id: 102, rev: 'bbb', time: '16:40', name: 'Усмон', status: 'wait' },
      { id: 103, rev: 'ccc', time: '17:20', name: 'Ли', status: 'future' },
    ],
  };
}

function allButtons(kb) {
  return kb.inline_keyboard.flat();
}

test('карточка дня: первая строка — вопрос по текущему занятию (её видно в уведомлении)', () => {
  const text = dayCardText(day());
  assert.strictEqual(text.split('\n')[0], '⏳ <b>16:40 Усмон — занятие состоялось?</b>');
  assert.strictEqual(text.split('\n')[1], '📅 Пятница, 12 декабря · отмечено 1 из 3');
  assert.match(text, /✅ <b>15:15 Ван<\/b> — было · <i>Shahnoza<\/i>/);
  assert.match(text, /⏳ <b>16:40 Усмон<\/b> — ждёт ответа/);
  assert.match(text, /⚪ 17:20 Ли — ещё не закончилось/);
});

test('карточка дня: без ждущего ответа занятия первая строка — дата', () => {
  const d = day();
  d.items[1] = { ...d.items[1], status: 'done', by: 'Мама' };
  assert.strictEqual(dayCardText(d).split('\n')[0], '📅 <b>Пятница, 12 декабря</b>');
});

test('карточка дня: когда всё отмечено — «День отмечен», «Изменить» и «Заметка»', () => {
  const d = day();
  d.items[1] = { ...d.items[1], status: 'no', reason: 'болезнь', by: 'Мама' };
  d.items[2] = { ...d.items[2], status: 'other', other: 'Ван', by: 'Мама' };
  assert.match(dayCardText(d), /День отмечен/);
  assert.match(dayCardText(d), /не было \(болезнь\)/);
  assert.match(dayCardText(d), /провёл\(а\) Ван/);
  assert.deepStrictEqual(allButtons(dayCardKeyboard(d, 'dc')).map((b) => b.text), ['Изменить', '📝 Заметка']);
});

test('карточка дня: кнопки отметки несут id занятия и токен ревизии, цвета', () => {
  const main = allButtons(dayCardKeyboard(day(), 'dc'));
  const yes = main.find((b) => b.text === '✅ Было');
  assert.strictEqual(yes.style, 'success');
  assert.strictEqual(yes.callback_data, 'dc:y:102:bbb');
  assert.strictEqual(main.find((b) => b.text === '❌ Не было').style, 'danger');
  const reasons = allButtons(dayCardKeyboard(day('reason'), 'dc'));
  assert.strictEqual(reasons.find((b) => b.text === 'Болезнь').callback_data, 'dc:r:sick:102:bbb');
  const other = allButtons(dayCardKeyboard(day('other'), 'dc', { trainers }));
  assert.ok(!other.some((b) => b.text === 'Усмон'));
  assert.strictEqual(other.find((b) => b.text === 'Ван').callback_data, 'dc:o:2:102:bbb');
});

test('карточка дня: «Изменить» — правка выбранного занятия с «Отмена», без «Сегодня не идём»', () => {
  const d = day();
  d.items[0].editing = true;
  const text = dayCardText(d);
  assert.strictEqual(text.split('\n')[0], '✏️ <b>15:15 Ван — изменить отметку</b>');
  const kb = allButtons(dayCardKeyboard(d, 'dc', { bulk: true }));
  assert.strictEqual(kb.find((b) => b.text === '✅ Было').callback_data, 'dc:y:101:aaa');
  assert.ok(kb.some((b) => b.text === '← Отмена'));
  assert.ok(!kb.some((b) => b.text === '🏠 Сегодня не идём'));
  assert.ok(allButtons(dayCardKeyboard(day(), 'dc', { bulk: true })).some((b) => b.callback_data === 'dc:bulk'));
});

test('карточка дня: заметка — выбор занятия без будущих, превью последней', () => {
  const pick = allButtons(dayCardKeyboard(day('notepick'), 'dc')).map((b) => b.text);
  assert.deepStrictEqual(pick, ['📝 15:15 Ван', '📝 16:40 Усмон', '← Назад']);
  const d = day();
  d.items[0].notes = ['Первая', 'Очень длинная заметка '.repeat(10)];
  const text = dayCardText(d);
  assert.match(text, /📝 <i>Очень длинная заметка .*…<\/i> <i>\(ещё 1\)<\/i>/);
  assert.ok(!text.includes('Первая'));
});

test('карточка дня: лимиты Telegram и экранирование', () => {
  const d = day();
  d.items[0].by = '<script>&';
  const text = dayCardText(d);
  assert.ok(!text.includes('<script>'));
  assert.match(text, /&lt;script&gt;&amp;/);
  assert.ok(text.length <= 4096);
  const big = day();
  for (const item of big.items) {
    item.id = 2147483647;
    item.rev = Date.now().toString(36);
  }
  for (const mode of ['main', 'reason', 'other', 'pick', 'notepick']) {
    for (const b of allButtons(dayCardKeyboard({ ...big, mode }, 'dc', { trainers: [{ id: 2147483647, name: 'X' }], bulk: true }))) {
      assert.ok(Buffer.byteLength(b.callback_data) <= 64, `${mode}: ${b.callback_data}`);
    }
  }
});

test('карточка дня: дата словами', () => {
  assert.strictEqual(dayLabel(new Date(Date.UTC(2026, 11, 12))), 'Суббота, 12 декабря');
});

test('состояние дня из занятий: ждёт ответа, будущее, подмена, причина, кто отметил, правка', () => {
  const date = new Date(Date.UTC(2033, 0, 10));
  const s = (id, start, end, status, extra = {}) => ({
    id,
    date,
    startTime: start,
    endTime: end,
    status,
    updatedAt: new Date(1000 + id),
    plannedTrainer: { id: 1, name: 'Усмон' },
    actualTrainer: null,
    markedByUserId: null,
    ...extra,
  });
  const ctx = {
    date,
    sessions: [
      s(1, '15:15', '15:55', 'COMPLETED', { actualTrainer: { id: 2, name: 'Ван' }, markedByUserId: 7 }),
      s(2, '16:40', '17:20', 'CHILD_SICK_NO_CERT', { markedByUserId: 7 }),
      s(3, '17:20', '18:00', 'PLANNED'),
      s(4, '18:00', '18:30', 'PLANNED'),
    ],
    notesBySession: new Map([[3, ['хорошо']]]),
    names: new Map([[7, 'Мама']]),
    trainers,
    // Порог 18:05 по Ташкенту (13:05 UTC): третье занятие (до 18:00) уже
    // ждёт ответа, четвёртое (до 18:30) ещё идёт.
    cutoff: dayjs('2033-01-10T13:05:00Z'),
  };
  const d = buildDay(ctx, { mode: 'main', targetSessionId: 2 });
  assert.deepStrictEqual(d.items.map((i) => i.status), ['other', 'no', 'wait', 'future']);
  assert.strictEqual(d.items[0].other, 'Ван');
  assert.strictEqual(d.items[0].by, 'Мама');
  assert.strictEqual(d.items[1].reason, 'болезнь');
  assert.strictEqual(d.items[1].editing, true);
  assert.deepStrictEqual(d.items[2].notes, ['хорошо']);
  assert.strictEqual(d.items[2].by, null);
});
