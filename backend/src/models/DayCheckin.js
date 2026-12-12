const prisma = require('../database/connection');

// Карточка дня в чате у одного члена семьи (см. checkin.service.js).

async function listForDate(dateOnlyValue) {
  return prisma.dayCheckin.findMany({ where: { date: dateOnlyValue } });
}

async function find(dateOnlyValue, userId) {
  return prisma.dayCheckin.findUnique({ where: { date_userId: { date: dateOnlyValue, userId } } });
}

async function findByMessage(chatId, messageId) {
  return prisma.dayCheckin.findFirst({ where: { chatId: BigInt(chatId), messageId: Number(messageId) } });
}

async function create({ date, userId, chatId, messageId, lastAnnouncedEnd }) {
  return prisma.dayCheckin.create({
    data: { date, userId, chatId: BigInt(chatId), messageId, lastAnnouncedEnd },
  });
}

async function update(id, data) {
  return prisma.dayCheckin.update({ where: { id }, data });
}

// После любой отметки все копии возвращаются к основному виду: открытый у
// кого-то выбор причины или специалиста относился к прежнему состоянию дня.
async function resetModes(dateOnlyValue) {
  return prisma.dayCheckin.updateMany({ where: { date: dateOnlyValue }, data: { mode: 'main', targetSessionId: null } });
}

module.exports = { listForDate, find, findByMessage, create, update, resetModes };
