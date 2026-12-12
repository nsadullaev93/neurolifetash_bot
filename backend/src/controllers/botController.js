const { Markup } = require('telegraf');
const config = require('../config/default');
const UserModel = require('../models/User');
const SessionModel = require('../models/Session');
const { todayDateOnly, formatDateRu, nowYearMonth, monthName, currentHM } = require('../utils/date');
const { formatMoney, formatMoneySigned } = require('../utils/money');
const { calculateMonthlyReconciliation } = require('../services/reconciliation.service');
const { markPaidSeparately, markCarriedOver } = require('../services/settlement.service');
const SettlementModel = require('../models/Settlement');
const HolidayModel = require('../models/Holiday');
const ClosedDayModel = require('../models/ClosedDay');
const FamilyMemberModel = require('../models/FamilyMember');
const TrainerModel = require('../models/Trainer');
const InviteModel = require('../models/Invite');
const { resolveAccess, isAllowedTelegramId } = require('../utils/access');
const conversationState = require('../utils/conversationState');
const { buildMonthlyReportPdf } = require('../services/pdfReport.service');
const { buildDiaryPdf } = require('../services/pdfDiary.service');
const { getChildName } = require('../utils/scope');
const { prevMonthOf, dateOnly, daysInMonth } = require('../utils/date');
const { getPeriodStats } = require('../services/stats.service');
const checkin = require('../services/checkin.service');
const dayCard = require('../services/checkinDayCard.service');
const DayCheckinModel = require('../models/DayCheckin');
const SessionNoteModel = require('../models/SessionNote');
const { combineDateAndTime } = require('../utils/date');
const { logAudit } = require('../utils/audit');

// Владелец семьи (ТЗ v2, §2.14) — источник истины теперь FamilyMember.role,
// а не только OWNER_TELEGRAM_ID (тот остаётся внешним гейтом доступа к
// самому боту, см. utils/access.js). Используется для действий, которые ТЗ
// резервирует за владельцем: закрытие месяца, цифры центра, приглашения.
async function isOwnerRole(userId) {
  const member = await FamilyMemberModel.findByUserId(userId);
  return member?.role === 'OWNER';
}

function isOwner(telegramId) {
  return !!config.ownerTelegramId && String(telegramId) === String(config.ownerTelegramId);
}

// Убирает инлайн-кнопки с сообщения, по которому только что нажали (аудит
// надёжности, фаза 6). Такие одноразовые шаги диалога, как выбор месяца/
// языка для /report и /diary, раньше оставались бессрочно нажимаемыми —
// не ломались, но зря собирали дубли отчётов при случайном повторном тапе.
// Не критично, если сообщение старше 48ч и Telegram не даёт его
// редактировать — тогда просто оставляем как есть.
async function clearInlineButtons(ctx) {
  try {
    await ctx.editMessageReplyMarkup(undefined);
  } catch (err) {
    console.error('Не удалось убрать инлайн-кнопки:', err.message);
  }
}

// Telegram rejects any inline button (web_app or plain url) pointing at
// http://localhost — it requires a real public https:// address. Until
// ngrok is set up (see final setup guide), WEBAPP_URL is still localhost,
// so skip the button entirely rather than let Telegram reject the whole
// message (which would otherwise crash the send).
function isUsableWebAppUrl(url) {
  if (!url.startsWith('https://')) return false;
  try {
    const host = new URL(url).hostname;
    return host !== 'localhost' && host !== '127.0.0.1';
  } catch {
    return false;
  }
}

function webAppKeyboard(text = 'Открыть журнал занятий') {
  if (!isUsableWebAppUrl(config.webAppUrl)) return undefined;
  return Markup.inlineKeyboard([Markup.button.webApp(text, config.webAppUrl)]);
}

