const test = require('node:test');
const assert = require('node:assert');
const { dayCardText, dayCardKeyboard } = require('../src/services/checkinDayCard.service');

const trainers = [
  { id: 1, name: 'Усмон' },
  { id: 2, name: 'Ван' },
  { id: 3, name: 'Лю Хеванг' },
  { id: 4, name: 'Мисс Лю' },
  { id: 5, name: 'Ли' },
];

function day(mode = 'main') {
  return {
    dateLabel: '12 декабря 2026, пт',
    mode,
    items: [
      { time: '15:15', name: 'Ван', status: 'done', by: 'Shahnoza' },
      { time: '16:40', name: 'Усмон', status: 'wait' },
      { time: '17:20', name: 'Ли', status: 'future' },
    ],
  };
}

function allButtons(kb) {
  return kb.inline_keyboard.flat();
}

test('карточка дня: первая строка — вопрос по текущему занятию (её видно в уведомлении)', () => {
  const text = dayCardText(day());
  assert.strictEqual(text.split('\n')[0], '⏳ <b>16:40 Усмон — занятие состоялось?</b>');
  assert.match(text.split('\n')[1], /^📅 12 декабря 2026, пт · отмечено 1 из 3$/);
  assert.match(text, /✅ <b>15:15 Ван<\/b> — было · <i>Shahnoza<\/i>/);
  assert.match(text, /⏳ <b>16:40 Усмон<\/b> — ждёт ответа/);
  assert.match(text, /⚪ 17:20 Ли — ещё не закончилось/);
});

test('карточка дня: без ждущего ответа занятия первая строка — дата', () => {
  const d = day();
  d.items[1] = { ...d.items[1], status: 'done', by: 'Мама' };
  assert.strictEqual(dayCardText(d).split('\n')[0], '📅 <b>12 декабря 2026, пт</b>');
});

test('карточка дня: когда всё отмечено — «День отмечен», «Изменить» и «Заметка»', () => {
  const d = day();
  d.items[1] = { ...d.items[1], status: 'no', reason: 'болезнь', by: 'Мама' };
  d.items[2] = { ...d.items[2], status: 'other', other: 'Ван', by: 'Мама' };
  assert.match(dayCardText(d), /День отмечен/);
  assert.match(dayCardText(d), /не было \(болезнь\)/);
  assert.match(dayCardText(d), /провёл\(а\) Ван/);
  assert.deepStrictEqual(allButtons(dayCardKeyboard(d, 'cday')).map((b) => b.text), ['Изменить', '📝 Заметка']);
});

test('карточка дня: «Было» зелёная, «Не было» красная, другой специалист без запланированного', () => {
  const main = allButtons(dayCardKeyboard(day(), 'cday'));
  assert.strictEqual(main.find((b) => b.text === '✅ Было').style, 'success');
  assert.strictEqual(main.find((b) => b.text === '❌ Не было').style, 'danger');
  const other = allButtons(dayCardKeyboard(day('other'), 'cday', { trainers })).map((b) => b.text);
  assert.ok(!other.includes('Усмон'));
  assert.ok(other.includes('Ван') && other.includes('← Назад'));
});

test('карточка дня: заметка — кнопка, выбор занятия без будущих, превью последней', () => {
  const main = allButtons(dayCardKeyboard(day(), 'cday')).map((b) => b.text);
  assert.ok(main.includes('📝 Заметка'));
  const pick = allButtons(dayCardKeyboard(day('notepick'), 'cday')).map((b) => b.text);
  assert.deepStrictEqual(pick, ['📝 15:15 Ван', '📝 16:40 Усмон', '← Назад']);

  const d = day();
  d.items[0].notes = ['Первая', 'Очень длинная заметка '.repeat(10)];
  const text = dayCardText(d);
  assert.match(text, /📝 <i>Очень длинная заметка .*…<\/i> <i>\(ещё 1\)<\/i>/);
  assert.ok(!text.includes('Первая'));
});

test('карточка дня: лимиты Telegram и экранирование имён', () => {
  const d = day();
  d.items[0].by = '<script>&';
  const text = dayCardText(d);
  assert.ok(!text.includes('<script>'));
  assert.match(text, /&lt;script&gt;&amp;/);
  assert.ok(text.length <= 4096);
  for (const mode of ['main', 'reason', 'other', 'pick']) {
    for (const b of allButtons(dayCardKeyboard(day(mode), 'cday', { trainers }))) {
      assert.ok(Buffer.byteLength(b.callback_data) <= 64, `${mode}: ${b.callback_data}`);
    }
  }
});
