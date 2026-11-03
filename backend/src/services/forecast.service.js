const TrainerModel = require('../models/Trainer');
const ClosedDayModel = require('../models/ClosedDay');
const SettlementModel = require('../models/Settlement');
const PaymentModel = require('../models/Payment');
const HolidayModel = require('../models/Holiday');
const TrainerPauseModel = require('../models/TrainerPause');
const { getMonthDateList, isoWeekday, prevMonthOf } = require('../utils/date');
const { isPausedOn, isBeforeStart } = require('../utils/trainerPause');
const { computePaymentStatus } = require('../utils/paymentStatus');
const prisma = require('../database/connection');
const { getChildId } = require('../utils/scope');

// Перенесённые расчёты ПРЕДЫДУЩЕГО месяца (ТЗ v2, §2.7, §2.9). Переплата
// (balance > 0) уменьшает "к оплате", доплата, которую решили добавить
// (balance < 0, статус CARRIED_OVER) — увеличивает. Знак уже заложен в
// самом balance, поэтому формула для обоих случаев одна:
// к_оплате = сумма − balance.
async function getCarryAdjustments(year, month) {
  const { year: prevYear, month: prevM } = prevMonthOf(year, month);
  const settlements = await SettlementModel.listForMonth(prevYear, prevM);
  // Остаток зачитывается тому специалисту, кого выбрал админ
  // (carriedToTrainerId), иначе — тому же, у кого он образовался. Несколько
  // остатков на одного получателя суммируются.
  const byTrainer = new Map();
  for (const s of settlements) {
    if (s.status !== 'CARRIED_OVER') continue;
    const target = s.carriedToTrainerId ?? s.trainerId;
    byTrainer.set(target, (byTrainer.get(target) ?? 0) + s.balance);
  }
  return byTrainer;
}

async function monthPlanContext(year, month) {
  const closedDays = await ClosedDayModel.listForMonth(year, month);
  const closedSet = new Set(closedDays.map((c) => c.date.toISOString().slice(0, 10)));
  const monthDates = getMonthDateList(year, month);
  const pauses = await TrainerPauseModel.listOverlappingMonth(year, month);
  const pausesByTrainer = new Map();
  for (const p of pauses) {
    if (!pausesByTrainer.has(p.trainerId)) pausesByTrainer.set(p.trainerId, []);
    pausesByTrainer.get(p.trainerId).push(p);
  }
  const sessionPlanByTrainer = await sessionPlanForMonth(year, month);
  return { closedSet, monthDates, pausesByTrainer, sessionPlanByTrainer };
}

// План по реальным занятиям месяца (03.11.2026): занятия, удалённые или
// добавленные вручную в «Занятиях», должны влиять на «к оплате» — раньше
// план брался только из шаблона, и удалённые занятия Мисс Лю продолжали
// считаться, а 10 «Иголок», добавленных вручную без слота в шаблоне, давали 0.
// CLOSED_DAY (центр закрыт) и MAKEUP (отработка расходует уже оплаченный
// слот) в план не входят. null — занятия месяца ещё не созданы (будущий
// месяц), тогда план считается по шаблону.
async function sessionPlanForMonth(year, month) {
  const childId = await getChildId();
  const total = await prisma.session.count({ where: { childId, year, month } });
  if (total === 0) return null;
  const groups = await prisma.session.groupBy({
    by: ['plannedTrainerId'],
    where: { childId, year, month, status: { notIn: ['CLOSED_DAY', 'MAKEUP'] } },
    _count: { _all: true },
  });
  return new Map(groups.map((g) => [g.plannedTrainerId, g._count._all]));
}

// Plan = number of (day, slot) matches from the schedule template in the
// given month, excluding closed days, days paused for that specific
// specialist (отпуск и т.п. — §2.7.1) and days before the specialist's
// startDate (замена с середины месяца — иначе план считался за весь месяц,
// 21.10.2026).
function planForTrainer(trainer, { closedSet, monthDates, pausesByTrainer, sessionPlanByTrainer }) {
  if (sessionPlanByTrainer) return sessionPlanByTrainer.get(trainer.id) ?? 0;

  const activeSlots = trainer.slots.filter((s) => s.isActive);
  const trainerPauses = pausesByTrainer.get(trainer.id) || [];
  let plan = 0;

  for (const date of monthDates) {
    const key = date.toISOString().slice(0, 10);
    if (closedSet.has(key)) continue;
    if (isPausedOn(date, trainerPauses)) continue;
    if (isBeforeStart(date, trainer)) continue;
    const weekday = isoWeekday(date);
    plan += activeSlots.filter((s) => s.weekday === weekday).length;
  }

  return plan;
}

// "План по графику" используется и калькулятором оплаты (2.7), и
// напоминанием 1-7 числа — оба смотрят ВПЕРЁД, поэтому деактивированный
// специалист из них правильно исчезает (платить/напоминать не о ком).
async function computePlanByTrainer(year, month) {
  const trainers = await TrainerModel.listAll({ onlyActive: true });
  const ctx = await monthPlanContext(year, month);
  return trainers.map((trainer) => ({ trainer, plan: planForTrainer(trainer, ctx) }));
}

