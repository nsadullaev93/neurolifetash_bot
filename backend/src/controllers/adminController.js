const jwt = require('jsonwebtoken');
const prisma = require('../database/connection');
const config = require('../config/default');
const LevelModel = require('../models/Level');
const TrainerModel = require('../models/Trainer');
const TrainerPauseModel = require('../models/TrainerPause');
const ScheduleSlotModel = require('../models/ScheduleSlot');
const ClosedDayModel = require('../models/ClosedDay');
const HolidayModel = require('../models/Holiday');
const PaymentModel = require('../models/Payment');
const UserModel = require('../models/User');
const SessionModel = require('../models/Session');
const SettlementModel = require('../models/Settlement');
const { listCarryHistoryEntries } = require('../services/carryHistory.service');
const checkin = require('../services/checkin.service');
const bot = require('../core/bot');
const {
  generateMonth,
  regenerateFromDate,
  hideSessionsForPause,
  restoreSessionsAfterPauseEnd,
} = require('../services/monthGenerator.service');
const { calculateMonthlyReconciliation } = require('../services/reconciliation.service');
const { calculateForecast } = require('../services/forecast.service');
const { getMonthlyReport, exportMonthlyXlsx } = require('../services/report.service');
const { createBackup, restoreBackupTransaction } = require('../services/backup.service');
const { logAudit, listRecent: listRecentAudit } = require('../utils/audit');
const { validateBackupShape, parseStrictDateOnly, parseJournalDate, JOURNAL_DATE_ERROR } = require('../utils/validation');
const { serializeSession } = require('./sessionController');
const { serializePayment } = require('./paymentController');
const { nowYearMonth, dateOnly, todayDateOnly } = require('../utils/date');

// ---------- auth ----------

async function login(req, res) {
  const { password } = req.body;
  if (password !== config.adminPassword) {
    return res.status(401).json({ error: 'Неверный пароль' });
  }
  const token = jwt.sign({ role: 'admin' }, config.jwtSecret, { expiresIn: '30d' });
  res.json({ token });
}

// ---------- dashboard ----------

async function dashboard(req, res, next) {
  try {
    const { year, month } = nowYearMonth();
    const [reconciliation, unmarked, sessions] = await Promise.all([
      calculateMonthlyReconciliation(year, month),
      SessionModel.listUnmarkedBefore(todayDateOnly()),
      SessionModel.listForMonth(year, month),
    ]);

    const completed = sessions.filter((s) => ['COMPLETED', 'MAKEUP'].includes(s.status)).length;
    const missed = sessions.filter((s) =>
      !['COMPLETED', 'MAKEUP', 'PLANNED'].includes(s.status),
    ).length;

    res.json({
      year,
      month,
      totalSessions: sessions.length,
      completed,
      missed,
      totalBalance: reconciliation.total,
      balances: reconciliation.rows,
      unmarkedCount: unmarked.length,
      unmarked: unmarked.slice(0, 10).map(serializeSession),
    });
  } catch (err) {
    next(err);
  }
}

// ---------- levels ----------

async function listLevels(req, res, next) {
  try {
    res.json(await LevelModel.listAll());
  } catch (err) {
    next(err);
  }
}

async function createLevel(req, res, next) {
  try {
    const { code, name, rate } = req.body;
    const created = await LevelModel.create({ code, name, rate: Number(rate) });
    res.status(201).json(created);
  } catch (err) {
    next(err);
  }
}

async function updateLevel(req, res, next) {
  try {
    const existing = await LevelModel.findById(req.params.id);
    if (!existing) return res.status(404).json({ error: 'Уровень не найден' });

    const { name, rate } = req.body;
    const data = {};
    if (name !== undefined) data.name = name;
    if (rate !== undefined) data.rate = Number(rate);

    const updated = await LevelModel.update(req.params.id, data);
    await logAudit('Level', req.params.id, 'update', existing, updated);
    res.json(updated);
  } catch (err) {
    next(err);
  }
}

async function deleteLevel(req, res, next) {
  try {
    await LevelModel.remove(req.params.id);
    res.status(204).end();
  } catch (err) {
    next(err);
  }
}

// ---------- trainers ----------

