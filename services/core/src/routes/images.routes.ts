import { Router, Request, Response } from 'express';
import prisma from '../config/database';
import { authMiddleware, AuthRequest } from '../auth/auth';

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

export default router;