// Вариант для сверки/отчёта за КОНКРЕТНЫЙ (обычно уже прошедший) месяц:
// включает текущих активных специалистов плюс любого, кто сейчас
// деактивирован, но указан в extraTrainerIds (т.е. реально имел в этом
// месяце занятия/оплаты/сверку). Без этого отключение специалиста задним
// числом стирало его историю из уже закрытых месяцев — регрессия
// 03.10.2026, см. основную заметку §20.
async function computePlanByTrainerForMonth(year, month, extraTrainerIds) {
  const allTrainers = await TrainerModel.listAll();
  const ctx = await monthPlanContext(year, month);
  // Активный специалист, начавший работать позже этого месяца (startDate
  // после его последнего дня), в отчёт за этот месяц не попадает.
  const monthEnd = ctx.monthDates[ctx.monthDates.length - 1];
  const relevant = allTrainers.filter(
    (t) => extraTrainerIds.has(t.id) || (t.isActive && !isBeforeStart(monthEnd, t)),
  );
  return relevant.map((trainer) => ({ trainer, plan: planForTrainer(trainer, ctx) }));
}

async function calculateForecast(year, month) {
  const planByTrainer = await computePlanByTrainer(year, month);
  const carryAdjustments = await getCarryAdjustments(year, month);

  const breakdown = planByTrainer.map(({ trainer, plan }) => {
    const rate = trainer.level.rate;
    const grossAmount = plan * rate;
    const carryBalance = carryAdjustments.get(trainer.id) ?? 0;
    const amount = grossAmount - carryBalance;
    return {
      trainerId: trainer.id,
      trainerName: trainer.name,
      levelCode: trainer.level.code,
      levelName: trainer.level.name,
      rate,
      plan,
      grossAmount,
      carryBalance,
      amount,
    };
  });

  const total = breakdown.reduce((sum, b) => sum + b.amount, 0);

  return { year, month, breakdown, total };
}

// Статус оплаты специалиста за месяц (ТЗ v2, §2.10) — вычисляется, не
// хранится: сравнивает фактически внесённое (сумма всех MonthlyPayment за
// месяц) с "к оплате" из калькулятора (уже с учётом переноса, §2.7/§2.9).
async function calculatePaymentStatus(year, month) {
  const forecast = await calculateForecast(year, month);
  const payments = await PaymentModel.listForMonth(year, month);

  const paidByTrainer = new Map();
  const paidSessionsByTrainer = new Map();
  for (const p of payments) {
    paidByTrainer.set(p.trainerId, (paidByTrainer.get(p.trainerId) || 0) + p.totalAmount);
    paidSessionsByTrainer.set(p.trainerId, (paidSessionsByTrainer.get(p.trainerId) || 0) + p.paidSessions);
  }

  const rows = forecast.breakdown.map((b) => {
    const paidAmount = paidByTrainer.get(b.trainerId) || 0;
    // Оплачены все занятия плана — значит оплачено, даже если сумма меньше
    // «план × полная ставка»: скидка 10% (§2.10.1) уменьшает сумму, но не
    // число занятий (03.11.2026: Усмон, 22 занятия со скидкой, висел
    // «Частично»).
    const allSessionsPaid = b.plan > 0 && (paidSessionsByTrainer.get(b.trainerId) || 0) >= b.plan;
    const status = allSessionsPaid ? 'PAID' : computePaymentStatus(b.amount, paidAmount);
    return {
      trainerId: b.trainerId,
      trainerName: b.trainerName,
      toPay: b.amount,
      // Для формы «Внести оплату»: сумму предлагать уже за вычетом переноса.
      plan: b.plan,
      rate: b.rate,
      carryBalance: b.carryBalance,
      paidAmount,
      remaining: status === 'PAID' ? 0 : Math.max(b.amount - paidAmount, 0),
      status,
    };
  });

  return { year, month, rows };
}

// Неподтверждённые праздники (UNKNOWN) месяца, попадающие на будний день, и
// на сколько уменьшится "к оплате", если центр в этот день окажется закрыт
// (ТЗ v2, §2.13). Праздник считается рабочим днём, пока не подтверждено
// обратное — это только предупреждение, план (§2.6) не меняется.
async function getUnconfirmedHolidayWarnings(year, month) {
  const holidays = await HolidayModel.listForMonth(year, month);
  const unknownWeekdayHolidays = holidays.filter((h) => h.status === 'UNKNOWN' && isoWeekday(h.date) <= 5);
  if (unknownWeekdayHolidays.length === 0) return [];

  const trainers = await TrainerModel.listAll({ onlyActive: true });

  return unknownWeekdayHolidays.map((h) => {
    const weekday = isoWeekday(h.date);
    const impact = trainers.reduce((sum, t) => {
      if (isBeforeStart(h.date, t)) return sum;
      const slotsThatDay = t.slots.filter((s) => s.isActive && s.weekday === weekday).length;
      return sum + slotsThatDay * t.level.rate;
    }, 0);
    return { date: h.date, title: h.title, impact };
  });
}

module.exports = {
  getCarryAdjustments,
  planForTrainer,
  computePlanByTrainer,
  computePlanByTrainerForMonth,
  calculateForecast,
  calculatePaymentStatus,
  getUnconfirmedHolidayWarnings,
};