async function listTrainers(req, res, next) {
  try {
    res.json(await TrainerModel.listAll());
  } catch (err) {
    next(err);
  }
}

async function createTrainer(req, res, next) {
  try {
    const { name, levelId, isActive, note, color, startDate } = req.body;
    let start = null;
    if (startDate) {
      start = parseStrictDateOnly(startDate);
      if (!start) return res.status(400).json({ error: 'startDate должен быть строкой YYYY-MM-DD' });
    }
    const created = await TrainerModel.create({
      name,
      levelId: Number(levelId),
      isActive: isActive !== undefined ? isActive : true,
      note: note || null,
      color: color || '#3A86FF',
      startDate: start,
    });
    res.status(201).json(created);
  } catch (err) {
    next(err);
  }
}

async function updateTrainer(req, res, next) {
  try {
    const existing = await TrainerModel.findById(req.params.id);
    if (!existing) return res.status(404).json({ error: 'Специалист не найден' });

    const { name, levelId, isActive, note, startDate } = req.body;
    const data = {};
    if (name !== undefined) data.name = name;
    if (levelId !== undefined) data.levelId = Number(levelId);
    if (isActive !== undefined) data.isActive = isActive;
    if (note !== undefined) data.note = note;
    if (startDate !== undefined) {
      if (startDate === null || startDate === '') {
        data.startDate = null;
      } else {
        data.startDate = parseStrictDateOnly(startDate);
        if (!data.startDate) return res.status(400).json({ error: 'startDate должен быть строкой YYYY-MM-DD' });
      }
    }

    const updated = await TrainerModel.update(req.params.id, data);
    await logAudit('Trainer', req.params.id, 'update', existing, updated);
    res.json(updated);
  } catch (err) {
    next(err);
  }
}

async function deleteTrainer(req, res, next) {
  try {
    await TrainerModel.remove(req.params.id);
    res.status(204).end();
  } catch (err) {
    next(err);
  }
}

// ---------- trainer pauses (отпуск и т.п. — пауза оплаты на период) ----------
//
// Обнуляет "план по графику" (forecast.service.js) на период паузы — от
// него зависят калькулятор оплаты и напоминание 1-7 числа, так что за
// специалиста в отпуске никто не требует оплату и не напоминает о долге.
// Создание/удаление паузы (02.10.2026) также сразу скрывает/возвращает его
// занятия в расписании и календаре — см. monthGenerator.service.js
// (hideSessionsForPause/restoreSessionsAfterPauseEnd).

async function listTrainerPauses(req, res, next) {
  try {
    res.json(await TrainerPauseModel.listAll());
  } catch (err) {
    next(err);
  }
}

async function createTrainerPause(req, res, next) {
  try {
    const { trainerId, fromDate, toDate, note } = req.body;
    if (!trainerId || !fromDate) {
      return res.status(400).json({ error: 'Укажите trainerId и fromDate' });
    }
    const from = parseStrictDateOnly(fromDate);
    if (!from) return res.status(400).json({ error: 'fromDate должен быть строкой YYYY-MM-DD' });

    let to = null;
    if (toDate) {
      to = parseStrictDateOnly(toDate);
      if (!to) return res.status(400).json({ error: 'toDate должен быть строкой YYYY-MM-DD' });
      if (to < from) return res.status(400).json({ error: 'toDate не может быть раньше fromDate' });
    }

    const trainer = await TrainerModel.findById(trainerId);
    if (!trainer) return res.status(400).json({ error: 'Специалист не найден' });

    const created = await TrainerPauseModel.create({
      trainerId: Number(trainerId),
      fromDate: from,
      toDate: to,
      note: note || null,
    });
    await logAudit('TrainerPause', created.id, 'create', null, created);
    await hideSessionsForPause(created.trainerId, created.fromDate, created.toDate);

    res.status(201).json(created);
  } catch (err) {
    next(err);
  }
}

async function deleteTrainerPause(req, res, next) {
  try {
    const pause = await TrainerPauseModel.findById(req.params.id);
    if (!pause) return res.status(404).json({ error: 'Пауза не найдена' });

    await TrainerPauseModel.remove(req.params.id);
    await restoreSessionsAfterPauseEnd(pause.trainerId, pause.fromDate, pause.toDate);

    res.status(204).end();
  } catch (err) {
    next(err);
  }
}

