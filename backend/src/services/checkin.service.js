const fs = require('fs');
const path = require('path');
const { Markup } = require('telegraf');
const config = require('../config/default');
const SessionModel = require('../models/Session');
const SessionCheckinModel = require('../models/SessionCheckin');
const FamilyMemberModel = require('../models/FamilyMember');
const TrainerModel = require('../models/Trainer');
const { nowTz, dateOnly, combineDateAndTime, toDateOnly, todayDateOnly, formatDateShort } = require('../utils/date');

// «Без причины» и другие быстрые причины из кнопок чат-чекина (ТЗ v2,
// §7.1) — упрощённый набор по сравнению с полным списком статусов в
// Admin Panel/Mini App, ровно как описано в ТЗ.
const REASON_STATUS = {
  trainer_absent: 'TRAINER_ABSENT',
  sick: 'CHILD_SICK_NO_CERT',
  holiday: 'CLOSED_DAY',
  reschedule: 'RESCHEDULED',
  none: 'CHILD_ABSENT',
};

// Токен ревизии — Session.updatedAt на момент показа кнопок, зашитый в
// callback_data. Если к моменту нажатия он не совпадает с текущим
// updatedAt в БД — значит, кто-то из семьи уже ответил раньше (гонка
// между несколькими копиями сообщения), и нажатие нужно не применять
// молча, а показать, что уже отмечено (см. staleGuard в botController.js).
function rev(session) {
  return session.updatedAt.getTime().toString(36);
}

// Если занятие запоздало (не за сегодня — например, расписание применили
// задним числом и чекин по уже прошедшему дню долетел с опозданием, см.
// случай 21.10.2026), дата явно указывается в самом вопросе — без этого
// получатель не может понять, о каком дне идёт речь, когда чекин приходит
// не сразу после занятия.
function questionText(session) {
  const trainer = session.plannedTrainer;
  const isBackdated = toDateOnly(session.date).getTime() !== todayDateOnly().getTime();
  const dateNote = isBackdated ? ` (за ${formatDateShort(session.date)})` : '';
  return `🕓 ${session.startTime}–${session.endTime} · ${trainer.name}${dateNote}\nЗанятие состоялось?`;
}

function questionKeyboard(sessionId, includeBulkButton, revToken) {
  const rows = [
    [Markup.button.callback('✅ Было', `checkin_done:${sessionId}:${revToken}`)],
    [Markup.button.callback('❌ Не было', `checkin_notdone:${sessionId}:${revToken}`)],
    [Markup.button.callback('🔄 Провёл другой специалист', `checkin_other:${sessionId}:${revToken}`)],
  ];
  if (includeBulkButton) {
    rows.push([Markup.button.callback('🏠 Сегодня не идём', 'checkin_bulk_absent')]);
  }
  return Markup.inlineKeyboard(rows);
}

const REASON_LABELS = {
  TRAINER_ABSENT: 'специалист отсутствовал',
  CHILD_SICK_NO_CERT: 'болезнь',
  CHILD_SICK_CERT: 'болезнь',
  CLOSED_DAY: 'праздник',
  RESCHEDULED: 'перенос',
  CHILD_ABSENT: 'без причины',
};

function resultText(session, actorName) {
  const trainer = session.actualTrainer || session.plannedTrainer;
  const who = actorName ? ` · отметил(а) ${actorName}` : '';
  if (session.status === 'COMPLETED' || session.status === 'MAKEUP') {
    return `✅ ${trainer.name}, ${session.startTime} — было${who}`;
  }
  const reason = REASON_LABELS[session.status];
  const reasonPart = reason ? ` (${reason})` : '';
  return `❌ ${trainer.name}, ${session.startTime} — не было${reasonPart}${who}`;
}

function changeKeyboard(sessionId) {
  return Markup.inlineKeyboard([[Markup.button.callback('Изменить', `checkin_change:${sessionId}`)]]);
}

