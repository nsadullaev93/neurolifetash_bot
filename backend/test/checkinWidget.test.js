// Чекин-виджет (Bot API 10.4, 15.11.2026): лимиты Telegram на HTML и
// chat_data проверяются здесь, а не в проде — превышение означает, что
// sendWidget откажет и все чекины молча уйдут запасным текстом.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('zlib');
const { WIDGET_HTML, widgetState } = require('../src/services/checkin.service');
const { todayDateOnly } = require('../src/utils/date');

const trainers = [
  { id: 1, name: 'Усмон' },
  { id: 2, name: 'Ли' },
  { id: 3, name: 'Мисс Лю' },
  { id: 4, name: 'Лю Хеванг' },
  { id: 5, name: 'Ван' },
  { id: 6, name: 'Иголки' },
];

function session(overrides = {}) {
  return {
    id: 9453,
    updatedAt: new Date('2026-11-15T12:00:00Z'),
    startTime: '16:40',
    endTime: '17:20',
    date: todayDateOnly(),
    status: 'PLANNED',
    plannedTrainer: { id: 1, name: 'Усмон' },
    actualTrainer: null,
    ...overrides,
  };
}

test('HTML виджета укладывается в лимиты sendWidget', () => {
  const bytes = Buffer.byteLength(WIDGET_HTML);
  assert.ok(bytes <= 32768, `HTML ${bytes} байт > 32768`);
  const compressed = zlib.deflateSync(Buffer.from(WIDGET_HTML), { level: 9 }).length;
  assert.ok(compressed <= 4096, `HTML после zlib ${compressed} байт > 4096`);
});

test('chat_data запланированного занятия: вопрос, без планового специалиста в «другом»', async () => {
  const raw = await widgetState(session(), { bulk: true, trainers });
  assert.ok(Buffer.byteLength(raw) <= 1024, 'chat_data > 1024 байт');
  const s = JSON.parse(raw);
  assert.equal(s.st, 'P');
  assert.equal(s.b, 1);
  assert.equal(s.d, '');
  assert.equal(s.a, '');
  assert.deepEqual(s.o.map((x) => x[0]), [2, 3, 4, 5, 6]);
});

test('chat_data отмеченного занятия: статус, причина, подмена, кто отметил', async () => {
  const sick = JSON.parse(await widgetState(session({ status: 'CHILD_SICK_NO_CERT' }), { actorName: 'Shahnoza', trainers }));
  assert.equal(sick.st, 'N');
  assert.equal(sick.rs, 'болезнь');
  assert.equal(sick.a, 'Shahnoza');

  const replaced = JSON.parse(
    await widgetState(session({ status: 'COMPLETED', actualTrainer: { id: 2, name: 'Ли' } }), { trainers }),
  );
  assert.equal(replaced.st, 'D');
  assert.equal(replaced.an, 'Ли');

  const makeup = JSON.parse(await widgetState(session({ status: 'MAKEUP' }), { trainers }));
  assert.equal(makeup.st, 'D');
});

test('chat_data запоздавшего чекина содержит дату занятия', async () => {
  const s = JSON.parse(await widgetState(session({ date: new Date('2026-11-14T00:00:00Z') }), { trainers }));
  assert.equal(s.d, '14.11.2026');
});