// ---------- carry-overs (перенос остатка) ----------
//
// Остатки прошлого месяца (Settlement CARRIED_OVER), зачитываемые в
// выбранный месяц, и возможность перенаправить остаток другому специалисту
// (carriedToTrainerId) — см. forecast.service.js#getCarryAdjustments.

function serializeCarry(s) {
  return {
    id: s.id,
    fromYear: s.year,
    fromMonth: s.month,
    trainerId: s.trainerId,
    trainerName: s.trainer.name,
    balance: s.balance,
    carriedToYear: s.carriedToYear,
    carriedToMonth: s.carriedToMonth,
    targetTrainerId: s.carriedToTrainerId ?? s.trainerId,
    targetTrainerName: (s.carriedToTrainer || s.trainer).name,
  };
}

async function listCarryOvers(req, res, next) {
  try {
    const { year, month } = req.query.year ? { year: Number(req.query.year), month: Number(req.query.month) } : nowYearMonth();
    const list = await SettlementModel.listCarriedInto(year, month);
    res.json(list.map(serializeCarry));
  } catch (err) {
    next(err);
  }
}

async function updateCarryTarget(req, res, next) {
  try {
    const existing = await SettlementModel.findById(req.params.id);
    if (!existing) return res.status(404).json({ error: 'Перенос не найден' });
    if (existing.status !== 'CARRIED_OVER') {
      return res.status(400).json({ error: 'Перенаправить можно только перенесённый остаток' });
    }

    const targetId = Number(req.body.targetTrainerId);
    const target = await TrainerModel.findById(targetId);
    if (!target) return res.status(400).json({ error: 'Специалист не найден' });

    // Тот же специалист — храним null (исходное поведение по умолчанию).
    const carriedToTrainerId = targetId === existing.trainerId ? null : targetId;
    const updated = await SettlementModel.setCarryTarget(existing.id, carriedToTrainerId);
    await logAudit('Settlement', existing.id, 'carry-target', existing, updated);
    res.json(serializeCarry(updated));
  } catch (err) {
    next(err);
  }
}

// ---------- schedule slots ----------

async function listSlots(req, res, next) {
  try {
    res.json(await ScheduleSlotModel.listAll());
  } catch (err) {
    next(err);
  }
}

async function createSlot(req, res, next) {
  try {
    const { trainerId, weekday, startTime, endTime, isActive } = req.body;
    const created = await ScheduleSlotModel.create({
      trainerId: Number(trainerId),
      weekday: Number(weekday),
      startTime,
      endTime,
      isActive: isActive !== undefined ? isActive : true,
    });
    res.status(201).json(created);
  } catch (err) {
    next(err);
  }
}

async function updateSlot(req, res, next) {
  try {
    const existing = await ScheduleSlotModel.findById(req.params.id);
    if (!existing) return res.status(404).json({ error: 'Слот не найден' });

    const { weekday, startTime, endTime, isActive } = req.body;
    const data = {};
    if (weekday !== undefined) data.weekday = Number(weekday);
    if (startTime !== undefined) data.startTime = startTime;
    if (endTime !== undefined) data.endTime = endTime;
    if (isActive !== undefined) data.isActive = isActive;

    const updated = await ScheduleSlotModel.update(req.params.id, data);
    await logAudit('ScheduleSlot', req.params.id, 'update', existing, updated);
    res.json(updated);
  } catch (err) {
    next(err);
  }
}

async function deleteSlot(req, res, next) {
  try {
    await ScheduleSlotModel.remove(req.params.id);
    res.status(204).end();
  } catch (err) {
    next(err);
  }
}

// ---------- sessions ----------

