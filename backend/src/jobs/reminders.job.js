const cron = require('node-cron');
const { Markup } = require('telegraf');
const config = require('../config/default');
const UserModel = require('../models/User');
const SessionModel = require('../models/Session');
const HolidayModel = require('../models/Holiday');
const FamilyMemberModel = require('../models/FamilyMember');
const { webAppKeyboard } = require('../controllers/botController');
const { generateMonth } = require('../services/monthGenerator.service');
const {
  calculateForecast,
  calculatePaymentStatus,
  getUnconfirmedHolidayWarnings,
} = require('../services/forecast.service');
const { calculateMonthlyReconciliation } = require('../services/reconciliation.service');
const { closeMonth } = require('../services/settlement.service');
const SettlementModel = require('../models/Settlement');
const { getPeriodStats } = require('../services/stats.service');
const { sendDueCheckins } = require('../services/checkin.service');
const { createBackup } = require('../services/backup.service');
const { formatMoney, formatMoneySigned } = require('../utils/money');
const {
  todayDateOnly,
  dateOnly,
  currentHM,
  nowYearMonth,
  nowTz,
  isLastDayOfMonth,
  isoWeekday,
  formatDateLong,
  monthName,
  prevMonthOf,
} = require('../utils/date');

// Денежные рассылки (калькулятор, напоминание об оплате, итог месяца) идут
// только тем, кому владелец открыл деньги (ТЗ v2, §2.14: FamilyMember.
// canSeeMoney) и кто не выключил именно денежные напоминания (paymentPings).
async function moneyAudienceUsers() {
  const members = await FamilyMemberModel.listAll();
  return members.filter((m) => m.canSeeMoney && m.paymentPings).map((m) => m.user);
}

// Neon free-тариф считает CU-часы, пока compute НЕ приостановлен — любой
// запрос к БД сбрасывает её 5-минутный таймер автосуспенда. Чат-чекины и
// напоминание о неотмеченных занятиях раньше дёргали БД каждую минуту
// круглосуточно без остановки — это держало compute активным 24/7 и само
// по себе исчерпывало месячный лимит (100 CU-часов = ~16-17 дней непрерывной
// работы при 0.25 CU), даже без отдельного keep-alive-пинга. 19.10.2026:
// лимит превышен, Neon заблокировала все запросы. Вместо круглосуточного
// опроса — "тихие часы" (ночью и рано утром ни занятий, ни разумного времени
// напоминаний не бывает): обе per-minute задачи теперь выходят ДО любого
// обращения к БД вне окна 08:00–21:00 по Ташкенту, оставляя Neon спать
// большую часть суток вместо вечного бодрствования.
function isActiveHours() {
  const hour = nowTz().hour();
  return hour >= 8 && hour < 21;
}

// Overlap-guard (аудит надёжности, фаза 3): node-cron не мешает новому тику
// стартовать, пока предыдущий ещё выполняется — при временном подвисании
// Neon несколько тиков подряд могут наложиться друг на друга, отправляя
// дублирующиеся сообщения и вычерпывая небольшой пул соединений Prisma.
// Оборачивает каждую задачу так, чтобы новый тик, пока старый не завершён,
// тихо пропускался, а не запускался поверх.
function withOverlapGuard(name, fn) {
  let running = false;
  return async () => {
    if (running) {
      console.error(`Тик "${name}" пропущен — предыдущий запуск ещё не завершился`);
      return;
    }
    running = true;
    try {
      await fn();
    } finally {
      running = false;
    }
  };
}

// Оповещение владельца об ошибках фоновых задач (аудит надёжности, фаза 4).
// Раньше падение cron-джобы уходило только в console.error — в логи
// Render, которые никто не читает, пока сам не заметит нестыковку (месяц
// не закрылся, чекин не пришёл). Раз в час максимум на задачу — чтобы
// продолжительный сбой (например, Neon недоступна) не заваливал владельца
// одинаковыми сообщениями на каждом тике.
const errorNotifyCooldown = new Map();
const ERROR_NOTIFY_COOLDOWN_MS = 60 * 60 * 1000;

// Один нерабочий чат (пользователь заблокировал бота, удалил аккаунт —
// Telegram отвечает 400 "chat not found") раньше обрывал ВЕСЬ цикл
// рассылки: исключение из sendMessage внутри for-цикла уходило прямо в
// внешний try/catch задачи, и все пользователи ПОСЛЕ проблемного в списке
// не получали сообщение вообще ни в этом тике, ни в следующих (ошибка
// повторялась каждую минуту на той же самой точке). Найдено 23.09.2026 по
// логу «Фоновая задача "напоминание о неотмеченных занятиях" не
// выполнилась: 400: Bad Request: chat not found». safeSend ловит ошибку
// на месте, чтобы рассылка продолжалась для остальных получателей.
async function safeSend(bot, telegramId, text, extra) {
  try {
    await bot.telegram.sendMessage(Number(telegramId), text, extra);
  } catch (err) {
    console.error(`Не удалось отправить сообщение пользователю ${telegramId}:`, err.message);
  }
}