function reasonKeyboard(sessionId, revToken) {
  return Markup.inlineKeyboard([
    [Markup.button.callback('Специалист отсутствовал', `checkin_reason:${sessionId}:trainer_absent:${revToken}`)],
    [Markup.button.callback('Болезнь', `checkin_reason:${sessionId}:sick:${revToken}`)],
    [Markup.button.callback('Праздник', `checkin_reason:${sessionId}:holiday:${revToken}`)],
    [Markup.button.callback('Перенос', `checkin_reason:${sessionId}:reschedule:${revToken}`)],
    [Markup.button.callback('Без причины', `checkin_reason:${sessionId}:none:${revToken}`)],
  ]);
}

async function otherTrainerKeyboard(sessionId, revToken) {
  const trainers = await TrainerModel.listAll({ onlyActive: true });
  return Markup.inlineKeyboard(
    trainers.map((t) => [Markup.button.callback(t.name, `checkin_trainer:${sessionId}:${t.id}:${revToken}`)]),
  );
}

// ---------- Чекин-виджет (Bot API 10.4, HTML-виджеты в сообщениях) ----------
//
// Вместо текста с inline-кнопками — интерактивная карточка прямо в
// сообщении (15.11.2026, по просьбе пользователя). HTML один на все чекины
// (src/widgets/checkin.html), конкретное занятие и его отметка — в
// chat_data (JSON до 1024 байт). Нажатие в виджете приходит боту как
// widget_query (обработчик — botController.js), бот меняет Session и
// обновляет chat_data во ВСЕХ копиях через editMessageWidgetData — виджет
// перерисовывается сам по событию chatDataChanged. Telegraf 4.16 о
// виджетах не знает, поэтому методы вызываются через telegram.callApi.
// Пока CHECKIN_WIDGETS не включён, автоматические чекины уходят по-старому
// текстом; /widgetdemo показывает демо-карточку без изменений в базе.
const WIDGET_HTML = fs.readFileSync(path.join(__dirname, '../widgets/checkin.html'), 'utf8');

// Короткие ключи причин в запросах виджета (данные запроса — до 64 байт).
const WIDGET_REASON_KEYS = { sk: 'sick', ta: 'trainer_absent', hl: 'holiday', rs: 'reschedule', no: 'none' };

function widgetStatusCode(status) {
  if (status === 'PLANNED') return 'P';
  return status === 'COMPLETED' || status === 'MAKEUP' ? 'D' : 'N';
}

async function widgetState(session, { actorName = null, bulk = false, trainers = null } = {}) {
  const isBackdated = toDateOnly(session.date).getTime() !== todayDateOnly().getTime();
  const others = trainers || (await TrainerModel.listAll({ onlyActive: true }));
  const actual = session.actualTrainer && session.actualTrainer.id !== session.plannedTrainer.id ? session.actualTrainer : null;
  return JSON.stringify({
    s: session.id,
    r: rev(session),
    h: `${session.startTime}–${session.endTime}`,
    n: session.plannedTrainer.name,
    d: isBackdated ? formatDateShort(session.date) : '',
    st: widgetStatusCode(session.status),
    rs: REASON_LABELS[session.status] || '',
    an: actual ? actual.name : '',
    a: session.status === 'PLANNED' ? '' : actorName || '',
    // «Провёл другой специалист» — без того, кого ждали по расписанию.
    o: others.filter((t) => t.id !== session.plannedTrainer.id).map((t) => [t.id, t.name]),
    b: bulk ? 1 : 0,
  });
}

async function sendCheckinWidget(bot, chatId, session, chatData) {
  return bot.telegram.callApi('sendWidget', {
    chat_id: chatId,
    html: WIDGET_HTML,
    chat_data: chatData,
    allow_queries: true,
    // Клиенты без поддержки виджетов показывают сообщение как
    // неподдерживаемое вложение с этой подписью.
    caption: questionText(session),
  });
}

async function editWidgetData(bot, chatId, messageId, chatData) {
  return bot.telegram.callApi('editMessageWidgetData', { chat_id: chatId, message_id: messageId, chat_data: chatData });
}

async function answerWidgetQuery(bot, queryId, payload) {
  return bot.telegram.callApi('answerWidgetQuery', { widget_query_id: queryId, data: JSON.stringify(payload) });
}

