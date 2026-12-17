import { Router, Request, Response } from 'express';
import prisma from '../config/database';
import { publishGatewayEvent } from '../services/gateway-events';
import { authMiddleware, requireRole, AuthRequest } from '../auth/auth';
import { scoreSubmissionSchema } from '../schemas/validation';
import { z } from 'zod';
import { invalidateScoreboardCache } from './scoreboard.routes';

const router = Router();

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

router.post('/:id/score', authMiddleware, requireRole('JURY', 'ADMIN'), async (req: AuthRequest, res: Response) => {
  try {
    const { points } = req.body;
    
    const submission = await prisma.submission.update({
      where: { id: req.params.id },
      data: { 
        points, 
        status: 'SCORED'
      },
      include: { 
        task: true,
        team: true 
      }
    });

    // 🚀 Инвалидируем кеш табло для этого турнира
    if (submission.task?.tournamentId) {
      invalidateScoreboardCache(submission.task.tournamentId);
    }

    // Отправляем событие обновления табло
    await publishGatewayEvent('scoreboard_updated', {
      tournamentId: submission.task?.tournamentId,
      submissionId: submission.id
    });

    res.json(submission);
  } catch (error) {
    console.error('Ошибка выставления баллов:', error);
    res.status(500).json({ error: 'Ошибка выставления баллов' });
  }
});

// РџРѕРґР°С‚СЊ Р°РїРµР»Р»СЏС†РёСЋ (РЈС‡РµРЅРёРє)
// РџСѓС‚СЊ Р±СѓРґРµС‚: POST /api/submissions/:id/appeal
router.post('/:id/appeal', authMiddleware, requireRole('STUDENT', 'ADMIN'), async (req: Request, res: Response) => {
  try {
    const { reason } = req.body;
    if (!reason) return res.status(400).json({ error: 'Укажите причину апелляции' });

    // Подача апелляции атомарна и идемпотентна: статус решения и запись
    // апелляции создаются в одной транзакции. Повторный запрос (например,
    // после потери ответа) вернёт существующую апелляцию, а не дубликат.
    const appeal = await prisma.$transaction(async (tx) => {
      const existing = await tx.appeal.findUnique({
        where: { submissionId: String(req.params.id) },
        include: { submission: { include: { task: true, team: true, image: true } } },
      });
      if (existing) return existing;

      const submission = await tx.submission.update({
        where: { id: String(req.params.id) },
        data: { status: 'APPEALED' },
      });

      return tx.appeal.create({
        data: { submissionId: submission.id, reason },
        include: { submission: { include: { task: true, team: true, image: true } } },
      });
    });

    await publishGatewayEvent('new_appeal', appeal);
    res.status(201).json(appeal);
  } catch (error) {
    console.error('РћС€РёР±РєР° РїРѕРґР°С‡Рё Р°РїРµР»Р»СЏС†РёРё:', error);
    res.status(500).json({ error: 'РћС€РёР±РєР° РїРѕРґР°С‡Рё Р°РїРµР»Р»СЏС†РёРё' });
  }
});

// РџРѕР»СѓС‡РёС‚СЊ С‚Р°Р±Р»Рѕ (РґР»СЏ РІСЃРµС…)
// РџСѓС‚СЊ Р±СѓРґРµС‚: GET /api/submissions/scoreboard 
// (Р’ server.ts РїРѕРґРєР»СЋС‡РёРј РєР°Рє /api/scoreboard РґР»СЏ РєСЂР°СЃРѕС‚С‹)

export default router;
