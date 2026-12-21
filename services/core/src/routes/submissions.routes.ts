import { Router, Request, Response } from 'express';
import prisma from '../config/database';
import { publishGatewayEvent } from '../services/gateway-events';
import { authMiddleware, requireRole, AuthRequest } from '../auth/auth';
import { scoreSubmissionSchema } from '../schemas/validation';
import { invalidateScoreboardCache } from './scoreboard.routes';
import { bumpScoreboardVersion } from '../services/scoreboard-version';

const router = Router();

/**
 * Баллы вычисляются в Core из вердикта и правил задачи — клиент передаёт
 * только вердикт (correct/incorrect). Множители бланка и maxPoints задачи
 * читаются из БД внутри транзакции, поэтому подделать итоговую оценку
 * со стороны клиента невозможно.
 */
function computePoints(verdict: 'CORRECT' | 'INCORRECT', taskMaxPoints: number, multiplier: number): number {
  if (verdict !== 'CORRECT') return 0;
  const safeMultiplier = Math.max(1, Math.min(multiplier || 1, 3));
  return Math.min(taskMaxPoints * safeMultiplier, taskMaxPoints * 3);
}

// РџРѕР»СѓС‡РёС‚СЊ РѕС‡РµСЂРµРґСЊ РЅР° РїСЂРѕРІРµСЂРєСѓ (РґР»СЏ Р¶СЋСЂРё)
// РџСѓС‚СЊ Р±СѓРґРµС‚: GET /api/submissions/pending
router.get('/pending', authMiddleware, requireRole('JURY', 'ADMIN'), async (req: Request, res: Response) => {
  const submissions = await prisma.submission.findMany({
    where: { status: 'PENDING_REVIEW' },
    include: { task: true, team: true, image: true },
    orderBy: { createdAt: 'asc' },
  });
  res.json(submissions);
});

router.get('/scored', async (req: Request, res: Response) => {
  try {
    const submissions = await prisma.submission.findMany({
      where: { 
        status: { 
          in: ['SCORED', 'RESOLVED'] 
        } 
      },
      include: { 
        task: true, 
        team: true,
        image: true 
      },
      orderBy: { updatedAt: 'desc' }
    });
    res.json(submissions);
  } catch (error) {
    console.error('Ошибка загрузки истории:', error);
    res.status(500).json({ error: 'Ошибка загрузки истории' });
  }
});

router.get('/scoreboard', async (req: Request, res: Response) => {
  const submissions = await prisma.submission.findMany({
    where: { status: { in: ['SCORED', 'APPEALED', 'RESOLVED'] } },
    include: { task: true, team: true, appeal: true },
    orderBy: { createdAt: 'desc' },
  });
  res.json(submissions);
});

// Оценка работы (Жюри). Баллы НЕ принимаются из запроса целиком: клиент
// передаёт вердикт, Core вычисляет баллы по правилам задачи (maxPoints и
// множитель бланка) и проверяет допустимость перехода состояния внутри
// транзакции. Повторная оценка разрешена только по «просроченной» работе —
// находящейся в апелляции (APPEALED): жюри пересматривает её заново.
router.post('/:id/score', authMiddleware, requireRole('JURY', 'ADMIN'), async (req: AuthRequest, res: Response) => {
  try {
    const parsed = scoreSubmissionSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({ error: 'Ожидается вердикт: verdict = CORRECT или INCORRECT' });
    }
    const { verdict } = parsed.data;

    const result = await prisma.$transaction(async (tx) => {
      const submission = await tx.submission.findUnique({
        where: { id: String(req.params.id) },
        include: { task: true },
      });
      if (!submission) {
        return { code: 404, error: 'Работа не найдена' } as const;
      }

      // Допустимые переходы: PENDING_REVIEW/VERIFIED -> SCORED (первичная
      // оценка), APPEALED -> SCORED (повторная оценка по апелляции).
      // RESOLVED — финальное состояние, оно не переоценивается.
      if (!['PENDING_REVIEW', 'VERIFIED', 'APPEALED'].includes(submission.status)) {
        return { code: 409, error: `Оценка невозможна из состояния ${submission.status}` } as const;
      }

      const points = computePoints(verdict, submission.task.maxPoints, submission.multiplier);

      // Общая версия табло инкрементируется ДО записи оценки: читатель на
      // любой реплике, увидев новую версию, гарантированно видит новые данные.
      await bumpScoreboardVersion(tx, submission.task.tournamentId);

      const updated = await tx.submission.update({
        where: { id: submission.id },
        data: { points, status: 'SCORED' },
        include: { task: true, team: true },
      });

      return { code: 200, submission: updated } as const;
    });

    if (result.code !== 200) {
      return res.status(result.code).json({ error: result.error });
    }

    const submission = result.submission;

    // Локальная инвалидация этой реплики; остальные получат сигнал от Gateway
    if (submission.task?.tournamentId) {
      invalidateScoreboardCache(submission.task.tournamentId);
    }

    // Отправляем событие обновления табло
    await publishGatewayEvent('scoreboard_updated', {
      // tournamentId нужен Gateway, чтобы разослать сигнал инвалидации всем репликам Core
      tournamentId: submission.task?.tournamentId ?? null,
      submissionId: submission.id,
    });

    res.json(submission);
  } catch (error) {
    console.error('Ошибка выставления баллов:', error);
    res.status(500).json({ error: 'Ошибка выставления баллов' });
  }
});

