import { Router, Request, Response } from 'express';
import prisma from '../config/database';
import { publishGatewayEvent } from '../services/gateway-events';
import { authMiddleware, requireRole, AuthRequest } from '../auth/auth';
import { invalidateScoreboardCache } from './scoreboard.routes';
import { bumpScoreboardVersion } from '../services/scoreboard-version';

const router = Router();

/**
 * Баллы после принятия апелляции считаются в Core из вердикта и правил
 * задачи — готовые баллы от клиента не принимаются.
 */
function computeAppealPoints(
  verdict: string,
  taskMaxPoints: number,
  multiplier: number,
): number {
  if (verdict !== 'CORRECT') return 0;
  const safeMultiplier = Math.max(1, Math.min(multiplier || 1, 3));
  return Math.min(taskMaxPoints * safeMultiplier, taskMaxPoints * 3);
}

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
    const { action, verdict } = req.body;

    if (!['ACCEPTED', 'REJECTED'].includes(action)) {
      return res.status(400).json({ error: 'Некорректное решение по апелляции' });
    }

    // При принятии апелляции жюри передаёт вердикт, а не готовые баллы:
    // баллы вычисляются в Core по правилам задачи (maxPoints * множитель).
    if (action === 'ACCEPTED' && !['CORRECT', 'INCORRECT'].includes(verdict)) {
      return res.status(400).json({ error: 'Для ACCEPTED требуется verdict = CORRECT или INCORRECT' });
    }

    // Решение по апелляции применяется атомарно: статус апелляции и результат
    // решения записываются в одной транзакции. Сбой любой из записей откатывает
    // обе — частично применённое решение невозможно. Внутри транзакции
    // проверяется допустимость перехода: рассмотреть можно только PENDING-апелляцию.
    const resolution = await prisma.$transaction(async (tx) => {
      const current = await tx.appeal.findUnique({
        where: { id: String(req.params.id) },
        include: { submission: { include: { task: true } } },
      });

      if (!current) {
        return { code: 404, error: 'Апелляция не найдена' } as const;
      }
      if (current.status !== 'PENDING') {
        return { code: 409, error: `Апелляция уже рассмотрена (${current.status})` } as const;
      }
      if (current.submission.status !== 'APPEALED') {
        return { code: 409, error: 'Решение по апелляции возможно только для работы в статусе APPEALED' } as const;
      }

      // Новая общая версия табло ДО записей — читающая реплика обязана увидеть
      // новые данные, как только увидит новую версию.
      await bumpScoreboardVersion(tx, current.submission.task?.tournamentId);

      const appeal = await tx.appeal.update({
        where: { id: current.id },
        data: { status: action, resolvedAt: new Date() },
        include: { submission: { include: { task: true } } },
      });

      const updatedSubmission = await tx.submission.update({
        where: { id: appeal.submissionId },
        data: action === 'ACCEPTED'
          ? {
              points: computeAppealPoints(
                verdict,
                current.submission.task.maxPoints,
                current.submission.multiplier,
              ),
              status: 'RESOLVED',
            }
          : // Отказ: прежняя оценка остаётся в силе, меняется только статус.
            { status: 'RESOLVED' },
        include: { task: true, team: true, appeal: true },
      });

      return { code: 200, appeal, updatedSubmission } as const;
    });

    if (resolution.code !== 200) {
      return res.status(resolution.code).json({ error: resolution.error });
    }

    // Транзакция прошла — снимок табло больше не актуален. Инвалидируем кеш
    // нужного турнира ДО рассылки событий, чтобы подписчики не получили
    // устаревшие баллы из прогретого кеша.
    const tournamentId = resolution.updatedSubmission.task?.tournamentId;
    if (tournamentId) {
      invalidateScoreboardCache(tournamentId);
    }

    await publishGatewayEvent('scoreboard_updated', {
      tournamentId,
      submissionId: resolution.updatedSubmission.id,
    });
    await publishGatewayEvent('appeal_resolved', resolution.updatedSubmission);
    res.json(resolution.appeal);
  } catch (error) {
    console.error('Ошибка рассмотрения апелляции:', error);
    res.status(500).json({ error: 'Ошибка рассмотрения апелляции' });
  }
});

export default router;
