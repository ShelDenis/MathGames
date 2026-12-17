import { Router, Request, Response } from 'express';
import prisma from '../config/database';
import { publishGatewayEvent } from '../services/gateway-events';
import { authMiddleware, requireRole, AuthRequest } from '../auth/auth';
import { invalidateScoreboardCache } from './scoreboard.routes';

const router = Router();

// Получить очередь апелляций (Жюри)
// Путь будет: GET /api/appeals/pending
router.get('/pending', authMiddleware, requireRole('JURY', 'ADMIN'), async (req: Request, res: Response) => {
  const appeals = await prisma.appeal.findMany({
    where: { status: 'PENDING' },
    include: {
      submission: { include: { task: true, team: true, image: true } },
    },
    orderBy: { createdAt: 'asc' },
  });
  res.json(appeals);
});

// Рассмотреть апелляцию (Жюри)
// Путь будет: POST /api/appeals/:id/resolve
router.post('/:id/resolve', authMiddleware, requireRole('JURY', 'ADMIN'), async (req: AuthRequest, res: Response) => {
  try {
    const { action, newPoints } = req.body; // action: 'ACCEPTED' | 'REJECTED'

    if (!['ACCEPTED', 'REJECTED'].includes(action)) {
      return res.status(400).json({ error: 'Некорректное решение по апелляции' });
    }

    // Решение по апелляции применяется атомарно: статус апелляции и результат
    // решения записываются в одной транзакции. Сбой любой из записей откатывает
    // обе — частично применённое решение невозможно.
    const resolution = await prisma.$transaction(async (tx) => {
      const appeal = await tx.appeal.update({
        where: { id: String(req.params.id) },
        data: { status: action, resolvedAt: new Date() },
        include: { submission: { include: { task: true } } },
      });

      const updatedSubmission = await tx.submission.update({
        where: { id: appeal.submissionId },
        data: action === 'ACCEPTED'
          ? { points: Number(newPoints ?? 0), status: 'RESOLVED' }
          : { status: 'RESOLVED' },
        include: { task: true, team: true, appeal: true },
      });

      return { appeal, updatedSubmission };
    });

    // Транзакция прошла — снимок табло больше не актуален. Инвалидируем кеш
    // нужного турнира ДО рассылки событий, чтобы подписчики не получили
    // устаревшие баллы из прогретого кеша.
    const tournamentId = resolution.updatedSubmission.task?.tournamentId;
    if (tournamentId) {
      invalidateScoreboardCache(tournamentId);
    }

    await publishGatewayEvent('scoreboard_updated', resolution.updatedSubmission);
    await publishGatewayEvent('appeal_resolved', resolution.updatedSubmission);
    res.json(resolution.appeal);
  } catch (error) {
    console.error('Ошибка рассмотрения апелляции:', error);
    res.status(500).json({ error: 'Ошибка рассмотрения апелляции' });
  }
});

export default router;