// Редактирует ВСЕ разосланные копии сообщения по этому занятию (у каждого
// получателя своя) — ошибка на одной копии (удалили чат, заблокировали
// бота) не должна прерывать остальные. Копии-виджеты получают новый
// chat_data из актуального состояния занятия, текстовые — text/keyboard.
async function updateAllCopies(bot, sessionId, text, keyboard) {
  const checkins = await SessionCheckinModel.listForSession(sessionId);
  let chatData = null;
  if (checkins.some((c) => c.isWidget)) {
    const session = await SessionModel.findById(sessionId);
    const actor = session.markedByUserId ? await FamilyMemberModel.findByUserId(session.markedByUserId) : null;
    chatData = await widgetState(session, { actorName: actor?.displayName });
  }
  for (const c of checkins) {
    try {
      if (c.isWidget) await editWidgetData(bot, Number(c.chatId), c.messageId, chatData);
      else await bot.telegram.editMessageText(Number(c.chatId), c.messageId, undefined, text, keyboard);
    } catch (err) {
      // Текст уже такой же (например, отметку поставили кнопкой бота, а
      // потом ещё раз то же самое в Mini App) — не ошибка.
      if (/message is not modified/i.test(err.message)) continue;
      console.error(`Не удалось обновить чекин-сообщение (session ${sessionId}, chat ${c.chatId}):`, err.message);
    }
  }
}

// Синхронизация чекин-сообщений в чатах с занятием, изменённым НЕ кнопками
// бота — в Mini App или Admin Panel (12.12.2026: занятие Усмона отметили в
// Mini App «Было», а в чате так и висел вопрос «Занятие состоялось?» с
// кнопками). Отмеченное — итог с «Изменить», снова «Запланировано» —
// исходный вопрос. Вызывается без await: ответ приложению не ждёт Telegram,
// ошибки только логируются.
async function syncCheckinMessages(bot, sessionId) {
  try {
    if (!(await SessionCheckinModel.existsForSession(sessionId))) return;
    const session = await SessionModel.findById(sessionId);
    if (!session) return;
    if (session.status === 'PLANNED') {
      await updateAllCopies(bot, session.id, questionText(session), questionKeyboard(session.id, false, rev(session)));
      return;
    }
    const actor = session.markedByUserId ? await FamilyMemberModel.findByUserId(session.markedByUserId) : null;
    await updateAllCopies(bot, session.id, resultText(session, actor?.displayName), changeKeyboard(session.id));
  } catch (err) {
    console.error(`Не удалось синхронизировать чекин с занятием ${sessionId}:`, err.message);
  }
}

// Перед удалением занятия — убрать кнопки из его чекин-сообщений, иначе
// нажатие вело бы к «Занятие не найдено». Записи SessionCheckin удалятся
// каскадом вместе с занятием, поэтому вызывать строго ДО удаления.
async function markCheckinMessagesDeleted(bot, sessionId) {
  try {
    const checkins = await SessionCheckinModel.listForSession(sessionId);
    if (checkins.length === 0) return;
    const session = await SessionModel.findById(sessionId);
    const text = session
      ? `🗑 ${session.startTime}–${session.endTime} · ${session.plannedTrainer.name} — занятие удалено`
      : '🗑 Занятие удалено';
    for (const c of checkins) {
      if (c.isWidget) continue;
      try {
        await bot.telegram.editMessageText(Number(c.chatId), c.messageId, undefined, text);
      } catch (err) {
        if (!/message is not modified/i.test(err.message)) {
          console.error(`Не удалось пометить чекин удалённым (session ${sessionId}, chat ${c.chatId}):`, err.message);
        }
      }
    }
  } catch (err) {
    console.error(`Не удалось пометить чекины занятия ${sessionId} удалёнными:`, err.message);
  }
}

