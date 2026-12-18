-- Идемпотентность загрузки фото: стабильный ключ запроса на BlankImage.
-- Выполняется автоматически через `prisma db push` (npm run db:prepare);
-- этот файл — эквивалент для ручных миграций.
ALTER TABLE "blank_images" ADD COLUMN IF NOT EXISTS "uploadRequestId" TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS "blank_images_uploadRequestId_key" ON "blank_images"("uploadRequestId");