async function listSessions(req, res, next) {
  try {
    const { year, month, trainerId, status } = req.query;
    const where = {};
    if (year) where.year = Number(year);
    if (month) where.month = Number(month);
    if (status) where.status = status;
    if (trainerId) {
      where.OR = [{ plannedTrainerId: Number(trainerId) }, { actualTrainerId: Number(trainerId) }];
    }

    const sessions = await prisma.session.findMany({
      where,
      include: { plannedTrainer: { include: { level: true } }, actualTrainer: { include: { level: true } } },
      orderBy: [{ date: 'asc' }, { startTime: 'asc' }],
    });

    res.json(sessions.map(serializeSession));
  } catch (err) {
    next(err);
  }
}

async function createSession(req, res, next) {
  try {
    const { date, startTime, endTime, plannedTrainerId, status } = req.body;
    const parsed = parseJournalDate(date);
    if (!parsed) return res.status(400).json({ error: JOURNAL_DATE_ERROR });

    const created = await SessionModel.create({
      date: parsed.date,
      year: parsed.year,
      month: parsed.month,
      startTime,
      endTime,
      plannedTrainerId: Number(plannedTrainerId),
      status: status || 'PLANNED',
    });

    await logAudit('Session', created.id, 'create', null, created);
    res.status(201).json(serializeSession(created));
    checkin.syncCheckinMessages(bot, created.id);
  } catch (err) {
    next(err);
  }
}

async function updateSession(req, res, next) {
  try {
    const existing = await SessionModel.findById(req.params.id);
    if (!existing) return res.status(404).json({ error: 'Занятие не найдено' });

    const { status, actualTrainerId, note, startTime, endTime } = req.body;
    const data = {};
    if (status !== undefined) data.status = status;
    if (actualTrainerId !== undefined) data.actualTrainerId = actualTrainerId === null ? null : Number(actualTrainerId);
    if (note !== undefined) data.note = note;
    if (startTime !== undefined) data.startTime = startTime;
    if (endTime !== undefined) data.endTime = endTime;

    const updated = await SessionModel.update(req.params.id, data);
    await logAudit('Session', req.params.id, 'update', existing, updated);
    res.json(serializeSession(updated));
    checkin.syncCheckinMessages(bot, updated.id);
  } catch (err) {
    next(err);
  }
}

async function deleteSession(req, res, next) {
  try {
    const existing = await SessionModel.findById(req.params.id);
    await checkin.markCheckinMessagesDeleted(bot, Number(req.params.id));
    await SessionModel.remove(req.params.id);
    res.status(204).end();
    // Удалённое занятие пропадает и из карточки дня.
    if (existing) checkin.refreshDayCards(bot, existing.date);
  } catch (err) {
    next(err);
  }
}

async function bulkUpdateSessions(req, res, next) {
  try {
    const { ids, status } = req.body;
    if (!Array.isArray(ids) || !status) {
      return res.status(400).json({ error: 'Укажите ids и status' });
    }
    await prisma.session.updateMany({ where: { id: { in: ids.map(Number) } }, data: { status } });
    await logAudit('Session', 0, 'bulk-update', null, { ids, status });
    res.json({ updated: ids.length });
    for (const id of ids) checkin.syncCheckinMessages(bot, Number(id));
  } catch (err) {
    next(err);
  }
}

// ---------- payments ----------

async function listPayments(req, res, next) {
  try {
    const payments = (await PaymentModel.listAll()).map(serializePayment);
    res.json([...payments, ...(await listCarryHistoryEntries())]);
  } catch (err) {
    next(err);
  }
}

async function createPayment(req, res, next) {
  try {
    const { year, month, trainerId, paidSessions, totalAmount, note } = req.body;
    const trainer = await TrainerModel.findById(trainerId);
    if (!trainer) return res.status(400).json({ error: 'Специалист не найден' });

    const rateSnapshot = trainer.level.rate;
    const total = totalAmount !== undefined ? Number(totalAmount) : Number(paidSessions) * rateSnapshot;

    const created = await PaymentModel.create({
      year: Number(year),
      month: Number(month),
      trainerId: Number(trainerId),
      paidSessions: Number(paidSessions),
      rateSnapshot,
      totalAmount: total,
      note: note || null,
    });

    await logAudit('MonthlyPayment', created.id, 'create', null, created);
    res.status(201).json(serializePayment(created));
  } catch (err) {
    next(err);
  }
}