// Кандидаты на отправку: занятия, закончившиеся 5+ минут назад, ещё не
// отмеченные И ещё без отправленного чекина. Вызывается раз в минуту
// (ТЗ v2, §7.1).
//
// Баг, исправленный 23.09.2026 (первая попытка): дата и время раньше
// брались из ДВУХ разных "сейчас" (todayDateOnly() отдельно от currentHM(5)).
// Ровно в первые 5 минут после полуночи это расходилось, отправляя чекины
// про ещё не проведённые вечерние занятия. Первый фикс объединил источник
// (один cutoff), но в проде баг всё равно повторился на следующую же
// полночь — сравнение "дата == сегодня" И "время <= порог" ПО ОТДЕЛЬНОСТИ
// в SQL-запросе (см. старый Session.listDueForCheckin) оставляло саму
// структурную возможность для расхождения. Второй, окончательный фикс:
// запрашиваем из БД только диапазон дат (сегодня и вчера — переживает
// пропущенный тик так же, как раньше), а "прошло ли уже 5 минут после
// конца" проверяем в JS через ОДИН комбинированный момент дата+время
// (combineDateAndTime) в сравнении с ОДНИМ cutoff — так дата и время
// физически не могут быть взяты из разных мест.
async function sendDueCheckins(bot) {
  const cutoff = nowTz().subtract(5, 'minute');
  const today = dateOnly(cutoff.year(), cutoff.month() + 1, cutoff.date());
  const yesterday = dateOnly(cutoff.year(), cutoff.month() + 1, cutoff.date() - 1);
  const candidates = await SessionModel.listPlannedInDateRange(yesterday, today);
  if (candidates.length === 0) return;

  const dueCandidates = candidates.filter((s) => !combineDateAndTime(s.date, s.endTime).isAfter(cutoff));
  if (dueCandidates.length === 0) return;

  const alreadySent = await Promise.all(dueCandidates.map((s) => SessionCheckinModel.existsForSession(s.id)));
  const sessions = dueCandidates.filter((_, i) => !alreadySent[i]);
  if (sessions.length === 0) return;

  const members = await FamilyMemberModel.listAll();
  const recipients = members.filter((m) => m.sessionPings);
  if (recipients.length === 0) return;

  // «Сегодня не идём» — только на самом первом сообщении КАЖДОГО дня (не
  // всего запуска): кандидаты теперь могут относиться к двум разным
  // календарным дням (сегодня/вчера, догоняем пропущенный тик), поэтому
  // считаем отдельно на каждую дату, а не одним общим флагом.
  const firstOfDayCache = new Map();
  for (const session of sessions) {
    const dateKey = new Date(session.date).getTime();
    let isFirstOfDay = firstOfDayCache.get(dateKey);
    if (isFirstOfDay === undefined) {
      isFirstOfDay = !(await SessionCheckinModel.existsForDate(session.date));
    }
    firstOfDayCache.set(dateKey, false);

    const text = questionText(session);
    const keyboard = questionKeyboard(session.id, isFirstOfDay, rev(session));
    const chatData = config.checkinWidgets ? await widgetState(session, { bulk: isFirstOfDay }) : null;

    for (const member of recipients) {
      const chatId = Number(member.user.telegramId);
      try {
        // Виджет — если включён; при любой ошибке Bot API (старый лимит,
        // временный сбой) этот получатель всё равно получает чекин
        // привычным текстом с кнопками.
        if (chatData) {
          try {
            const sent = await sendCheckinWidget(bot, chatId, session, chatData);
            await SessionCheckinModel.create(session.id, member.userId, member.user.telegramId, sent.message_id, true);
            continue;
          } catch (err) {
            console.error(`Чекин-виджет не отправился (session ${session.id}, user ${member.userId}), шлю текстом:`, err.message);
          }
        }
        const sent = await bot.telegram.sendMessage(chatId, text, keyboard);
        await SessionCheckinModel.create(session.id, member.userId, member.user.telegramId, sent.message_id);
      } catch (err) {
        console.error(`Не удалось отправить чекин (session ${session.id}, user ${member.userId}):`, err.message);
      }
    }
  }
}

module.exports = {
  REASON_STATUS,
  rev,
  questionText,
  questionKeyboard,
  resultText,
  changeKeyboard,
  reasonKeyboard,
  otherTrainerKeyboard,
  updateAllCopies,
  syncCheckinMessages,
  markCheckinMessagesDeleted,
  sendDueCheckins,
  WIDGET_HTML,
  WIDGET_REASON_KEYS,
  widgetState,
  sendCheckinWidget,
  editWidgetData,
  answerWidgetQuery,
};
