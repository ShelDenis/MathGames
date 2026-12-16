import { Router, Request, Response } from 'express';
import { timingSafeEqual } from 'crypto';
import path from 'path';
import prisma from '../config/database';
import { publishGatewayEvent } from '../services/gateway-events';

const router = Router();
const internalSecret = process.env.INTERNAL_SERVICE_SECRET ?? '';

function isAuthorized(req: Request): boolean {
  const supplied = req.header('x-internal-service-secret') ?? '';
  const a = Buffer.from(internalSecret);
  const b = Buffer.from(supplied);
  return internalSecret.length > 0 && a.length === b.length && timingSafeEqual(a, b);
}

router.use((req, res, next) => {
  if (!isAuthorized(req)) return res.status(401).json({ error: 'Недействительный внутренний ключ' });
  next();
});

// Изображения, застрявшие в PROCESSING/UPLOADED (например, процесс упал между
// регистрацией в Core и постановкой в очередь Redis). Worker вызывает это
// при старте и перезаводит такие задания в обработку.
router.get('/images/stuck', async (req, res: Response) => {
  try {
    const minutes = Math.max(1, Number(req.query.olderThanMinutes ?? 5) || 5);
    const cutoff = new Date(Date.now() - minutes * 60_000);
    const images = await prisma.blankImage.findMany({
      where: {
        status: { in: ['UPLOADED', 'PROCESSING'] },
        createdAt: { lt: cutoff },
      },
      select: { id: true, filePath: true, uploadedBy: true, createdAt: true },
    });
    return res.json({ images });
  } catch (error) {
    console.error('Core: ошибка поиска застрявших изображений:', error);
    return res.status(500).json({ error: 'Не удалось получить список изображений' });
  }
});

// Worker регистрирует изображение через Core. Worker не пишет в БД Core напрямую.
router.post('/images', async (req: Request, res: Response) => {
  try {
    const { filePath, uploadedBy } = req.body as { filePath?: string; uploadedBy?: string };
    if (!filePath || !uploadedBy) {
      return res.status(400).json({ error: 'Необходимо передать filePath и uploadedBy' });
    }

    const image = await prisma.blankImage.create({
      data: {
        filePath: path.basename(filePath),
        uploadedBy,
        status: 'PROCESSING',
      },
      select: { id: true, filePath: true, status: true },
    });
    return res.status(201).json(image);
  } catch (error) {
    console.error('Core: ошибка регистрации изображения:', error);
    return res.status(500).json({ error: 'Не удалось зарегистрировать изображение' });
  }
});

// Worker передаёт только результат распознавания. Submission создаёт исключительно Core.
router.post('/images/:imageId/processed', async (req: Request, res: Response) => {
  try {
    const imageId = String(req.params.imageId);
    const { status, thumbnailPath, qrData, blankCode } = req.body as {
      status?: 'READY' | 'NEEDS_RESCAN' | 'FAILED';
      thumbnailPath?: string | null;
      qrData?: string | null;
      blankCode?: string | null;
    };

    if (!status || !['READY', 'NEEDS_RESCAN', 'FAILED'].includes(status)) {
      return res.status(400).json({ error: 'Некорректный статус обработки' });
    }

    const image = await prisma.blankImage.findUnique({ where: { id: imageId } });
    if (!image) return res.status(404).json({ error: 'Изображение не найдено' });

    let finalStatus: 'READY' | 'NEEDS_RESCAN' | 'FAILED' = status;
    let submissionId: string | null = null;
    let submissionWasCreated = false;

    if (status === 'READY') {
      if (!blankCode || !/^\d{5}$/.test(blankCode)) {
        finalStatus = 'NEEDS_RESCAN';
      } else {
        const blank = await prisma.printedBlank.findUnique({
          where: { code: blankCode },
          include: { task: true, team: true },
        });
        if (!blank) {
          finalStatus = 'NEEDS_RESCAN';
        } else {
          const result = await prisma.$transaction(async (tx) => {
            const existing = await tx.submission.findUnique({
              where: { imageId }, select: { id: true },
            });
            if (existing) return { id: existing.id, created: false };
            const created = await tx.submission.create({
              data: {
                taskId: blank.taskId,
                teamId: blank.teamId,
                multiplier: blank.multiplier,
                status: 'PENDING_REVIEW',
                imageId,
              },
              select: { id: true },
            });
            return { id: created.id, created: true };
          });
          submissionId = result.id;
          submissionWasCreated = result.created;
        }
      }
    }

    await prisma.blankImage.update({
      where: { id: imageId },
      data: {
        status: finalStatus,
        thumbnailPath: thumbnailPath ? path.basename(thumbnailPath) : null,
        qrData: qrData ?? null,
      },
    });

    if (submissionId && submissionWasCreated) {
      const submission = await prisma.submission.findUnique({
        where: { id: submissionId }, include: { task: true, team: true, image: true },
      });
      if (submission) await publishGatewayEvent('new_submission', submission);
    }
    await publishGatewayEvent('image_processed', {
      imageId,
      status: finalStatus.toLowerCase(),
      submissionId,
      qrData: qrData ?? null,
      uploadedBy: image.uploadedBy,
    });

    return res.json({ imageId, status: finalStatus, submissionId });
  } catch (error) {
    console.error('Core: ошибка сохранения результата обработки:', error);
    return res.status(500).json({ error: 'Не удалось сохранить результат обработки' });
  }
});

export default router;
