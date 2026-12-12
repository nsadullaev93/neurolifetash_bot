-- CreateTable
CREATE TABLE "DayCheckin" (
    "id" SERIAL NOT NULL,
    "date" DATE NOT NULL,
    "userId" INTEGER NOT NULL,
    "chatId" BIGINT NOT NULL,
    "messageId" INTEGER NOT NULL,
    "mode" TEXT NOT NULL DEFAULT 'main',
    "targetSessionId" INTEGER,
    "lastAnnouncedEnd" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DayCheckin_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "DayCheckin_date_userId_key" ON "DayCheckin"("date", "userId");

-- CreateIndex
CREATE INDEX "DayCheckin_chatId_messageId_idx" ON "DayCheckin"("chatId", "messageId");