// Подать апелляцию (Ученик)
// Путь будет: POST /api/submissions/:id/appeal
router.post('/:id/appeal', authMiddleware, requireRole('STUDENT', 'ADMIN'), async (req: AuthRequest, res: Response) => {
  try {
    const { reason } = req.body;
    if (!reason || !String(reason).trim()) {
      return res.status(400).json({ error: 'Укажите причину апелляции' });
    }

    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Не авторизован' });

    // Подача апелляции атомарна и идемпотентна: статус решения и запись
    // апелляции создаются в одной транзакции. Внутри неё же проверяются
    // право заявителя (членство в команде работы) и допустимость перехода
    // SCORED -> APPEALED: апелляцию на неоценённую работу подать нельзя.
    const result = await prisma.$transaction(async (tx) => {
      const submission = await tx.submission.findUnique({
        where: { id: String(req.params.id) },
        include: { task: true, appeal: true },
      });
      if (!submission) {
        return { code: 404, error: 'Работа не найдена' } as const;
      }

      // STUDENT сам по себе не связывает заявителя с командой решения:
      // требуем фактическое членство в команде работы (ADMIN — без проверки).
      if (req.user?.role !== 'ADMIN') {
        const membership = await tx.teamMember.findUnique({
          where: { teamId_userId: { teamId: submission.teamId, userId } },
        });
        if (!membership) {
          return { code: 403, error: 'Апелляцию может подать только участник команды этой работы' } as const;
        }
      }

      if (submission.appeal) {
        // Идемпотентность: повторный запрос возвращает существующую апелляцию.
        return { code: 200, appeal: submission.appeal, existing: true } as const;
      }

      // Переход в APPEALED допускается только из SCORED.
      if (submission.status !== 'SCORED') {
        return { code: 409, error: 'Апелляцию можно подать только на оценённую работу (SCORED)' } as const;
      }

      await bumpScoreboardVersion(tx, submission.task?.tournamentId);

      const updated = await tx.submission.update({
        where: { id: submission.id },
        data: { status: 'APPEALED' },
      });

      const appeal = await tx.appeal.create({
        data: { submissionId: updated.id, reason: String(reason).trim() },
        include: { submission: { include: { task: true, team: true, image: true } } },
      });

      return { code: 201, appeal } as const;
    });

    if (result.code === 404 || result.code === 403 || result.code === 409) {
      return res.status(result.code).json({ error: result.error });
    }

    if (result.code === 201 && result.appeal.submission.task?.tournamentId) {
      invalidateScoreboardCache(result.appeal.submission.task.tournamentId);
    }

    const payload = {
      ...result.appeal,
      tournamentId: result.appeal.submission?.task?.tournamentId ?? null,
    };
    await publishGatewayEvent('new_appeal', payload);
    res.status(result.code).json(result.appeal);
  } catch (error) {
    console.error('Ошибка подачи апелляции:', error);
    res.status(500).json({ error: 'Ошибка подачи апелляции' });
  }
});

// РџРѕР»СѓС‡РёС‚СЊ С‚Р°Р±Р»Рѕ (РґР»СЏ РІСЃРµС…)
// РџСѓС‚СЊ Р±СѓРґРµС‚: GET /api/submissions/scoreboard 
// (Р’ server.ts РїРѕРґРєР»СЋС‡РёРј РєР°Рє /api/scoreboard РґР»СЏ РєСЂР°СЃРѕС‚С‹)

export default router;