async function updatePayment(req, res, next) {
  try {
    const existing = await PaymentModel.findById(req.params.id);
    if (!existing) return res.status(404).json({ error: 'Оплата не найдена' });

    const { paidSessions, totalAmount, rateSnapshot, note } = req.body;
    const data = {};
    if (paidSessions !== undefined) data.paidSessions = Number(paidSessions);
    if (totalAmount !== undefined) data.totalAmount = Number(totalAmount);
    if (rateSnapshot !== undefined) data.rateSnapshot = Number(rateSnapshot);
    if (note !== undefined) data.note = note;

    const updated = await PaymentModel.update(req.params.id, data);
    await logAudit('MonthlyPayment', req.params.id, 'update', existing, updated);
    res.json(serializePayment(updated));
  } catch (err) {
    next(err);
  }
}

async function deletePayment(req, res, next) {
  try {
    await PaymentModel.remove(req.params.id);
    res.status(204).end();
  } catch (err) {
    next(err);
  }
}

// ---------- closed days ----------

async function listClosedDays(req, res, next) {
  try {
    res.json(await ClosedDayModel.listAll());
  } catch (err) {
    next(err);
  }
}

async function createClosedDay(req, res, next) {
  try {
    const { date, title } = req.body;
    const parsed = parseJournalDate(date);
    if (!parsed) return res.status(400).json({ error: JOURNAL_DATE_ERROR });

    const created = await ClosedDayModel.createAndCancelSessions(parsed.date, title || 'Праздник');

    res.status(201).json(created);
  } catch (err) {
    next(err);
  }
}

async function deleteClosedDay(req, res, next) {
  try {
    const existing = await prisma.closedDay.findUnique({ where: { id: Number(req.params.id) } });
    if (existing) {
      await prisma.session.updateMany({
        where: { date: existing.date, status: 'CLOSED_DAY' },
        data: { status: 'PLANNED' },
      });
    }
    await ClosedDayModel.remove(req.params.id);
    res.status(204).end();
  } catch (err) {
    next(err);
  }
}

// ---------- holidays ----------
//
// Отдельно от «Закрытых дней»: праздник заводится здесь, дальше идёт по
// обычному сценарию бота §2.13 (вопрос «Центр работает?» за 2 дня и
// накануне), если сразу не задать статус CLOSED. Нужно, потому что
// автосид (config.fixedHolidays) покрывает только даты с фиксированным
// числом — Рамазан-хайит/Курбан-хайит и любые другие плавающие даты
// каждый год приходится добавлять вручную.

async function listHolidays(req, res, next) {
  try {
    res.json(await HolidayModel.listAll());
  } catch (err) {
    next(err);
  }
}

async function createHoliday(req, res, next) {
  try {
    const { date, title, status } = req.body;
    if (!title) return res.status(400).json({ error: 'Укажите title' });
    const dateValue = parseStrictDateOnly(date);
    if (!dateValue) return res.status(400).json({ error: 'date должен быть строкой YYYY-MM-DD' });

    const holiday = await HolidayModel.upsertByDate(dateValue, title);

    const finalStatus = ['OPEN', 'CLOSED'].includes(status) ? status : null;
    if (finalStatus) {
      await HolidayModel.setStatus(holiday.id, finalStatus);
      if (finalStatus === 'CLOSED') {
        await ClosedDayModel.createAndCancelSessions(dateValue, title);
      }
    }

    res.status(201).json(await HolidayModel.findById(holiday.id));
  } catch (err) {
    next(err);
  }
}

async function deleteHoliday(req, res, next) {
  try {
    await prisma.holiday.delete({ where: { id: Number(req.params.id) } });
    res.status(204).end();
  } catch (err) {
    next(err);
  }
}

// ---------- users ----------

async function listUsers(req, res, next) {
  try {
    const users = await UserModel.listAll();
    res.json(users.map((u) => ({ ...u, telegramId: u.telegramId.toString() })));
  } catch (err) {
    next(err);
  }
}

// ---------- generate month ----------

async function generateMonthHandler(req, res, next) {
  try {
    const { year, month } = req.body;
    if (!year || !month) return res.status(400).json({ error: 'Укажите year и month' });
    const result = await generateMonth(Number(year), Number(month));
    res.json(result);
  } catch (err) {
    next(err);
  }
}

