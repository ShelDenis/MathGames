import { Router, Request, Response } from 'express';
import prisma from '../config/database';
import { getIO } from '../config/socket';
import { authMiddleware, requireRole, AuthRequest } from '../auth/auth';
import { invalidateScoreboardCache } from './scoreboard.routes';

const router = Router();

// ============================================
// ПОДАЧА АПЕЛЛЯЦИИ (Представитель/Студент)
// POST /api/appeals/:id/appeal
// ============================================
router.post('/:id/appeal', authMiddleware, requireRole('REPRESENTATIVE', 'ADMIN'), async (req: AuthRequest, res: Response) => {
  try {
    const { reason } = req.body;

    if (!reason || reason.trim().length === 0) {
      return res.status(400).json({ error: 'Укажите причину апелляции' });
    }

    // Проверяем, что submission существует и имеет статус SCORED
    const submission = await prisma.submission.findUnique({
      where: { id: req.params.id },
      include: { task: true, team: true }
    });

    if (!submission) {
      return res.status(404).json({ error: 'Работа не найдена' });
    }

    if (submission.status !== 'SCORED') {
      return res.status(400).json({ 
        error: 'Апелляцию можно подать только на проверенную работу (SCORED)' 
      });
    }

    // Проверяем, нет ли уже активной апелляции
    const existingAppeal = await prisma.appeal.findFirst({
      where: { 
        submissionId: submission.id,
        status: { in: ['PENDING', 'APPEALED'] }
      }
    });

    if (existingAppeal) {
      return res.status(400).json({ error: 'Апелляция уже подана' });
    }

    // Создаём апелляцию
    const appeal = await prisma.appeal.create({
      data: {
        submissionId: submission.id,
        reason: reason.trim(),
        status: 'PENDING',
      },
      include: {
        submission: { include: { task: true, team: true } }
      }
    });

    // Обновляем статус submission
    await prisma.submission.update({
      where: { id: submission.id },
      data: { status: 'APPEALED' }
    });

    // 🚀 Инвалидируем кеш табло для этого турнира
    if (submission.task?.tournamentId) {
      invalidateScoreboardCache(submission.task.tournamentId);
    }

    // Отправляем событие
    getIO().emit('new_appeal', {
      appealId: appeal.id,
      submissionId: submission.id,
      tournamentId: submission.task?.tournamentId,
      teamName: submission.team?.name,
      taskCode: submission.task?.code,
    });

    console.log(`✅ Апелляция подана: ${appeal.id}, работа ${submission.id}`);
    res.status(201).json(appeal);
  } catch (error) {
    console.error('Ошибка подачи апелляции:', error);
    res.status(500).json({ error: 'Ошибка подачи апелляции' });
  }
});

// ============================================
// ОЧЕРЕДЬ АПЕЛЛЯЦИЙ (Жюри)
// GET /api/appeals/pending
// ============================================
router.get('/pending', authMiddleware, requireRole('JURY', 'ADMIN'), async (req: Request, res: Response) => {
  try {
    const appeals = await prisma.appeal.findMany({
      where: { status: 'PENDING' },
      include: {
        submission: { 
          include: { 
            task: true, 
            team: true, 
            image: true 
          } 
        },
      },
      orderBy: { createdAt: 'asc' },
    });
    res.json(appeals);
  } catch (error) {
    console.error('Ошибка загрузки очереди апелляций:', error);
    res.status(500).json({ error: 'Ошибка загрузки очереди апелляций' });
  }
});

// ============================================
// РАССМОТРЕТЬ АПЕЛЛЯЦИЮ (Жюри)
// POST /api/appeals/:id/resolve
// ============================================
router.post('/:id/resolve', authMiddleware, requireRole('JURY', 'ADMIN'), async (req: AuthRequest, res: Response) => {
  try {
    const { action, newPoints } = req.body; // action: 'ACCEPTED' | 'REJECTED'

    if (!action || !['ACCEPTED', 'REJECTED'].includes(action)) {
      return res.status(400).json({ error: 'Некорректное действие. Используйте ACCEPTED или REJECTED' });
    }

    const appeal = await prisma.appeal.update({
      where: { id: req.params.id },
      data: { status: action, resolvedAt: new Date() },
      include: { submission: { include: { task: true } } },
    });

    if (action === 'ACCEPTED') {
      await prisma.submission.update({
        where: { id: appeal.submissionId },
        data: { points: newPoints, status: 'RESOLVED' },
      });
    } else {
      await prisma.submission.update({
        where: { id: appeal.submissionId },
        data: { status: 'RESOLVED' },
      });
    }

    const updatedSubmission = await prisma.submission.findUnique({
      where: { id: appeal.submissionId },
      include: { task: true, team: true, appeal: true },
    });

    // 🚀 Инвалидируем кеш табло для этого турнира
    if (appeal.submission.task?.tournamentId) {
      invalidateScoreboardCache(appeal.submission.task.tournamentId);
    }

    // Отправляем событие
    getIO().emit('appeal_resolved', {
      appealId: appeal.id,
      submissionId: appeal.submissionId,
      action,
      tournamentId: appeal.submission.task?.tournamentId,
    });

    console.log(`✅ Апелляция ${appeal.id} рассмотрена: ${action}`);
    res.json(appeal);
  } catch (error) {
    console.error('Ошибка рассмотрения апелляции:', error);
    res.status(500).json({ error: 'Ошибка рассмотрения апелляции' });
  }
});

export default router;