function setupBot(bot) {
  // Prevents an error in any single handler (e.g. a rejected Telegram API
  // call) from crashing the whole bot/backend process.
  bot.catch((err, ctx) => {
    console.error(`Ошибка бота при обработке ${ctx.updateType}:`, err.message);
  });

  bot.start(async (ctx) => {
    // Вступление по пригласительной ссылке (ТЗ v2, §2.14): t.me/<бот>?start=inv_<код>.
    // Минует очередь запроса доступа — код сам по себе является приглашением.
    // claim() занимает код одним атомарным UPDATE ДО какой-либо другой
    // асинхронной работы (аудит надёжности, фаза 1) — так что второй человек,
    // открывший ту же ссылку почти одновременно, гарантированно получает null.
    const payload = ctx.startPayload || '';
    if (payload.startsWith('inv_')) {
      const invite = await InviteModel.claim(payload.slice(4));
      if (invite) {
        const user = await UserModel.upsertFromTelegram(ctx.from);
        if (user.accessStatus !== 'APPROVED') {
          await UserModel.setAccessStatus(user.telegramId, 'APPROVED');
        }
        const existingMember = await FamilyMemberModel.findByUserId(user.id);
        if (!existingMember) {
          await FamilyMemberModel.createFromInvite(user, invite);
        }
        await ctx.reply('Добро пожаловать в семью! Нажмите кнопку, чтобы открыть журнал занятий.', webAppKeyboard());
        return;
      }
      await ctx.reply(await InviteModel.diagnoseFailure(payload.slice(4)));
    }

    const { status } = await resolveAccess(ctx.from);

    if (status === 'pending') {
      return ctx.reply(
        'Ваш запрос на доступ отправлен администратору. ' +
          'Как только он его рассмотрит, вы получите уведомление здесь же.',
      );
    }
    if (status === 'rejected') {
      return ctx.reply('Доступ к этому боту отклонён администратором.');
    }

    const keyboard = webAppKeyboard();
    const note = keyboard ? '' : '\n\n(Кнопка появится после настройки ngrok — см. инструкцию.)';
    await ctx.reply(
      'Здравствуйте! Это журнал занятий в реабилитационном центре.\n\n' +
        'Здесь вы можете отмечать проведённые занятия, вносить оплаты и следить за балансом по каждому специалисту.' +
        note,
      keyboard,
    );
  });

  bot.command('today', async (ctx) => {
    const { status } = await resolveAccess(ctx.from);
    if (status !== 'approved') return;

    const today = todayDateOnly();
    const sessions = await SessionModel.listForDate(today);

    if (sessions.length === 0) {
      return ctx.reply(`${formatDateRu(today)}\n\nНа сегодня занятий не запланировано.`);
    }

    const lines = sessions.map((s) => {
      const trainer = s.actualTrainer || s.plannedTrainer;
      const statusLabel = config.statusLabels[s.status];
      const emoji = s.status === 'COMPLETED' || s.status === 'MAKEUP' ? '✅' : s.status === 'PLANNED' ? '⬜' : '❌';
      return `${emoji} ${s.startTime}–${s.endTime} · ${trainer.name} — ${statusLabel}`;
    });

    await ctx.reply(`Занятия на сегодня, ${formatDateRu(today)}:\n\n${lines.join('\n')}`, webAppKeyboard());
  });

  bot.command('balance', async (ctx) => {
    const { status, user } = await resolveAccess(ctx.from);
    if (status !== 'approved') return;

    const member = await FamilyMemberModel.findByUserId(user.id);
    if (!member?.canSeeMoney) {
      return ctx.reply('Владелец семьи пока не открыл вам доступ к деньгам.');
    }

    const { year, month } = nowYearMonth();
    const report = await calculateMonthlyReconciliation(year, month);

    const lines = report.rows.map((r) => {
      const emoji = r.balance > 0 ? '🟢' : r.balance < 0 ? '🔴' : '⚪';
      return `${emoji} ${r.trainerName} — проведено ${r.completed} из ${r.paid} оплаченных · ${formatMoneySigned(r.balance)}`;
    });

    const totalEmoji = report.total > 0 ? '🟢' : report.total < 0 ? '🔴' : '⚪';
    const text =
      `Баланс за текущий месяц:\n\n${lines.join('\n')}\n\n` +
      `${totalEmoji} Итого: ${formatMoneySigned(report.total)}`;

    await ctx.reply(text, webAppKeyboard('Открыть отчёт'));
  });

  // Краткая статистика за последние 3 месяца (ТЗ v2, §2.16). Проценты
  // посещаемости видят все, денежные суммы — только у кого открыты деньги.
  bot.command('stats', async (ctx) => {
    const { status, user } = await resolveAccess(ctx.from);
    if (status !== 'approved') return;

    const { year, month } = nowYearMonth();
    let fromYear = year;
    let fromMonth = month;
    for (let i = 1; i < 3; i++) {
      ({ year: fromYear, month: fromMonth } = prevMonthOf(fromYear, fromMonth));
    }

    const result = await getPeriodStats({ year: fromYear, month: fromMonth }, { year, month });
    const member = await FamilyMemberModel.findByUserId(user.id);
    const canSeeMoney = !!member?.canSeeMoney;

    const pct = (v) => (v == null ? '—' : `${Math.round(v * 100)}%`);
    const lines = result.rows.map((r) => `• ${r.name} — посещаемость ${pct(r.attendanceRate)}, надёжность ${pct(r.reliability)}`);
    let text = `📊 Статистика за последние 3 месяца:\n\n${lines.join('\n')}\n\nВсего: состоялось ${pct(result.total.attendanceRate)} занятий`;
    if (canSeeMoney) {
      text += `\nПроведено на сумму: ${formatMoney(result.total.valueConducted)}`;
    }

    await ctx.reply(text, webAppKeyboard('Подробнее'));
  });

  // PDF-отчёт за месяц (ТЗ v2, §2.11): месяц → язык → документ в чат.
  bot.command('report', async (ctx) => {
    const { status, user } = await resolveAccess(ctx.from);
    if (status !== 'approved') return;
    const member = await FamilyMemberModel.findByUserId(user.id);
    if (!member?.canSeeMoney) {
      return ctx.reply('Владелец семьи пока не открыл вам доступ к деньгам.');
    }

    const { year, month } = nowYearMonth();
    const { year: prevYear, month: prevMonth } = prevMonthOf(year, month);
    const keyboard = Markup.inlineKeyboard([
      [Markup.button.callback('Текущий месяц', `report_month:${year}:${month}`)],
      [Markup.button.callback('Прошлый месяц', `report_month:${prevYear}:${prevMonth}`)],
    ]);
    await ctx.reply('За какой месяц сформировать отчёт?', keyboard);
  });

  bot.action(/^report_month:(\d+):(\d+)$/, async (ctx) => {
    const { status } = await resolveAccess(ctx.from);
    if (status !== 'approved') return ctx.answerCbQuery();
    await ctx.answerCbQuery();
    await clearInlineButtons(ctx); // «За какой месяц» уже отвечено — кнопки больше не нужны

    const [, yearStr, monthStr] = ctx.match;
    const keyboard = Markup.inlineKeyboard([
      [
        Markup.button.callback('🇷🇺 Русский', `report_lang:ru:${yearStr}:${monthStr}`),
        Markup.button.callback("🇺🇿 O'zbekcha", `report_lang:uz:${yearStr}:${monthStr}`),
      ],
      [Markup.button.callback('🇨🇳 中文', `report_lang:zh:${yearStr}:${monthStr}`)],
    ]);
    await ctx.reply('На каком языке?', keyboard);
  });

  bot.action(/^report_lang:(ru|uz|zh):(\d+):(\d+)$/, async (ctx) => {
    const { status } = await resolveAccess(ctx.from);
    if (status !== 'approved') return ctx.answerCbQuery();
    await ctx.answerCbQuery('Формирую отчёт…');
    await clearInlineButtons(ctx);

    const [, lang, yearStr, monthStr] = ctx.match;
    const year = Number(yearStr);
    const month = Number(monthStr);

    try {
      const childName = await getChildName();
      const pdf = await buildMonthlyReportPdf(year, month, lang, childName);
      const filename = `sverka_${year}-${String(month).padStart(2, '0')}_${lang}.pdf`;
      await ctx.replyWithDocument({ source: pdf, filename });
    } catch (err) {
      console.error('Не удалось сформировать PDF-отчёт:', err.message);
      await ctx.reply('Не получилось сформировать отчёт, попробуйте ещё раз чуть позже.');
    }
  });

  // Дневник занятий за период в PDF (ТЗ v2, §2.15) — не денежные данные,
  // доступно любому одобренному участнику семьи.
  bot.command('diary', async (ctx) => {
    const { status } = await resolveAccess(ctx.from);
    if (status !== 'approved') return;

    const { year, month } = nowYearMonth();
    const { year: prevYear, month: prevMonth } = prevMonthOf(year, month);
    const keyboard = Markup.inlineKeyboard([
      [Markup.button.callback('Текущий месяц', `diary_month:${year}:${month}`)],
      [Markup.button.callback('Прошлый месяц', `diary_month:${prevYear}:${prevMonth}`)],
    ]);
    await ctx.reply('За какой месяц выгрузить дневник?', keyboard);
  });

  bot.action(/^diary_month:(\d+):(\d+)$/, async (ctx) => {
    const { status } = await resolveAccess(ctx.from);
    if (status !== 'approved') return ctx.answerCbQuery();
    await ctx.answerCbQuery();
    await clearInlineButtons(ctx);

    const [, yearStr, monthStr] = ctx.match;
    const keyboard = Markup.inlineKeyboard([
      [
        Markup.button.callback('🇷🇺 Русский', `diary_lang:ru:${yearStr}:${monthStr}`),
        Markup.button.callback("🇺🇿 O'zbekcha", `diary_lang:uz:${yearStr}:${monthStr}`),
      ],
      [Markup.button.callback('🇨🇳 中文', `diary_lang:zh:${yearStr}:${monthStr}`)],
    ]);
    await ctx.reply('На каком языке?', keyboard);
  });

  bot.action(/^diary_lang:(ru|uz|zh):(\d+):(\d+)$/, async (ctx) => {
    const { status } = await resolveAccess(ctx.from);
    if (status !== 'approved') return ctx.answerCbQuery();
    await ctx.answerCbQuery('Формирую дневник…');
    await clearInlineButtons(ctx);

    const [, lang, yearStr, monthStr] = ctx.match;
    const year = Number(yearStr);
    const month = Number(monthStr);

    try {
      const childName = await getChildName();
      const from = dateOnly(year, month, 1);
      const to = dateOnly(year, month, daysInMonth(year, month));
      const pdf = await buildDiaryPdf(from, to, lang, childName);
      const filename = `diary_${year}-${String(month).padStart(2, '0')}_${lang}.pdf`;
      await ctx.replyWithDocument({ source: pdf, filename });
    } catch (err) {
      console.error('Не удалось сформировать PDF-дневник:', err.message);
      await ctx.reply('Не получилось сформировать дневник, попробуйте ещё раз чуть позже.');
    }
  });

  // Показывает Telegram ID отправителя. Не требует доступа и не создаёт
  // пользователя — нужна только чтобы узнать свой ID (для владельца — чтобы
  // вписать его в OWNER_TELEGRAM_ID, для остальных — если понадобится
  // добавить в ALLOWED_TELEGRAM_IDS в обход очереди запроса).
  bot.command('myid', (ctx) => {
    ctx.reply(`Ваш Telegram ID: ${ctx.from.id}`);
  });

  // Приглашение члена семьи (ТЗ v2, §2.14) — временно как команда бота,
  // пока не готов экран «Настройки» в Mini App (см. фазу 15 доработок).
  bot.command('invite', async (ctx) => {
    const { status, user } = await resolveAccess(ctx.from);
    if (status !== 'approved') return;
    if (!(await isOwnerRole(user.id))) {
      return ctx.reply('Приглашать новых участников может только владелец.');
    }

    const username = ctx.botInfo?.username;
    if (!username) return ctx.reply('Бот сейчас недоступен, попробуйте чуть позже.');

    const invite = await InviteModel.create(user.id);
    const link = `https://t.me/${username}?start=inv_${invite.code}`;
    await ctx.reply(`Ссылка для приглашения (действует 24 часа):\n${link}\n\nПерешлите её тому, кого хотите добавить.`);
  });

  // Кнопки «Разрешить» / «Отклонить» из карточки запроса на доступ,
  // которую видит только владелец (OWNER_TELEGRAM_ID).
  bot.action(/^access_(approve|reject):(\d+)$/, async (ctx) => {
    if (!isOwner(ctx.from.id)) {
      return ctx.answerCbQuery('Недостаточно прав', { show_alert: true });
    }

    const [, action, telegramIdStr] = ctx.match;
    const newStatus = action === 'approve' ? 'APPROVED' : 'REJECTED';

    try {
      await UserModel.setAccessStatus(telegramIdStr, newStatus);
    } catch (err) {
      return ctx.answerCbQuery('Пользователь не найден', { show_alert: true });
    }

    await ctx.answerCbQuery(action === 'approve' ? 'Доступ разрешён' : 'Доступ отклонён');

    const decisionLabel = action === 'approve' ? '✅ Разрешено' : '❌ Отклонено';
    const originalText = ctx.callbackQuery.message?.text || '';
    try {
      await ctx.editMessageText(`${originalText}\n\n${decisionLabel}`);
    } catch (err) {
      console.error('Не удалось обновить карточку запроса на доступ:', err.message);
    }

    const notifyText =
      action === 'approve'
        ? 'Ваш доступ одобрен! Нажмите /start, чтобы открыть журнал занятий.'
        : 'Ваш запрос на доступ отклонён.';
    try {
      await ctx.telegram.sendMessage(Number(telegramIdStr), notifyText);
    } catch (err) {
      console.error('Не удалось уведомить пользователя о решении по доступу:', err.message);
    }
  });

  // Список всех, у кого есть (или был) доступ, с кнопками отзыва — только
  // для владельца (OWNER_TELEGRAM_ID).
  bot.command('users', async (ctx) => {
    if (!isOwner(ctx.from.id)) return;

    const users = await UserModel.listAll();
    const label = (u) => {
      const name = [u.firstName, u.lastName].filter(Boolean).join(' ') || 'Без имени';
      const usernamePart = u.username ? ` (@${u.username})` : '';
      return `${name}${usernamePart} — ${u.telegramId}`;
    };

    const trusted = users.filter((u) => isAllowedTelegramId(u.telegramId));
    const approved = users.filter((u) => !isAllowedTelegramId(u.telegramId) && u.accessStatus === 'APPROVED');
    const pending = users.filter((u) => !isAllowedTelegramId(u.telegramId) && u.accessStatus === 'PENDING');
    const rejected = users.filter((u) => !isAllowedTelegramId(u.telegramId) && u.accessStatus === 'REJECTED');

    // Роль/видимость денег (ТЗ v2, §2.14) — только для тех, у кого уже есть
    // доступ к боту (approved + trusted).
    const members = await FamilyMemberModel.listAll();
    const memberByUserId = new Map(members.map((m) => [m.userId, m]));
    const labelWithRole = (u) => {
      const base = label(u);
      const member = memberByUserId.get(u.id);
      if (!member) return base;
      const roleLabel = member.role === 'OWNER' ? 'владелец' : 'участник';
      const moneyLabel = member.canSeeMoney ? 'видит деньги' : 'не видит деньги';
      return `${base} — ${roleLabel}, ${moneyLabel}`;
    };

    const sections = [];
    if (trusted.length) {
      sections.push(
        '🔒 Доверенный список (ALLOWED_TELEGRAM_IDS — отзывается только правкой этой переменной в Render, не кнопкой):\n' +
          trusted.map(labelWithRole).join('\n'),
      );
    }
    if (approved.length) {
      sections.push('✅ Одобрены через бота (можно отозвать кнопкой ниже):\n' + approved.map(labelWithRole).join('\n'));
    }
    if (pending.length) {
      sections.push('⏳ Ожидают решения:\n' + pending.map(label).join('\n'));
    }
    if (rejected.length) {
      sections.push('❌ Отклонены:\n' + rejected.map(label).join('\n'));
    }

    await ctx.reply(sections.length ? sections.join('\n\n') : 'Пользователей пока нет.');

    if (approved.length) {
      const keyboard = Markup.inlineKeyboard(
        approved.map((u) => [
          Markup.button.callback(
            `❌ Отозвать: ${u.firstName || u.telegramId}`,
            `access_revoke:${u.telegramId}`,
          ),
        ]),
      );
      await ctx.reply('Отозвать доступ:', keyboard);
    }

    // Переключатель «видит деньги» — для всех, у кого уже есть FamilyMember
    // и кто не владелец (у владельца деньги видны всегда).
    const toggleable = [...trusted, ...approved].filter((u) => memberByUserId.get(u.id)?.role !== 'OWNER');
    if (toggleable.length) {
      const keyboard = Markup.inlineKeyboard(
        toggleable.map((u) => {
          const member = memberByUserId.get(u.id);
          const label2 = member.canSeeMoney ? `🚫 Скрыть деньги: ${u.firstName}` : `💰 Показать деньги: ${u.firstName}`;
          return [Markup.button.callback(label2, `member_toggle_money:${member.id}`)];
        }),
      );
      await ctx.reply('Показывать деньги участнику:', keyboard);
    }

    if (pending.length) {
      // Reuses the same access_approve / access_reject handler as the
      // original request card — lets you resolve someone even if that
      // original message scrolled away or (for anyone reset to PENDING
      // manually) was never sent in the first place.
      const keyboard = Markup.inlineKeyboard(
        pending.map((u) => [
          Markup.button.callback(`✅ ${u.firstName || u.telegramId}`, `access_approve:${u.telegramId}`),
          Markup.button.callback(`❌ ${u.firstName || u.telegramId}`, `access_reject:${u.telegramId}`),
        ]),
      );
      await ctx.reply('Решить по ожидающим:', keyboard);
    }
  });

  // Кнопка «Отозвать доступ» из /users — тоже только для владельца. Ставит
  // REJECTED (это же снимает accessRequestNotifiedAt, см. setAccessStatus —
  // если человек когда-нибудь попросит доступ снова, уведомление придёт заново).
  bot.action(/^access_revoke:(\d+)$/, async (ctx) => {
    if (!isOwner(ctx.from.id)) {
      return ctx.answerCbQuery('Недостаточно прав', { show_alert: true });
    }

    const [, telegramIdStr] = ctx.match;

    if (isAllowedTelegramId(telegramIdStr)) {
      return ctx.answerCbQuery(
        'Этот ID в доверенном списке ALLOWED_TELEGRAM_IDS — уберите его оттуда в Render, кнопка тут бессильна.',
        { show_alert: true },
      );
    }

    try {
      await UserModel.setAccessStatus(telegramIdStr, 'REJECTED');
    } catch (err) {
      return ctx.answerCbQuery('Пользователь не найден', { show_alert: true });
    }

    await ctx.answerCbQuery('Доступ отозван');

    try {
      await ctx.telegram.sendMessage(Number(telegramIdStr), 'Ваш доступ к боту был отозван администратором.');
    } catch (err) {
      console.error('Не удалось уведомить пользователя об отзыве доступа:', err.message);
    }
  });

  // Переключатель «видит деньги» из /users (ТЗ v2, §2.14) — только владелец.
  bot.action(/^member_toggle_money:(\d+)$/, async (ctx) => {
    if (!isOwner(ctx.from.id)) {
      return ctx.answerCbQuery('Недостаточно прав', { show_alert: true });
    }

    const memberId = Number(ctx.match[1]);
    const members = await FamilyMemberModel.listAll();
    const member = members.find((m) => m.id === memberId);
    if (!member) return ctx.answerCbQuery('Участник не найден', { show_alert: true });

    const updated = await FamilyMemberModel.setCanSeeMoney(memberId, !member.canSeeMoney);
    await ctx.answerCbQuery(updated.canSeeMoney ? 'Деньги показаны' : 'Деньги скрыты');

    const originalText = ctx.callbackQuery.message?.text || '';
    try {
      await ctx.editMessageText(
        `${originalText}\n\n${member.user.firstName}: ${updated.canSeeMoney ? '💰 видит деньги' : '🚫 не видит деньги'}`,
      );
    } catch (err) {
      console.error('Не удалось обновить сообщение о переключении денег:', err.message);
    }
  });

  // Кнопки закрытия месяца при доплате (ТЗ v2, §2.9) — из итогового
  // сообщения последнего дня месяца. Доступны любому, кто прошёл
  // resolveAccess (полноценные права участников семьи — отдельная фаза).
  bot.action(/^settlement_paid:(\d+):(\d+):(\d+)$/, async (ctx) => {
    const { status, user } = await resolveAccess(ctx.from);
    if (status !== 'approved' || !(await isOwnerRole(user.id))) {
      return ctx.answerCbQuery('Это действие доступно только владельцу семьи', { show_alert: true });
    }

    const [, trainerIdStr, yearStr, monthStr] = ctx.match;
    const year = Number(yearStr);
    const month = Number(monthStr);
    const trainerId = Number(trainerIdStr);

    const report = await calculateMonthlyReconciliation(year, month);
    const row = report.rows.find((r) => r.trainerId === trainerId);
    const paidAmount = row ? Math.abs(row.balance) : 0;

    await markPaidSeparately(year, month, trainerId, paidAmount);
    await ctx.answerCbQuery('Отмечено: оплачено отдельно');

    const originalText = ctx.callbackQuery.message?.text || '';
    try {
      await ctx.editMessageText(
        `${originalText}\n\n✅ ${row ? row.trainerName : trainerId}: доплата ${formatMoney(paidAmount)} оплачена отдельно`,
      );
    } catch (err) {
      console.error('Не удалось обновить сообщение о закрытии месяца:', err.message);
    }
  });

  bot.action(/^settlement_carry:(\d+):(\d+):(\d+)$/, async (ctx) => {
    const { status, user } = await resolveAccess(ctx.from);
    if (status !== 'approved' || !(await isOwnerRole(user.id))) {
      return ctx.answerCbQuery('Это действие доступно только владельцу семьи', { show_alert: true });
    }

    const [, trainerIdStr, yearStr, monthStr] = ctx.match;
    const year = Number(yearStr);
    const month = Number(monthStr);
    const trainerId = Number(trainerIdStr);

    const updated = await markCarriedOver(year, month, trainerId);
    await ctx.answerCbQuery('Отмечено: добавлено к следующей оплате');

    const trainerName = updated.trainer?.name || trainerId;
    const originalText = ctx.callbackQuery.message?.text || '';
    try {
      await ctx.editMessageText(`${originalText}\n\n➡️ ${trainerName}: доплата добавлена к следующей оплате`);
    } catch (err) {
      console.error('Не удалось обновить сообщение о закрытии месяца:', err.message);
    }
  });

  // Сверка с цифрами центра (ТЗ v2, §2.12). Запускается кнопкой
  // «Внести цифры центра» из итогового сообщения месяца (добавляется
  // ниже, к decisionKeyboard в reminders.job.js). Бот по очереди спрашивает
  // число по каждому специалисту, затем показывает сравнение с кнопками
  // «Принять цифру центра» / «Оставить свою» там, где цифры разошлись.
  async function askCenterFigure(ctx, state) {
    const trainer = state.trainers[state.index];
    const guesses = [...new Set([trainer.completed - 2, trainer.completed - 1, trainer.completed, trainer.completed + 1, trainer.completed + 2])]
      .filter((v) => v >= 0);
    const keyboard = Markup.inlineKeyboard([
      guesses.map((v) => Markup.button.callback(String(v), `centerfig_guess:${v}`)),
      [Markup.button.callback('Другое', 'centerfig_other')],
      [Markup.button.callback('✖️ Отменить сверку с центром', 'centerfig_cancel')],
    ]);
    await ctx.reply(
      `Сколько занятий провёл(а) ${trainer.trainerName} по данным центра? (у нас отмечено: ${trainer.completed})`,
      keyboard,
    );
  }

  // Явная отмена многошагового диалога (аудит надёжности, фаза 6) — раньше
  // единственным способом выйти было проигнорировать все сообщения бота.
  bot.action('centerfig_cancel', async (ctx) => {
    const state = conversationState.get(ctx.from.id);
    if (!state || state.type !== 'center_figures') return ctx.answerCbQuery();

    conversationState.clear(ctx.from.id);
    await ctx.answerCbQuery('Сверка с центром отменена');
    await ctx.reply('Сверка с центром отменена — ничего не сохранено. Начать заново можно из итогового сообщения месяца.');
  });

  async function finishCenterFigures(ctx, state) {
    for (const [trainerId, centerConducted] of Object.entries(state.answers)) {
      await SettlementModel.update(state.year, state.month, Number(trainerId), { centerConducted });
    }
    conversationState.clear(ctx.from.id);

    const report = await calculateMonthlyReconciliation(state.year, state.month);
    const relevant = report.rows.filter((r) => state.answers[r.trainerId] !== undefined);

    const lines = relevant.map((r) =>
      r.mismatch ? `⚠️ ${r.trainerName}: у нас ${r.completed}, у центра ${r.centerConducted}` : `✅ ${r.trainerName}: ${r.completed} = ${r.centerConducted}`,
    );
    await ctx.reply(`📋 Сверка с центром · ${monthName(state.month)} ${state.year}\n\n${lines.join('\n')}`);

    for (const r of relevant.filter((r) => r.mismatch)) {
      const keyboard = Markup.inlineKeyboard([
        [Markup.button.callback('Показать мои даты', `centerfig_dates:${r.trainerId}:${state.year}:${state.month}`)],
        [
          Markup.button.callback('Принять цифру центра', `centerfig_accept:${r.trainerId}:${state.year}:${state.month}`),
          Markup.button.callback('Оставить свою', `centerfig_keep:${r.trainerId}:${state.year}:${state.month}`),
        ],
      ]);
      await ctx.reply(`${r.trainerName}: у нас ${r.completed}, у центра ${r.centerConducted}`, keyboard);
    }
  }

  bot.action(/^centerfigures_start:(\d+):(\d+)$/, async (ctx) => {
    const { status, user } = await resolveAccess(ctx.from);
    if (status !== 'approved' || !(await isOwnerRole(user.id))) {
      return ctx.answerCbQuery('Это действие доступно только владельцу семьи', { show_alert: true });
    }

    const [, yearStr, monthStr] = ctx.match;
    const year = Number(yearStr);
    const month = Number(monthStr);
    const report = await calculateMonthlyReconciliation(year, month);
    if (report.rows.length === 0) {
      return ctx.answerCbQuery('Нет данных за этот месяц', { show_alert: true });
    }

    await ctx.answerCbQuery();
    conversationState.set(ctx.from.id, {
      type: 'center_figures',
      year,
      month,
      trainers: report.rows.map((r) => ({ trainerId: r.trainerId, trainerName: r.trainerName, completed: r.completed })),
      index: 0,
      answers: {},
    });
    await askCenterFigure(ctx, conversationState.get(ctx.from.id));
  });

  bot.action(/^centerfig_guess:(-?\d+)$/, async (ctx) => {
    const state = conversationState.get(ctx.from.id);
    if (!state || state.type !== 'center_figures') return ctx.answerCbQuery();

    await ctx.answerCbQuery();
    const value = Number(ctx.match[1]);
    const trainer = state.trainers[state.index];
    state.answers[trainer.trainerId] = value;
    state.index++;

    if (state.index >= state.trainers.length) {
      await finishCenterFigures(ctx, state);
    } else {
      conversationState.set(ctx.from.id, state);
      await askCenterFigure(ctx, state);
    }
  });

  bot.action('centerfig_other', async (ctx) => {
    const state = conversationState.get(ctx.from.id);
    if (!state || state.type !== 'center_figures') return ctx.answerCbQuery();

    await ctx.answerCbQuery();
    state.awaitingText = true;
    conversationState.set(ctx.from.id, state);
    await ctx.reply('Введите число текстом.');
  });

  // Свободный текстовый ответ — только для «Другое» из сверки с центром.
  // Регистрируется после всех bot.command(...), поэтому обычные команды
  // сюда не попадают (Telegraf сам их перехватывает раньше).
  //
  // Подсказка вместо тишины (аудит надёжности, фаза 6): если диалог сверки
  // с центром активен, но сейчас ожидается нажатие кнопки (не «Другое»), а
  // пользователь всё равно написал текст — раньше сообщение просто молча
  // терялось (next() без ответа). Теперь подсказываем, что нажать.
  bot.on('text', async (ctx, next) => {
    const state = conversationState.get(ctx.from.id);
    if (!state || state.type !== 'center_figures') return next();
    if (!state.awaitingText) {
      return ctx.reply('Выберите число кнопкой выше (или «Другое», чтобы ввести своё) — или отмените сверку кнопкой «Отменить».');
    }

    const value = parseInt(ctx.message.text.trim(), 10);
    if (!Number.isInteger(value) || value < 0) {
      return ctx.reply('Нужно целое число ≥ 0. Попробуйте ещё раз.');
    }

    const trainer = state.trainers[state.index];
    state.answers[trainer.trainerId] = value;
    state.index++;
    state.awaitingText = false;

    if (state.index >= state.trainers.length) {
      await finishCenterFigures(ctx, state);
    } else {
      conversationState.set(ctx.from.id, state);
      await askCenterFigure(ctx, state);
    }
  });

  bot.action(/^centerfig_dates:(\d+):(\d+):(\d+)$/, async (ctx) => {
    const { status } = await resolveAccess(ctx.from);
    if (status !== 'approved') return ctx.answerCbQuery();
    await ctx.answerCbQuery();

    const [, trainerIdStr, yearStr, monthStr] = ctx.match;
    const trainerId = Number(trainerIdStr);
    const year = Number(yearStr);
    const month = Number(monthStr);

    const sessions = await SessionModel.listForMonth(year, month);
    const own = sessions.filter((s) => (s.actualTrainerId || s.plannedTrainerId) === trainerId);
    if (own.length === 0) return ctx.reply('Занятий не найдено.');

    const lines = own.map((s) => {
      const emoji = s.status === 'COMPLETED' || s.status === 'MAKEUP' ? '✅' : s.status === 'PLANNED' ? '⬜' : '❌';
      const dateLabel = formatDateRu(s.date);
      return `${emoji} ${dateLabel} · ${config.statusLabels[s.status]}`;
    });
    await ctx.reply(`Даты по специалисту:\n\n${lines.join('\n')}`);
  });

  bot.action(/^centerfig_(accept|keep):(\d+):(\d+):(\d+)$/, async (ctx) => {
    const { status, user } = await resolveAccess(ctx.from);
    if (status !== 'approved' || !(await isOwnerRole(user.id))) {
      return ctx.answerCbQuery('Это действие доступно только владельцу семьи', { show_alert: true });
    }

    const [, decision, trainerIdStr, yearStr, monthStr] = ctx.match;
    const trainerId = Number(trainerIdStr);
    const year = Number(yearStr);
    const month = Number(monthStr);

    const report = await calculateMonthlyReconciliation(year, month);
    const row = report.rows.find((r) => r.trainerId === trainerId);
    if (!row) return ctx.answerCbQuery('Специалист не найден', { show_alert: true });

    const agreedConducted = decision === 'accept' ? row.centerConducted : row.completed;
    await SettlementModel.update(year, month, trainerId, { agreedConducted });

    await ctx.answerCbQuery(decision === 'accept' ? 'Принята цифра центра' : 'Оставлена своя цифра');
    const originalText = ctx.callbackQuery.message?.text || '';
    try {
      await ctx.editMessageText(`${originalText}\n\n${decision === 'accept' ? '✅ принята цифра центра' : '✅ оставлена своя цифра'} (${agreedConducted})`);
    } catch (err) {
      console.error('Не удалось обновить сообщение сверки с центром:', err.message);
    }
  });

  // Ответ на вопрос «Центр работает?» про праздничный день (ТЗ v2, §2.13).
  bot.action(/^holiday_(open|closed|unknown):(\d+)$/, async (ctx) => {
    const { status } = await resolveAccess(ctx.from);
    if (status !== 'approved') return ctx.answerCbQuery();

    const [, decision, idStr] = ctx.match;
    const holiday = await HolidayModel.findById(idStr);
    if (!holiday) return ctx.answerCbQuery('Праздник не найден', { show_alert: true });

    if (decision === 'unknown') {
      await ctx.answerCbQuery('Спросим ещё раз позже');
      return;
    }

    if (decision === 'open') {
      await HolidayModel.setStatus(holiday.id, 'OPEN');
      await ctx.answerCbQuery('Отмечено: центр работает');
    } else {
      await HolidayModel.setStatus(holiday.id, 'CLOSED');
      await ClosedDayModel.createAndCancelSessions(holiday.date, holiday.title);
      await ctx.answerCbQuery('Отмечено: центр закрыт');
    }

    const originalText = ctx.callbackQuery.message?.text || '';
    const decisionLabel = decision === 'open' ? '✅ Центр работает' : '🚫 Центр закрыт';
    try {
      await ctx.editMessageText(`${originalText}\n\n${decisionLabel}`);
    } catch (err) {
      console.error('Не удалось обновить сообщение о праздничном дне:', err.message);
    }
  });

  // Чат-чекины после занятий (ТЗ v2, §7.1, §2.14). Сообщения рассылает
  // checkin.service.sendDueCheckins (см. reminders.job.js); эти обработчики
  // реагируют на нажатия и обновляют ВСЕ разосланные копии сразу — у
  // каждого получателя своя, а данные общие.
  //
  // Гонка состояний (аудит надёжности, фаза 1): если два участника семьи
  // отвечают на один и тот же чекин почти одновременно, второй ответ раньше
  // молча затирал первый. Каждая кнопка несёт токен ревизии — updatedAt
  // занятия на момент показа кнопок (checkin.rev). Если к моменту нажатия
  // occupation в БД уже другой updatedAt — значит, кто-то уже ответил
  // первым; вместо тихой перезаписи показываем, что уже отмечено, и
  // обновляем только копию нажавшего до актуального состояния.
  async function staleCheckinGuard(ctx, sessionId, current, revToken) {
    if (checkin.rev(current) === revToken) return false;
    const actor = current.markedByUserId ? await FamilyMemberModel.findByUserId(current.markedByUserId) : null;
    await ctx.answerCbQuery('Уже отмечено другим участником семьи', { show_alert: true });
    try {
      await ctx.editMessageText(checkin.resultText(current, actor?.displayName), checkin.changeKeyboard(sessionId));
    } catch (err) {
      console.error('Не удалось обновить устаревшую копию чекина:', err.message);
    }
    return true;
  }

  bot.action(/^checkin_done:(\d+):(\w+)$/, async (ctx) => {
    const { status, user } = await resolveAccess(ctx.from);
    if (status !== 'approved') return ctx.answerCbQuery();

    const sessionId = Number(ctx.match[1]);
    const existing = await SessionModel.findById(sessionId);
    if (!existing) return ctx.answerCbQuery('Занятие не найдено', { show_alert: true });
    if (await staleCheckinGuard(ctx, sessionId, existing, ctx.match[2])) return;

    const updated = await SessionModel.update(sessionId, {
      status: 'COMPLETED',
      markedByUserId: user.id,
      markedAt: new Date(),
    });
    await logAudit('Session', sessionId, 'update', existing, updated, user.id);
    await ctx.answerCbQuery('Отмечено: было');

    const member = await FamilyMemberModel.findByUserId(user.id);
    await checkin.updateAllCopies(
      bot,
      sessionId,
      checkin.resultText(updated, member?.displayName),
      checkin.changeKeyboard(sessionId),
    );
  });

  bot.action(/^checkin_notdone:(\d+):(\w+)$/, async (ctx) => {
    const { status, user } = await resolveAccess(ctx.from);
    if (status !== 'approved') return ctx.answerCbQuery();

    const sessionId = Number(ctx.match[1]);
    const existing = await SessionModel.findById(sessionId);
    if (!existing) return ctx.answerCbQuery('Занятие не найдено', { show_alert: true });
    if (await staleCheckinGuard(ctx, sessionId, existing, ctx.match[2])) return;

    // Пропуск отмечается сразу (деньги не зависят от причины) — причина
    // ниже только уточняет статус для отчёта, если её вообще укажут.
    const updated = await SessionModel.update(sessionId, {
      status: 'CHILD_ABSENT',
      markedByUserId: user.id,
      markedAt: new Date(),
    });
    await logAudit('Session', sessionId, 'update', existing, updated, user.id);
    await ctx.answerCbQuery('Отмечено: не было');

    const member = await FamilyMemberModel.findByUserId(user.id);
    await checkin.updateAllCopies(
      bot,
      sessionId,
      `${checkin.resultText(updated, member?.displayName)}\n\nУточнить причину? (необязательно)`,
      checkin.reasonKeyboard(sessionId, checkin.rev(updated)),
    );
  });

  bot.action(/^checkin_reason:(\d+):(\w+):(\w+)$/, async (ctx) => {
    const { status, user } = await resolveAccess(ctx.from);
    if (status !== 'approved') return ctx.answerCbQuery();

    const sessionId = Number(ctx.match[1]);
    const newStatus = checkin.REASON_STATUS[ctx.match[2]];
    if (!newStatus) return ctx.answerCbQuery();

    const existing = await SessionModel.findById(sessionId);
    if (!existing) return ctx.answerCbQuery('Занятие не найдено', { show_alert: true });
    if (await staleCheckinGuard(ctx, sessionId, existing, ctx.match[3])) return;

    const updated = await SessionModel.update(sessionId, {
      status: newStatus,
      markedByUserId: user.id,
      markedAt: new Date(),
    });
    await logAudit('Session', sessionId, 'update', existing, updated, user.id);
    await ctx.answerCbQuery('Причина сохранена');

    const member = await FamilyMemberModel.findByUserId(user.id);
    await checkin.updateAllCopies(
      bot,
      sessionId,
      checkin.resultText(updated, member?.displayName),
      checkin.changeKeyboard(sessionId),
    );
  });

  // Список специалистов для подмены показывается только в копии того, кто
  // нажал — промежуточное состояние; сама подмена ниже уже обновляет все копии.
  bot.action(/^checkin_other:(\d+):(\w+)$/, async (ctx) => {
    const { status } = await resolveAccess(ctx.from);
    if (status !== 'approved') return ctx.answerCbQuery();

    const sessionId = Number(ctx.match[1]);
    const existing = await SessionModel.findById(sessionId);
    if (!existing) return ctx.answerCbQuery('Занятие не найдено', { show_alert: true });
    if (await staleCheckinGuard(ctx, sessionId, existing, ctx.match[2])) return;
    await ctx.answerCbQuery();

    const keyboard = await checkin.otherTrainerKeyboard(sessionId, ctx.match[2]);
    try {
      await ctx.editMessageReplyMarkup(keyboard.reply_markup);
    } catch (err) {
      console.error('Не удалось показать список специалистов для подмены:', err.message);
    }
  });

  bot.action(/^checkin_trainer:(\d+):(\d+):(\w+)$/, async (ctx) => {
    const { status, user } = await resolveAccess(ctx.from);
    if (status !== 'approved') return ctx.answerCbQuery();

    const sessionId = Number(ctx.match[1]);
    const trainerId = Number(ctx.match[2]);
    const existing = await SessionModel.findById(sessionId);
    if (!existing) return ctx.answerCbQuery('Занятие не найдено', { show_alert: true });
    if (await staleCheckinGuard(ctx, sessionId, existing, ctx.match[3])) return;

    const updated = await SessionModel.update(sessionId, {
      status: 'COMPLETED',
      actualTrainerId: trainerId,
      markedByUserId: user.id,
      markedAt: new Date(),
    });
    await logAudit('Session', sessionId, 'update', existing, updated, user.id);
    await ctx.answerCbQuery('Отмечено: провёл другой специалист');

    const member = await FamilyMemberModel.findByUserId(user.id);
    await checkin.updateAllCopies(
      bot,
      sessionId,
      checkin.resultText(updated, member?.displayName),
      checkin.changeKeyboard(sessionId),
    );
  });

  // «Изменить» остаётся под сообщением до конца дня (ТЗ v2, §7.1) —
  // возвращает ВСЕ копии к исходному вопросу; текущая отметка не
  // сбрасывается сама по себе, пока не выбрали новый ответ. Не пишет в
  // Session, поэтому не нуждается в проверке ревизии — это не гонка, а
  // сознательное переоткрытие вопроса тем, кто его нажал.
  bot.action(/^checkin_change:(\d+)$/, async (ctx) => {
    const { status } = await resolveAccess(ctx.from);
    if (status !== 'approved') return ctx.answerCbQuery();
    await ctx.answerCbQuery();

    const sessionId = Number(ctx.match[1]);
    const session = await SessionModel.findById(sessionId);
    if (!session) return;

    await checkin.updateAllCopies(
      bot,
      sessionId,
      checkin.questionText(session),
      checkin.questionKeyboard(sessionId, false, checkin.rev(session)),
    );
  });

  // Занятия сегодня, которые «Сегодня не идём» вправе трогать — только ещё
  // НЕ НАЧАВШИЕСЯ (startTime строго позже текущего времени) и всё ещё
  // PLANNED. Баг, найденный 30.09.2026: кнопку нажали в 16:56, пока одно
  // занятие уже шло (16:40–17:20), а следующее ещё не началось (17:20–18:00)
  // — оба молча стали «ребёнок отсутствовал» одним нажатием, включая уже
  // идущее занятие, у которого даже чекин ещё не должен был прийти. Теперь
  // такие занятия (начавшиеся, но не отмеченные) кнопка не трогает вообще —
  // ими управляют индивидуально, обычным чекином/календарём.
  function stillUpcoming(sessions) {
    const hm = currentHM();
    return sessions.filter((s) => s.status === 'PLANNED' && s.startTime > hm);
  }

  // Вопрос-подтверждение «Сегодня не идём» отдельным сообщением — общий для
  // кнопки текстового чекина и для чекина-виджета. Возвращает число
  // затронутых занятий (0 — ничего не отправлено, отмечать нечего).
  async function sendBulkAbsentPrompt(chatId) {
    const sessions = await SessionModel.listForDate(todayDateOnly());
    const upcoming = stillUpcoming(sessions);
    if (upcoming.length === 0) return 0;

    const list = upcoming.map((s) => `${s.startTime} — ${s.plannedTrainer.name}`).join(', ');
    await bot.telegram.sendMessage(
      chatId,
      `Отметить «ребёнок отсутствовал» на ${upcoming.length} занятий, которые ещё не начались: ${list}?`,
      Markup.inlineKeyboard([
        [Markup.button.callback('Да, все не идём', 'checkin_bulk_absent_confirm')],
        [Markup.button.callback('Отмена', 'checkin_bulk_absent_cancel')],
      ]),
    );
    return upcoming.length;
  }

  // «Сегодня не идём» — из первого сообщения дня. Раньше отмечало одним
  // нажатием сразу все ещё не отмеченные занятия дня без подтверждения —
  // теперь сначала показывает, сколько занятий и какие именно затронет, и
  // ждёт явного подтверждения (ТЗ v2, §7.1).
  bot.action('checkin_bulk_absent', async (ctx) => {
    const { status } = await resolveAccess(ctx.from);
    if (status !== 'approved') return ctx.answerCbQuery();

    if ((await sendBulkAbsentPrompt(ctx.chat.id)) === 0) {
      return ctx.answerCbQuery('Незапланированных ещё занятий сегодня не осталось', { show_alert: true });
    }
    await ctx.answerCbQuery();
  });

  // ---------- Чекин-виджет (Bot API 10.4), см. checkin.service.js ----------
  //
  // Нажатие внутри карточки приходит как update.widget_query с данными
  // вида «d:<id>:<rev>» (было), «n:<id>:<причина>:<rev>» (не было),
  // «o:<id>:<специалист>:<rev>» (провёл другой), «b:<id>» (сегодня не
  // идём). Логика та же, что у кнопок текстового чекина выше, включая
  // токен ревизии против гонки двух отвечающих. Ответить на запрос нужно
  // в течение 15 секунд, поэтому answerWidgetQuery — сразу после записи в
  // базу, а обновление копий у остальных членов семьи — уже после.
  // Занятие с id 0 — демо-карточка из /widgetdemo: в базу ничего не пишется.

  function demoSession(status = 'PLANNED', actualTrainer = null) {
    return {
      id: 0,
      updatedAt: new Date(0),
      startTime: '16:40',
      endTime: '17:20',
      date: todayDateOnly(),
      status,
      plannedTrainer: { id: -1, name: 'Усмон (демо)' },
      actualTrainer,
    };
  }

  async function handleDemoWidgetQuery(q, parts, chatId, member) {
    const answer = (payload) => checkin.answerWidgetQuery(bot, q.id, payload);
    const [kind] = parts;
    if (kind === 'b') {
      await answer({});
      await bot.telegram.sendMessage(chatId, 'Это демо — «Сегодня не идём» здесь ничего не отмечает.');
      return;
    }
    const trainers = await TrainerModel.listAll({ onlyActive: true });
    let session;
    if (kind === 'd') session = demoSession('COMPLETED');
    else if (kind === 'n') session = demoSession(checkin.REASON_STATUS[checkin.WIDGET_REASON_KEYS[parts[2]]] || 'CHILD_ABSENT');
    else if (kind === 'o') session = demoSession('COMPLETED', trainers.find((t) => t.id === Number(parts[2])) || null);
    else return answer({ e: 'bad' });
    await answer({ ok: 1 });
    if (q.message_id) {
      const chatData = await checkin.widgetState(session, { actorName: member?.displayName, trainers });
      await checkin.editWidgetData(bot, chatId, q.message_id, chatData);
    }
  }

  async function handleWidgetQuery(q) {
    const answer = (payload) => checkin.answerWidgetQuery(bot, q.id, payload);
    const { status, user } = await resolveAccess(q.from);
    if (status !== 'approved') return answer({ e: 'access' });

    const parts = String(q.data || '').split(':');
    const [kind, rawId] = parts;
    const sessionId = Number(rawId);
    const chatId = q.chat?.id ?? q.from.id;
    const member = await FamilyMemberModel.findByUserId(user.id);

    if (sessionId === 0) return handleDemoWidgetQuery(q, parts, chatId, member);

    if (kind === 'b') {
      const count = await sendBulkAbsentPrompt(chatId);
      return answer(count === 0 ? { e: 'none' } : {});
    }

    const existing = await SessionModel.findById(sessionId);
    if (!existing) return answer({ e: 'gone' });

    // Кто-то из семьи уже ответил — не перезаписываем, а показываем
    // нажавшему актуальную отметку.
    if (checkin.rev(existing) !== parts[parts.length - 1]) {
      await answer({ e: 'stale' });
      if (q.message_id) {
        const actor = existing.markedByUserId ? await FamilyMemberModel.findByUserId(existing.markedByUserId) : null;
        const chatData = await checkin.widgetState(existing, { actorName: actor?.displayName });
        await checkin.editWidgetData(bot, chatId, q.message_id, chatData);
      }
      return;
    }

    let data;
    if (kind === 'd') {
      data = { status: 'COMPLETED', actualTrainerId: null };
    } else if (kind === 'n') {
      const newStatus = checkin.REASON_STATUS[checkin.WIDGET_REASON_KEYS[parts[2]]];
      if (!newStatus) return answer({ e: 'bad' });
      data = { status: newStatus, actualTrainerId: null };
    } else if (kind === 'o') {
      const trainer = await TrainerModel.findById(Number(parts[2]));
      if (!trainer) return answer({ e: 'bad' });
      data = { status: 'COMPLETED', actualTrainerId: trainer.id };
    } else {
      return answer({ e: 'bad' });
    }

    const updated = await SessionModel.update(sessionId, { ...data, markedByUserId: user.id, markedAt: new Date() });
    await logAudit('Session', sessionId, 'update', existing, updated, user.id);
    await answer({ ok: 1 });
    await checkin.updateAllCopies(
      bot,
      sessionId,
      checkin.resultText(updated, member?.displayName),
      checkin.changeKeyboard(sessionId),
    );
  }

  bot.use(async (ctx, next) => {
    const q = ctx.update.widget_query;
    if (!q) return next();
    try {
      await handleWidgetQuery(q);
    } catch (err) {
      console.error('Ошибка обработки нажатия в чекин-виджете:', err.message);
      await checkin.answerWidgetQuery(bot, q.id, { e: 'fail' }).catch(() => {});
    }
  });

  // Демо-карточка нового чекина — посмотреть и понажать на телефоне, ничего
  // не меняя в журнале. Работает независимо от CHECKIN_WIDGETS.
  bot.command('widgetdemo', async (ctx) => {
    const { status } = await resolveAccess(ctx.from);
    if (status !== 'approved') return;
    try {
      const chatData = await checkin.widgetState(demoSession(), { bulk: true });
      await bot.telegram.callApi('sendWidget', {
        chat_id: ctx.chat.id,
        html: checkin.WIDGET_HTML,
        chat_data: chatData,
        allow_queries: true,
        caption: 'Демо новой карточки чекина — нажатия ничего не меняют в журнале.',
      });
    } catch (err) {
      await ctx.reply(`Не удалось отправить карточку: ${err.message}`);
    }
  });

  // ---------- Демо «карточки дня» (/checkindemo) ----------
  //
  // Все занятия дня в одном сообщении вместо отдельного на каждое
  // (12.12.2026). Состояние демо — только в памяти процесса, в базу ничего
  // не пишется; после перезапуска сервера старая демо-карточка просит
  // прислать /checkindemo заново. Кнопка «⏭ Демо: …закончилось» показывает,
  // как карточка будет «переезжать» вниз чата с уведомлением, когда
  // заканчивается следующее занятие.
  const dayDemos = new Map();

  function newDemoDay() {
    return {
      dateLabel: `Демо · ${dayCard.dayLabel(todayDateOnly())}`,
      note: 'Это демо — нажатия ничего не меняют в журнале.',
      mode: 'main',
      items: [
        { time: '15:15', name: 'Ван', status: 'done', by: 'Shahnoza' },
        { time: '16:40', name: 'Усмон', status: 'wait' },
        { time: '17:20', name: 'Ли', status: 'future' },
      ],
    };
  }

  async function demoDayMarkup(day) {
    const trainers = (await TrainerModel.listAll({ onlyActive: true })).map((t) => ({ id: t.id, name: t.name }));
    const extraRows = [];
    const next = day.items.find((i) => i.status === 'future');
    if (next && !dayCard.currentItem(day)) {
      extraRows.push([{ text: `⏭ Демо: занятие ${next.name} закончилось`, callback_data: 'cday:next' }]);
    }
    return { parse_mode: 'HTML', reply_markup: dayCard.dayCardKeyboard(day, 'cday', { trainers, extraRows }) };
  }

  function rememberDemo(chatId, messageId, day) {
    // Где карточка сейчас — нужно, чтобы дописать в неё заметку, даже если
    // пока писали текст, она уже «переехала» вниз чата.
    day.chatId = chatId;
    day.messageId = messageId;
    dayDemos.set(`${chatId}:${messageId}`, day);
    if (dayDemos.size > 50) dayDemos.delete(dayDemos.keys().next().value);
  }

  // «📝 Заметка»: бот просит текст ответным сообщением (force_reply сразу
  // открывает клавиатуру), следующий текст пользователя сохраняется как
  // заметка к выбранному занятию. Ожидание — в conversationState (15 минут).
  async function askDemoNote(ctx, day, idx) {
    const item = day.items[idx];
    conversationState.set(ctx.from.id, { type: 'day_note', day, idx });
    await ctx.reply(
      `📝 Заметка к занятию ${item.time} ${item.name} — напишите её ответным сообщением.\nЧтобы отменить, отправьте /cancel`,
      { reply_markup: { force_reply: true, input_field_placeholder: 'Написать заметку…' } },
    );
  }

  bot.command('checkindemo', async (ctx) => {
    const { status } = await resolveAccess(ctx.from);
    if (status !== 'approved') return;
    const day = newDemoDay();
    const msg = await ctx.reply(dayCard.dayCardText(day), await demoDayMarkup(day));
    rememberDemo(ctx.chat.id, msg.message_id, day);
  });

  // Демо: ссылка на занятие в кнопках — порядковый номер; отметки пишутся
  // только в состояние в памяти, поэтому ссылку и токен ревизии из кнопок
  // «Было»/«Не было» демо не использует — действует на текущее занятие.
  bot.action(/^cday:(\w+)(?::(\w+))?(?::\w+)*$/, async (ctx) => {
    const { status, user } = await resolveAccess(ctx.from);
    if (status !== 'approved') return ctx.answerCbQuery();
    const chatId = ctx.chat.id;
    const messageId = ctx.callbackQuery.message.message_id;
    const day = dayDemos.get(`${chatId}:${messageId}`);
    if (!day) {
      await ctx.answerCbQuery('Демо устарело — отправьте /checkindemo заново.', { show_alert: true });
      return clearInlineButtons(ctx);
    }
    const [, action, arg] = ctx.match;
    const member = await FamilyMemberModel.findByUserId(user.id);
    const by = member?.displayName || 'вы';
    const cur = dayCard.currentItem(day);
    const mark = (fields) => {
      Object.assign(cur, fields, { by });
      day.mode = 'main';
    };

    if (action === 'next') {
      const next = day.items.find((i) => i.status === 'future');
      if (next && !cur) next.status = 'wait';
      day.mode = 'main';
      await ctx.answerCbQuery();
      // Как будет в настоящем чекине: старая карточка удаляется, новая
      // приходит внизу чата — с уведомлением (правка сообщения его не даёт).
      await ctx.deleteMessage().catch(() => clearInlineButtons(ctx));
      dayDemos.delete(`${chatId}:${messageId}`);
      const msg = await ctx.reply(dayCard.dayCardText(day), await demoDayMarkup(day));
      rememberDemo(chatId, msg.message_id, day);
      return;
    }

    if (['y', 'n', 'oth', 'r', 'o'].includes(action) && !cur) {
      return ctx.answerCbQuery('Сейчас нечего отмечать.');
    }
    if (action === 'y') mark({ status: 'done' });
    else if (action === 'n') day.mode = 'reason';
    else if (action === 'oth') day.mode = 'other';
    else if (action === 'back') day.mode = 'main';
    else if (action === 'edit') day.mode = 'pick';
    else if (action === 'note' || action === 'np') {
      const candidates = dayCard.noteCandidates(day);
      let idx = action === 'np' ? Number(arg) : null;
      if (idx === null && candidates.length === 1) idx = candidates[0].idx;
      if (idx === null) {
        day.mode = 'notepick';
      } else {
        if (!candidates.some((c) => c.idx === idx)) return ctx.answerCbQuery();
        day.mode = 'main';
        await ctx.answerCbQuery();
        if (action === 'np') {
          await ctx.editMessageText(dayCard.dayCardText(day), await demoDayMarkup(day)).catch(() => {});
        }
        return askDemoNote(ctx, day, idx);
      }
    }
    else if (action === 'r') {
      const reason = dayCard.DAY_REASONS.find(([key]) => key === arg);
      if (!reason) return ctx.answerCbQuery();
      mark({ status: 'no', reason: reason[1].toLowerCase() });
    } else if (action === 'o') {
      const trainer = await TrainerModel.findById(Number(arg));
      if (!trainer) return ctx.answerCbQuery('Специалист не найден');
      mark({ status: 'other', other: trainer.name });
    } else if (action === 'p') {
      const item = day.items[Number(arg)];
      if (!item || cur) return ctx.answerCbQuery();
      Object.assign(item, { status: 'wait', by: null, reason: null, other: null });
      day.mode = 'main';
    } else {
      return ctx.answerCbQuery();
    }

    await ctx.answerCbQuery();
    try {
      await ctx.editMessageText(dayCard.dayCardText(day), await demoDayMarkup(day));
    } catch (err) {
      if (!/message is not modified/i.test(err.message)) throw err;
    }
  });

  // ---------- Карточка дня — настоящие чекины (checkin.service.js) ----------
  //
  // Кнопки: dc:y:<id>:<rev> было, dc:n:<id> открыть причины,
  // dc:r:<причина>:<id>:<rev> не было, dc:oth:<id> открыть специалистов,
  // dc:o:<специалист>:<id>:<rev> провёл другой, dc:edit / dc:p:<id> изменить
  // отметку, dc:note / dc:np:<id> заметка, dc:back, dc:bulk «Сегодня не идём».
  // Копия карточки находится по чату и номеру сообщения; если её уже
  // переотправили ниже, старая отвечает, что устарела.

  async function renderOwnDayCopy(ctx, copy) {
    const dayCtx = await checkin.loadDayContext(copy.date);
    const { text, extra } = checkin.renderDayCopy(dayCtx, copy);
    try {
      await ctx.editMessageText(text, extra);
    } catch (err) {
      if (!/message is not modified/i.test(err.message)) console.error('Не удалось обновить карточку дня:', err.message);
    }
  }

  async function askDayNote(ctx, session) {
    conversationState.set(ctx.from.id, { type: 'day_note', sessionId: session.id });
    await ctx.reply(
      `📝 Заметка к занятию ${session.startTime} ${session.plannedTrainer.name} — напишите её ответным сообщением.\nЧтобы отменить, отправьте /cancel`,
      { reply_markup: { force_reply: true, input_field_placeholder: 'Написать заметку…' } },
    );
  }

  bot.action(new RegExp(`^${checkin.DAY_PREFIX}:(\\w+)(?::(\\w+))?(?::(\\w+))?(?::(\\w+))?$`), async (ctx) => {
    const { status, user } = await resolveAccess(ctx.from);
    if (status !== 'approved') return ctx.answerCbQuery();

    const copy = await DayCheckinModel.findByMessage(ctx.chat.id, ctx.callbackQuery.message.message_id);
    if (!copy) {
      await ctx.answerCbQuery('Эта карточка устарела — актуальная ниже в чате.', { show_alert: true });
      return clearInlineButtons(ctx);
    }
    const [, action, a1, a2, a3] = ctx.match;
    const dayKey = copy.date.getTime();
    const sessionOfDay = async (id) => {
      const s = await SessionModel.findById(Number(id));
      return s && new Date(s.date).getTime() === dayKey ? s : null;
    };

    // Отметка занятия: y — было, r — не было с причиной, o — провёл другой.
    if (action === 'y' || action === 'r' || action === 'o') {
      const [sessionRef, revToken] = action === 'y' ? [a1, a2] : [a2, a3];
      const existing = await sessionOfDay(sessionRef);
      if (!existing) {
        await ctx.answerCbQuery('Занятие не найдено', { show_alert: true });
        return renderOwnDayCopy(ctx, { ...copy, mode: 'main', targetSessionId: null });
      }
      if (checkin.rev(existing) !== revToken) {
        await ctx.answerCbQuery('Уже отмечено другим участником семьи', { show_alert: true });
        await DayCheckinModel.update(copy.id, { mode: 'main', targetSessionId: null });
        return renderOwnDayCopy(ctx, { ...copy, mode: 'main', targetSessionId: null });
      }
      let data;
      let label;
      if (action === 'y') {
        data = { status: 'COMPLETED', actualTrainerId: null };
        label = 'Отмечено: было';
      } else if (action === 'r') {
        const newStatus = checkin.REASON_STATUS[a1];
        if (!newStatus) return ctx.answerCbQuery();
        data = { status: newStatus, actualTrainerId: null };
        label = 'Отмечено: не было';
      } else {
        const trainer = await TrainerModel.findById(Number(a1));
        if (!trainer) return ctx.answerCbQuery('Специалист не найден', { show_alert: true });
        data = { status: 'COMPLETED', actualTrainerId: trainer.id };
        label = `Отмечено: провёл(а) ${trainer.name}`;
      }
      const updated = await SessionModel.update(existing.id, { ...data, markedByUserId: user.id, markedAt: new Date() });
      await logAudit('Session', existing.id, 'update', existing, updated, user.id);
      await ctx.answerCbQuery(label);
      // Все копии карточки дня у семьи и, если остались, отдельные чекины
      // старого вида по этому занятию.
      return checkin.syncCheckinMessages(bot, existing.id, { resetDayModes: true });
    }

    if (action === 'bulk') {
      if ((await sendBulkAbsentPrompt(ctx.chat.id)) === 0) {
        return ctx.answerCbQuery('Не начавшихся занятий сегодня уже не осталось', { show_alert: true });
      }
      return ctx.answerCbQuery();
    }

    if (action === 'note' || action === 'np') {
      const dayCtx = await checkin.loadDayContext(copy.date);
      const ended = dayCtx.sessions.filter((s) => s.status !== 'PLANNED' || !endsAfter(s, dayCtx.cutoff));
      let target = null;
      if (action === 'np') target = ended.find((s) => s.id === Number(a1)) || null;
      else if (ended.length === 1) target = ended[0];
      if (!target) {
        if (action === 'np') return ctx.answerCbQuery('Занятие не найдено', { show_alert: true });
        await ctx.answerCbQuery();
        await DayCheckinModel.update(copy.id, { mode: 'notepick' });
        return renderOwnDayCopy(ctx, { ...copy, mode: 'notepick' });
      }
      await ctx.answerCbQuery();
      if (copy.mode !== 'main') {
        await DayCheckinModel.update(copy.id, { mode: 'main' });
        await renderOwnDayCopy(ctx, { ...copy, mode: 'main' });
      }
      return askDayNote(ctx, target);
    }

    // Остальное меняет только вид этой копии.
    let patch;
    if (action === 'n') patch = { mode: 'reason' };
    else if (action === 'oth') patch = { mode: 'other' };
    else if (action === 'edit') patch = { mode: 'pick', targetSessionId: null };
    else if (action === 'back') patch = { mode: 'main', targetSessionId: null };
    else if (action === 'p') {
      const target = await sessionOfDay(a1);
      if (!target || target.status === 'PLANNED') return ctx.answerCbQuery('Занятие не найдено', { show_alert: true });
      patch = { mode: 'main', targetSessionId: target.id };
    } else {
      return ctx.answerCbQuery();
    }
    await ctx.answerCbQuery();
    await DayCheckinModel.update(copy.id, patch);
    return renderOwnDayCopy(ctx, { ...copy, ...patch });
  });

  // Ещё не закончилось (с тем же 5-минутным порогом, что у рассылки) —
  // заметку можно написать только к закончившемуся или отмеченному.
  function endsAfter(session, cutoff) {
    return combineDateAndTime(session.date, session.endTime).isAfter(cutoff);
  }

  // Текст заметки из карточки дня (настоящей — sessionId, или демо — day).
  // Команды (кроме /cancel) пропускаем дальше — они не заметка.
  bot.on('text', async (ctx, next) => {
    const state = conversationState.get(ctx.from.id);
    if (!state || state.type !== 'day_note') return next();
    const text = ctx.message.text.trim();
    if (text === '/cancel') {
      conversationState.clear(ctx.from.id);
      return ctx.reply('Заметка отменена.');
    }
    if (text.startsWith('/')) return next();
    if (text.length > 1000) return ctx.reply('Слишком длинная заметка — до 1000 символов. Сократите и пришлите ещё раз.');

    conversationState.clear(ctx.from.id);

    if (state.sessionId) {
      const { status, user } = await resolveAccess(ctx.from);
      if (status !== 'approved') return;
      const session = await SessionModel.findById(state.sessionId);
      if (!session) return ctx.reply('Занятие уже удалено — заметка не сохранена.');
      const created = await SessionNoteModel.create(session.id, user.id, text);
      await logAudit('SessionNote', created.id, 'create', null, created, user.id);
      await ctx.reply(`📝 Заметка к занятию ${session.startTime} ${session.plannedTrainer.name} сохранена — она есть и в «Дневнике».`);
      return checkin.syncCheckinMessages(bot, session.id);
    }

    const { day, idx } = state;
    const item = day.items[idx];
    item.notes = [...(item.notes || []), text];
    try {
      await bot.telegram.editMessageText(day.chatId, day.messageId, undefined, dayCard.dayCardText(day), await demoDayMarkup(day));
    } catch (err) {
      if (!/message is not modified/i.test(err.message)) console.error('Не удалось обновить демо-карточку:', err.message);
    }
    await ctx.reply(`📝 Заметка к занятию ${item.time} ${item.name} сохранена (демо — в дневник не попадает).`);
  });

  bot.action('checkin_bulk_absent_cancel', async (ctx) => {
    await ctx.editMessageText('Отменено — статусы занятий не менялись.');
    await ctx.answerCbQuery();
  });

  bot.action('checkin_bulk_absent_confirm', async (ctx) => {
    const { status, user } = await resolveAccess(ctx.from);
    if (status !== 'approved') return ctx.answerCbQuery();

    // Пересчитываем заново на момент подтверждения (не то, что было при
    // первом нажатии) — время могло пройти, и какое-то занятие уже могло
    // начаться или быть отмечено иначе за это время.
    const today = todayDateOnly();
    const sessions = await SessionModel.listForDate(today);
    const upcoming = stillUpcoming(sessions);
    const member = await FamilyMemberModel.findByUserId(user.id);

    for (const s of upcoming) {
      const updated = await SessionModel.update(s.id, {
        status: 'CHILD_ABSENT',
        markedByUserId: user.id,
        markedAt: new Date(),
      });
      await logAudit('Session', s.id, 'update', s, updated, user.id);
      await checkin.updateAllCopies(
        bot,
        s.id,
        checkin.resultText(updated, member?.displayName),
        checkin.changeKeyboard(s.id),
      );
    }

    await ctx.editMessageText(`Отмечено: сегодня не идём (${upcoming.length})`);
    await ctx.answerCbQuery();
    await checkin.refreshDayCards(bot, today, { resetModes: true });
  });

  bot.help((ctx) => {
    const commands =
      '/start — открыть журнал занятий\n' +
      '/today — занятия на сегодня\n' +
      '/balance — баланс по специалистам за текущий месяц\n' +
      '/report — PDF-отчёт за месяц (русский/узбекский)\n' +
      '/diary — дневник занятий за месяц в PDF\n' +
      '/stats — статистика за последние 3 месяца\n' +
      '/myid — узнать свой Telegram ID\n' +
      (isOwner(ctx.from.id) ? '/users — список пользователей и отзыв доступа\n' : '') +
      (isOwner(ctx.from.id) ? '/invite — пригласить члена семьи\n' : '') +
      '/help — эта справка';
    return ctx.reply(`Доступные команды:\n\n${commands}`);
  });
}

module.exports = { setupBot, webAppKeyboard };