// Резервная копия по требованию (ТЗ v2, §2.18) — та же кнопка «Скачать
// бэкап» на будущее могла бы вызывать и еженедельный автоматический вариант.
async function downloadBackup(req, res, next) {
  try {
    const backup = await createBackup();
    const dateKey = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename="backup_${dateKey}.json"`);
    res.send(JSON.stringify(backup, null, 2));
  } catch (err) {
    next(err);
  }
}

// «Восстановить из файла» (ТЗ v2, §2.18) — предпросмотр и подтверждение
// делает сам Admin Panel перед вызовом; здесь только восстановление, в
// одной транзакции (см. backup.service.js — упадёт что угодно, откатится всё).
async function restoreBackup(req, res, next) {
  try {
    const backup = req.body;
    const shapeError = validateBackupShape(backup);
    if (shapeError) return res.status(400).json({ error: shapeError });

    const result = await restoreBackupTransaction(backup);
    await logAudit('Family', 0, 'restore-backup', null, result);
    res.json(result);
  } catch (err) {
    next(err);
  }
}

// «Применить с даты…» на странице «Шаблон расписания» (ТЗ v2, §2.18) —
// пересоздаёт будущие ещё не отмеченные занятия по обновлённому шаблону;
// уже отмеченные занятия не трогает.
async function applyScheduleFromDate(req, res, next) {
  try {
    const { date } = req.body;
    const parsed = parseStrictDateOnly(date);
    if (!parsed) return res.status(400).json({ error: 'Укажите date в формате YYYY-MM-DD' });
    const result = await regenerateFromDate(parsed);
    await logAudit('ScheduleSlot', 0, 'apply-from-date', null, { date, ...result });
    res.json(result);
  } catch (err) {
    next(err);
  }
}

// ---------- audit log ----------

async function listAuditLog(req, res, next) {
  try {
    res.json(await listRecentAudit(100));
  } catch (err) {
    next(err);
  }
}

// ---------- reports ----------

async function monthlyReport(req, res, next) {
  try {
    const year = parseInt(req.query.year, 10);
    const month = parseInt(req.query.month, 10);
    if (!year || !month) return res.status(400).json({ error: 'Укажите year и month' });
    res.json(await getMonthlyReport(year, month));
  } catch (err) {
    next(err);
  }
}

async function forecastReport(req, res, next) {
  try {
    const year = parseInt(req.query.year, 10);
    const month = parseInt(req.query.month, 10);
    if (!year || !month) return res.status(400).json({ error: 'Укажите year и month' });
    res.json(await calculateForecast(year, month));
  } catch (err) {
    next(err);
  }
}

async function exportMonthlyReport(req, res, next) {
  try {
    const year = parseInt(req.query.year, 10);
    const month = parseInt(req.query.month, 10);
    if (!year || !month) return res.status(400).json({ error: 'Укажите year и month' });
    const buffer = await exportMonthlyXlsx(year, month);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="report-${year}-${String(month).padStart(2, '0')}.xlsx"`);
    res.send(Buffer.from(buffer));
  } catch (err) {
    next(err);
  }
}

module.exports = {
  login,
  dashboard,
  monthlyReport,
  forecastReport,
  exportMonthlyReport,
  listLevels,
  createLevel,
  updateLevel,
  deleteLevel,
  listTrainers,
  createTrainer,
  updateTrainer,
  deleteTrainer,
  listSlots,
  createSlot,
  updateSlot,
  deleteSlot,
  applyScheduleFromDate,
  downloadBackup,
  restoreBackup,
  listSessions,
  createSession,
  updateSession,
  deleteSession,
  bulkUpdateSessions,
  listPayments,
  createPayment,
  updatePayment,
  deletePayment,
  listClosedDays,
  createClosedDay,
  deleteClosedDay,
  listHolidays,
  createHoliday,
  deleteHoliday,
  listTrainerPauses,
  createTrainerPause,
  deleteTrainerPause,
  listCarryOvers,
  updateCarryTarget,
  listUsers,
  generateMonthHandler,
  listAuditLog,
};
