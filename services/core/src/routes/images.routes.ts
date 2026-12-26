import { Router, Request, Response } from 'express';
import prisma from '../config/database';
import { authMiddleware, requireRole, AuthRequest } from '../auth/auth';

const router = Router();

// Статус обработки изображения. Нужен, чтобы представитель узнал результат,
// даже если realtime-событие image_processed не дошло (потеря соединения,
// результат раньше подписки и т. п.). Доступ — владельцу изображения или админу.
router.get('/:id/status', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const imageId = String(req.params.id);
    const image = await prisma.blankImage.findUnique({
      where: { id: imageId },
      select: { id: true, status: true, uploadedBy: true },
    });

    if (!image) return res.status(404).json({ error: 'Изображение не найдено' });

    const user = req.user!;
    if (image.uploadedBy !== user.id && user.role !== 'ADMIN') {
      return res.status(403).json({ error: 'Недостаточно прав для этого изображения' });
    }

    // Формат статуса совпадает с payload события image_processed (нижний регистр).
    return res.json({
      imageId: image.id,
      status: image.status.toLowerCase(),
    });
  } catch (error) {
    console.error('Core: ошибка получения статуса изображения:', error);
    return res.status(500).json({ error: 'Не удалось получить статус изображения' });
  }
});

router.post('/:imageId/manual-resolve', authMiddleware, requireRole('REPRESENTATIVE', 'ADMIN'), async (req: AuthRequest, res: Response) => {
  try {
    const { imageId } = req.params;
    const { blankCode } = req.body;

    if (!blankCode || !blankCode.trim()) {
      return res.status(400).json({ error: 'Необходимо указать код бланка' });
    }

    const cleanCode = blankCode.trim();

    // 1. Проверяем, что изображение существует и принадлежит текущему пользователю
    const image = await prisma.blankImage.findUnique({
      where: { id: imageId }
    });

    if (!image) {
      return res.status(404).json({ error: 'Изображение не найдено' });
    }

    if (image.uploadedBy !== req.user!.id && req.user!.role !== 'ADMIN') {
      return res.status(403).json({ error: 'Нет прав для изменения этого бланка' });
    }

    // 2. Ищем бланк в базе по введенному коду
    const blank = await prisma.printedBlank.findUnique({
      where: { code: cleanCode },
      include: { task: true, team: true }
    });

    if (!blank) {
      return res.status(404).json({ error: `Бланк с кодом "${cleanCode}" не найден в системе. Проверьте правильность ввода.` });
    }

    // 3. Проверка на дубликат (такая же, как при сканировании QR)
    const existingSubmission = await prisma.submission.findFirst({
      where: {
        teamId: blank.teamId,
        taskId: blank.taskId
      }
    });

    if (existingSubmission) {
      return res.status(409).json({
        error: `Решение для этой задачи уже было загружено командой "${blank.team?.name || blank.teamId}".`
      });
    }

    // 4. Создаем Submission и обновляем статус изображения
    await prisma.$transaction(async (tx) => {
      // Создаем решение
      await tx.submission.create({
        data: {
          taskId: blank.taskId,
          teamId: blank.teamId,
          multiplier: blank.multiplier,
          status: 'PENDING_REVIEW',
          imageId: imageId
        }
      });

      // Обновляем изображение: помечаем как READY и указываем, что код введен вручную
      await tx.blankImage.update({
        where: { id: imageId },
        data: {
          status: 'READY',
          qrData: `MANUAL_ENTRY:${cleanCode}` 
        }
      });

      // Инвалидируем кеш табло (если у вас есть эта функция)
      // await bumpScoreboardVersion(tx, blank.task?.tournamentId ?? null);
    });

    res.json({ success: true, message: 'Бланк успешно привязан' });

  } catch (error) {
    console.error('Ошибка ручного ввода бланка:', error);
    res.status(500).json({ error: 'Ошибка сервера при привязке бланка' });
  }
});

export default router;