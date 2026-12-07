import { Router, Request, Response } from 'express';
import prisma from '../config/database';
import crypto from 'crypto';

const router = Router();

// GET /api/scoreboard
router.get('/', async (req: Request, res: Response) => {
  try {
    const submissions = await prisma.submission.findMany({
      where: { status: { in: ['SCORED', 'APPEALED', 'RESOLVED'] } },
      include: { task: true, team: true, appeal: true },
      orderBy: { createdAt: 'desc' },
    });

    // 🚀 Генерируем ETag от содержимого
    const payload = JSON.stringify(submissions);
    const etag = crypto.createHash('md5').update(payload).digest('hex');

    // Проверяем If-None-Match от клиента
    const ifNoneMatch = req.headers['if-none-match'];
    if (ifNoneMatch && ifNoneMatch === etag) {
      return res.status(304).end(); // Не изменилось — тело не отправляем
    }

    res.set({
      'ETag': `"${etag}"`,
      'Cache-Control': 'public, max-age=10',
    });

    res.json(submissions);
  } catch (error) {
    console.error('Ошибка загрузки табло:', error);
    res.status(500).json({ error: 'Ошибка загрузки табло' });
  }
});

export default router;