async function notifyOwnerOfError(bot, jobName, err) {
  console.error(`Ошибка фоновой задачи «${jobName}»:`, err.message);
  if (!config.ownerTelegramId) return;

  const last = errorNotifyCooldown.get(jobName) || 0;
  if (Date.now() - last < ERROR_NOTIFY_COOLDOWN_MS) return;
  errorNotifyCooldown.set(jobName, Date.now());

  try {
    await bot.telegram.sendMessage(
      Number(config.ownerTelegramId),
      `⚠️ Фоновая задача «${jobName}» не выполнилась:\n${err.message}\n\nПодробности — в логах Render. Если это разовый сбой, следующий тик обычно чинит сам; если повторяется — стоит проверить вручную.`,
    );
  } catch (notifyErr) {
    console.error('Не удалось уведомить владельца об ошибке фоновой задачи:', notifyErr.message);
  }
}

function startReminderJobs(bot) {
  // Every minute: send the "unmarked sessions today" reminder to any user
  // whose personal reminderTime matches the current time in Tashkent.
  cron.schedule(
    '* * * * *',
    withOverlapGuard('напоминание о неотмеченных занятиях', async () => {
      try {
        if (!isActiveHours()) return;
        const hm = currentHM();
        const users = await UserModel.listAll();
        const today = todayDateOnly();
        const unmarkedCount = await SessionModel.countUnmarkedForDate(today);

        if (unmarkedCount === 0) return;

        for (const user of users) {
          if (!user.remindersOn) continue;
          if (user.reminderTime !== hm) continue;

          await safeSend(bot, user.telegramId, `Отметьте занятия за сегодня: ${unmarkedCount} не отмечено.`, webAppKeyboard());
        }
      } catch (err) {
        await notifyOwnerOfError(bot, 'напоминание о неотмеченных занятиях', err);
      }
    }),
    { timezone: config.timezone },
  );

  // Каждую минуту — чат-чекины через 5 минут после конца занятия (ТЗ v2, §7.1).
  cron.schedule(
    '* * * * *',
    withOverlapGuard('чат-чекины', async () => {
      try {
        if (!isActiveHours()) return;
        await sendDueCheckins(bot);
      } catch (err) {
        await notifyOwnerOfError(bot, 'чат-чекины', err);
      }
    }),
    { timezone: config.timezone },
  );

  // 1st day of the month, 09:00 — payment calculator for the new month.
  cron.schedule(
    '0 9 1 * *',
    async () => {
      try {
        const { year, month } = nowYearMonth();
        const forecast = await calculateForecast(year, month);
        const holidayWarnings = await getUnconfirmedHolidayWarnings(year, month);
        const users = await moneyAudienceUsers();

        const lines = forecast.breakdown.map(
          (b) => `${b.trainerName} (${b.levelName}) — ${b.plan} × ${formatMoney(b.rate)} = ${formatMoney(b.amount)}`,
        );
        let text =
          `Расчёт оплаты на ${monthName(month)} ${year}:\n\n${lines.join('\n')}\n\n` +
          `Итого: ${formatMoney(forecast.total)}\n\n` +
          `Пожалуйста, оплатите до 7 числа.`;

        for (const w of holidayWarnings) {
          text +=
            `\n\nВ этом месяце ${formatDateLong(w.date)} — ${w.title}. ` +
            `Если центр будет закрыт, к оплате станет меньше на ${formatMoney(w.impact)}.`;
        }

        for (const user of users) {
          if (!user.remindersOn) continue;
          await safeSend(bot, user.telegramId, text, webAppKeyboard('Открыть оплаты'));
        }
      } catch (err) {
        await notifyOwnerOfError(bot, 'расчёт оплаты на месяц', err);
      }
    },
    { timezone: config.timezone },
  );

  // С 1 по 7 число в 10:00 — напоминание об оплате (ТЗ v2, §2.10), только
  // если кто-то ещё не оплачен или оплачен частично. После 7 числа
  // напоминания прекращаются сами — cron просто не совпадает по дате.
  cron.schedule(
    '0 10 1-7 * *',
    async () => {
      try {
        const { year, month } = nowYearMonth();
        const paymentStatus = await calculatePaymentStatus(year, month);
        const unpaid = paymentStatus.rows.filter((r) => r.status !== 'PAID');
        if (unpaid.length === 0) return;

        const paid = paymentStatus.rows.filter((r) => r.status === 'PAID');
        const lines = unpaid.map((r) => `• ${r.trainerName} — ${formatMoney(r.remaining)}`);
        let text = `💳 Оплата за ${monthName(month)}\nОсталось оплатить:\n${lines.join('\n')}`;
        if (paid.length) {
          text += `\n\nУже оплачено: ${paid.map((r) => r.trainerName).join(', ')}`;
        }

        const users = await moneyAudienceUsers();
        for (const user of users) {
          if (!user.remindersOn) continue;
          await safeSend(bot, user.telegramId, text, webAppKeyboard('Внести оплату'));
        }
      } catch (err) {
        await notifyOwnerOfError(bot, 'напоминание об оплате (1-7 число)', err);
      }
    },
    { timezone: config.timezone },
  );

  // Последний день месяца, 20:00 — итоговая сверка и закрытие месяца.
  //
  // Catch-up (аудит надёжности, фаза 3): closeMonth раньше запускался
  // только на этом ровно одном тике в году для каждого месяца — сбой Neon
  // именно в эту минуту навсегда оставлял месяц незакрытым, без переноса
  // остатка и без уведомления владельца, кроме строки в логах Render. Теперь
  // на каждом дневном тике, если сегодня не последний день месяца, но для
  // ПРЕДЫДУЩЕГО месяца ещё нет ни одной записи Settlement — значит, close
  // ещё не выполнялся (единственное место, создающее Settlement) — и
  // закрытие повторяется на следующий день автоматически.
  cron.schedule(
    '0 20 * * *',
    async () => {
      try {
        const n = nowTz();
        const isLastDay = isLastDayOfMonth(n.year(), n.month() + 1, n.date());
        const { year, month } = nowYearMonth();

        let targetYear = year;
        let targetMonth = month;
        if (!isLastDay) {
          // Catch-up — только в первые дни месяца, иначе при первом же
          // деплое этой фичи она попыталась бы задним числом закрыть все
          // месяцы, для которых Settlement ещё не существовал как модель.
          if (n.date() > 5) return;
          const prev = prevMonthOf(year, month);
          const alreadyClosed = (await SettlementModel.listForMonth(prev.year, prev.month)).length > 0;
          if (alreadyClosed) return;
          targetYear = prev.year;
          targetMonth = prev.month;
          console.error(`Закрытие месяца ${prev.month}.${prev.year} не выполнилось вовремя — досчитываю сейчас (catch-up)`);
        }

        const report = await calculateMonthlyReconciliation(targetYear, targetMonth);
        const { pendingDecisions } = await closeMonth(targetYear, targetMonth);
        const users = await moneyAudienceUsers();

        const lines = report.rows.map((r) => {
          const emoji = r.balance > 0 ? '🟢' : r.balance < 0 ? '🔴' : '⚪';
          return `${emoji} ${r.trainerName} — ${formatMoneySigned(r.balance)}`;
        });
        const totalEmoji = report.total > 0 ? '🟢' : report.total < 0 ? '🔴' : '⚪';
        let text =
          `Итоговая сверка за ${monthName(targetMonth)} ${targetYear}:\n\n${lines.join('\n')}\n\n` +
          `${totalEmoji} Общий итог: ${formatMoneySigned(report.total)}`;

        // «С начала года: состоялось NN% занятий» (ТЗ v2, §2.16).
        try {
          const yearStats = await getPeriodStats({ year: targetYear, month: 1 }, { year: targetYear, month: targetMonth });
          if (yearStats.total.attendanceRate != null) {
            text += `\n\nС начала года: состоялось ${Math.round(yearStats.total.attendanceRate * 100)}% занятий`;
          }
        } catch (err) {
          console.error('Не удалось посчитать статистику с начала года:', err.message);
        }

        if (report.rows.some((r) => r.balance > 0)) {
          text += '\n\n🟢 Переплата остаётся балансом этого месяца — вычтите её сами при следующей оплате.';
        }

        // Переплата остаётся в месяце (03.11.2026). Доплата (баланс < 0) ждёт
        // решения — по кнопке под сообщением для каждого такого специалиста.
        // «Внести цифры центра» (§2.12) доступна всегда, независимо от знака баланса.
        const decisionButtons = pendingDecisions.flatMap((d) => [
          [
            Markup.button.callback(
              `${d.trainerName}: оплатил отдельно`,
              `settlement_paid:${d.trainerId}:${targetYear}:${targetMonth}`,
            ),
          ],
          [
            Markup.button.callback(
              `${d.trainerName}: добавить к следующей оплате`,
              `settlement_carry:${d.trainerId}:${targetYear}:${targetMonth}`,
            ),
          ],
        ]);
        decisionButtons.push([
          Markup.button.callback('Внести цифры центра', `centerfigures_start:${targetYear}:${targetMonth}`),
        ]);
        const decisionKeyboard = Markup.inlineKeyboard(decisionButtons);

        for (const user of users) {
          if (!user.remindersOn) continue;
          await safeSend(bot, user.telegramId, text, decisionKeyboard);
        }
      } catch (err) {
        await notifyOwnerOfError(bot, 'итоговая сверка месяца', err);
      }
    },
    { timezone: config.timezone },
  );

  // За 2 дня и накануне праздника (будний день), 19:00 — спросить, работает
  // ли центр (ТЗ v2, §2.13). Если UNKNOWN остаётся и в день Х — день просто
  // считается рабочим, отдельного действия не требуется.
  cron.schedule(
    '0 19 * * *',
    async () => {
      try {
        const n = nowTz();
        const in1 = dateOnly(n.year(), n.month() + 1, n.date() + 1);
        const in2 = dateOnly(n.year(), n.month() + 1, n.date() + 2);
        const candidates = [in1, in2].filter((d) => isoWeekday(d) <= 5);
        if (candidates.length === 0) return;

        const users = await UserModel.listAll();
        for (const date of candidates) {
          const holidays = await HolidayModel.listUnknownBetween(date, date);
          for (const h of holidays) {
            const daysLeft = date.getTime() === in1.getTime() ? 'Завтра' : 'Послезавтра';
            const text = `🎉 ${daysLeft}, ${formatDateLong(h.date)} — ${h.title}\nЦентр в этот день работает?`;
            const keyboard = Markup.inlineKeyboard([
              [Markup.button.callback('✅ Работает', `holiday_open:${h.id}`)],
              [Markup.button.callback('🚫 Закрыт', `holiday_closed:${h.id}`)],
              [Markup.button.callback('Ещё не знаю', `holiday_unknown:${h.id}`)],
            ]);
            for (const user of users) {
              if (!user.remindersOn) continue;
              await safeSend(bot, user.telegramId, text, keyboard);
            }
          }
        }
      } catch (err) {
        await notifyOwnerOfError(bot, 'вопрос о праздничном дне', err);
      }
    },
    { timezone: config.timezone },
  );

  // Воскресенье, 21:00 — резервная копия данных семьи владельцу (ТЗ v2, §2.18).
  cron.schedule(
    '0 21 * * 0',
    async () => {
      try {
        if (!config.ownerTelegramId) return;
        const backup = await createBackup();
        const dateKey = todayDateOnly().toISOString().slice(0, 10);
        const buffer = Buffer.from(JSON.stringify(backup, null, 2), 'utf-8');
        await bot.telegram.sendDocument(Number(config.ownerTelegramId), {
          source: buffer,
          filename: `backup_${dateKey}.json`,
        });
      } catch (err) {
        await notifyOwnerOfError(bot, 'еженедельный бэкап', err);
      }
    },
    { timezone: config.timezone },
  );

  // Daily at 00:05 — make sure the current month's sessions exist
  // (idempotent, safe to run repeatedly; also covers schedule template changes).
  cron.schedule(
    '5 0 * * *',
    async () => {
      try {
        const { year, month } = nowYearMonth();
        await generateMonth(year, month, { onlyIfEmpty: true });
      } catch (err) {
        await notifyOwnerOfError(bot, 'автогенерация занятий месяца', err);
      }
    },
    { timezone: config.timezone },
  );

  // Каждые 10 минут — self-ping собственного публичного URL, чтобы Render
  // (бесплатный тариф) не усыплял сервис после 15 минут без входящих запросов.
  // Интервал (не привязан к таймзоне) — сработает даже если RENDER_EXTERNAL_URL
  // недоступен локально: тогда задача просто не регистрируется. Статический
  // ответ /api/health не трогает Neon — держит живым только сам процесс
  // Render, что и требуется (budget CU-часов Neon не расходует).
  //
  // Исторически (28.09.2026) здесь же стоял отдельный DB keep-alive-пинг —
  // убран 19.10.2026: он не давал Neon засыпать 24/7, что само по себе
  // исчерпало месячный лимит 100 CU-часов примерно за 2.5 недели (см.
  // isActiveHours() выше — именно так теперь ограничивается расход часов).
  if (config.externalUrl && config.selfPingEnabled) {
    cron.schedule('*/10 * * * *', async () => {
      try {
        const res = await fetch(`${config.externalUrl}/api/health`);
        if (!res.ok) {
          console.error(`Self-ping: сервер ответил статусом ${res.status}`);
        }
      } catch (err) {
        console.error('Self-ping не удался:', err.message);
      }
    });
    console.log(`Self-ping включён: каждые 10 минут → ${config.externalUrl}/api/health`);
  } else {
    console.log('Self-ping отключён (нет RENDER_EXTERNAL_URL/SELF_URL или SELF_PING_ENABLED=false)');
  }
}

module.exports = { startReminderJobs };
