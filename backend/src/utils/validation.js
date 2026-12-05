const { dateOnly } = require('./date');

// Формы бэкапа, которые backup.service.js#restoreBackup умеет
// восстанавливать — проверяется ДО открытия транзакции (аудит надёжности,
// фаза 5): без этого явно битый файл всё равно занимал слот в небольшом
// пуле соединений Prisma на время transaction-таймаута (до 60 секунд),
// прежде чем упасть на первой же строке. Вынесено из adminController.js
// в отдельный модуль, чтобы покрыть тестами без поднятия Express (фаза 9).
const BACKUP_ARRAY_FIELDS = [
  'children',
  'users',
  'familyMembers',
  'levels',
  'trainers',
  'scheduleSlots',
  'sessions',
  'holidays',
  'closedDays',
  'monthlyPayments',
  'settlements',
  'sessionNotes',
];

function validateBackupShape(backup) {
  if (!backup || typeof backup !== 'object') return 'Файл не похож на бэкап (не JSON-объект)';
  if (backup.version !== 1) return 'Неизвестная версия формата бэкапа';
  if (!backup.family || typeof backup.family !== 'object') return 'В файле нет данных family';
  for (const field of BACKUP_ARRAY_FIELDS) {
    if (!Array.isArray(backup[field])) return `Поле "${field}" отсутствует или не является списком`;
  }
  return null;
}

// Парсит и проверяет строку YYYY-MM-DD, возвращая Date (dateOnly) или null.
// JS Date не бросает исключение на dateOnly(2026, 13, 40) — молча
// "перекатывает" месяц/день дальше, поэтому сверяем результат обратно со
// строкой, чтобы явно отклонить такой ввод (аудит надёжности, фаза 5).
function parseStrictDateOnly(date) {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const [y, m, d] = date.split('-').map(Number);
  const parsed = dateOnly(y, m, d);
  if (parsed.toISOString().slice(0, 10) !== date) return null;
  return parsed;
}

// Дата занятия/закрытого дня, введённая вручную: строгий формат плюс
// правдоподобный год. 03.11.2026 в форме «Добавить занятие вручную»
// год набрали двумя цифрами — пришло «0026-11-04», Date.UTC превратил 26
// в 1926, и занятие «Иголки» навсегда повисло «неотмеченным за прошлые
// дни» в месяце, который календарь никогда не покажет. Возвращает
// { date, year, month } или null.
function parseJournalDate(value, now = new Date()) {
  const date = parseStrictDateOnly(value);
  if (!date) return null;
  const year = date.getUTCFullYear();
  if (year < 2020 || year > now.getUTCFullYear() + 1) return null;
  return { date, year, month: date.getUTCMonth() + 1 };
}

const JOURNAL_DATE_ERROR = 'Неверная дата: нужен формат ДД.ММ.ГГГГ с полным годом (например, 2026)';

module.exports = { BACKUP_ARRAY_FIELDS, validateBackupShape, parseStrictDateOnly, parseJournalDate, JOURNAL_DATE_ERROR };
