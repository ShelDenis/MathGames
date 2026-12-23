import { Router, Request, Response } from 'express';
import { timingSafeEqual } from 'crypto';
import path from 'path';
import prisma from '../config/database';
import { publishGatewayEvent } from '../services/gateway-events';
import { bumpScoreboardVersion } from '../services/scoreboard-version';
import { refreshScoreboardOnSignal } from './scoreboard.routes';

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

/**
 * Поддержка двух форматов QR:
 * 1) новый формат: BLANK:NNNNN (5 цифр)
 * 2) старый формат: JSON с полем code (5 цифр)
 * Также принимает уже распарсенный blankCode от Worker.
 */
function extractBlankCode(
  qrData?: string | null,
  blankCode?: string | null,
): string | null {
  if (blankCode && /^\d{5}$/.test(blankCode)) return blankCode;

  if (qrData) {
    // Старый формат: JSON {"code":"12345", ...}
    try {
      const json = JSON.parse(qrData);
      if (
        json &&
        typeof json === 'object' &&
        typeof json.code === 'string' &&
        /^\d{5}$/.test(json.code)
      ) {
        return json.code;
      }
    } catch {
      // не JSON — пробуем новый формат
    }

    // Новый формат прямо в qrData: BLANK:12345
    const match = /^BLANK:(\d{5})$/.exec(qrData);
    if (match) return match[1];
  }

  return null;
}

/**
 * [187] Ограничение допустимых переходов статуса BlankImage.
 * READY — терминальный успех: повторная обработка не должна переводить его
 * в FAILED/PROCESSING (иначе при существующем Submission фото станет FAILED).
 * FAILED можно повторить только явным NEEDS_RESCAN.
 */
type BlankStatus = 'UPLOADED' | 'PROCESSING' | 'READY' | 'NEEDS_RESCAN' | 'FAILED';

const ALLOWED_BLANK_TRANSITIONS: Record<BlankStatus, BlankStatus[]> = {
  UPLOADED: ['PROCESSING', 'READY', 'NEEDS_RESCAN', 'FAILED'],
  PROCESSING: ['READY', 'NEEDS_RESCAN', 'FAILED'],
  READY: ['READY', 'NEEDS_RESCAN'],
  NEEDS_RESCAN: ['READY', 'NEEDS_RESCAN', 'FAILED', 'PROCESSING'],
  FAILED: ['FAILED', 'NEEDS_RESCAN', 'PROCESSING'],
};

function canTransitionBlank(from: BlankStatus, to: BlankStatus): boolean {
  return ALLOWED_BLANK_TRANSITIONS[from]?.includes(to) ?? false;
}

// Изображения, застрявшие в PROCESSING/UPLOADED...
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

// Worker регистрирует изображение через Core...
router.post('/images', async (req: Request, res: Response) => {
  try {
    const { filePath, uploadedBy, uploadRequestId, contentHash } = req.body as {
      filePath?: string;
      uploadedBy?: string;
      uploadRequestId?: string;
      contentHash?: string;
    };
    if (!filePath || !uploadedBy) {
      return res.status(400).json({ error: 'Необходимо передать filePath и uploadedBy' });
    }

    const normalizedRequestId = typeof uploadRequestId === 'string' && uploadRequestId.trim()
      ? uploadRequestId.trim()
      : null;
    const normalizedHash = typeof contentHash === 'string' && contentHash.trim()
      ? contentHash.trim().toLowerCase()
      : null;

    // Повтор с тем же ключом: Core отдаёт каноническую запись, но только если
    // ключ действительно тот же самый — тот же владелец и тот же отпечаток
    // содержимого. Иначе это конфликт: ключ занят другим файлом.
    const findExisting = async () => {
      if (!normalizedRequestId) return null;
      const existing = await prisma.blankImage.findUnique({
        where: { uploadRequestId: normalizedRequestId },
        select: { id: true, filePath: true, status: true, uploadedBy: true, contentHash: true },
      });
      if (!existing) return null;
      if (existing.uploadedBy !== uploadedBy) {
        return { conflict: 'Ключ загрузки уже принадлежит другому пользователю' as const };
      }
      if (normalizedHash && existing.contentHash && existing.contentHash !== normalizedHash) {
        return { conflict: 'Под тем же ключом загружен другой файл (отпечаток не совпадает)' as const };
      }
      return { existing };
    };

    const found = await findExisting();
    if (found && 'conflict' in found) {
      return res.status(409).json({ error: found.conflict });
    }
    if (found && found.existing) {
      // [112] Возвращаем КАНОНИЧЕСКИЙ filePath сохранённого оригинала.
      // Worker обязан использовать именно его для очереди, а свой лишний
      // файл удалить после сверки.
      const { id, filePath: canonicalPath, status } = found.existing;
      return res.status(200).json({ id, filePath: canonicalPath, status });
    }

    try {
      const image = await prisma.blankImage.create({
        data: {
          filePath: path.basename(filePath),
          uploadedBy,
          status: 'PROCESSING',
          uploadRequestId: normalizedRequestId,
          contentHash: normalizedHash,
        },
        select: { id: true, filePath: true, status: true },
      });
      return res.status(201).json(image);
    } catch (createError: any) {
      if (normalizedRequestId && createError?.code === 'P2002') {
        // Параллельная регистрация с тем же ключом: сверяем владельца и
        // отпечаток уже созданной записи.
        const retryFound = await findExisting();
        if (retryFound && 'conflict' in retryFound) {
          return res.status(409).json({ error: retryFound.conflict });
        }
        if (retryFound && retryFound.existing) {
          const { id, filePath: canonicalPath, status } = retryFound.existing;
          return res.status(200).json({ id, filePath: canonicalPath, status });
        }
      }
      throw createError;
    }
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

    const currentStatus = image.status as BlankStatus;
    let finalStatus: 'READY' | 'NEEDS_RESCAN' | 'FAILED' = status;
    let submissionId: string | null = null;
    let submissionWasCreated = false;

    // [187] Если решение уже существует, фото не должно стать FAILED.
    if (status === 'FAILED') {
      const existingSubmission = await prisma.submission.findUnique({
        where: { imageId },
        select: { id: true },
      });
      if (existingSubmission) {
        // Решение есть — оставляем READY/текущий, не портим фото.
        finalStatus = canTransitionBlank(currentStatus, 'READY') ? 'READY' : currentStatus as any;
        submissionId = existingSubmission.id;
      }
    }

    if (status === 'READY') {
      const resolvedCode = extractBlankCode(qrData, blankCode);
      if (!resolvedCode) {
        finalStatus = 'NEEDS_RESCAN';
      } else {
        const blank = await prisma.printedBlank.findUnique({
          where: { code: resolvedCode },
          include: { task: true, team: true },
        });
        if (!blank) {
          finalStatus = 'NEEDS_RESCAN';
        } else {
          // [187] ОДНА транзакция: Submission + BlankImage.update + bump версии.
          // При повторе решение находится по imageId, фото всё равно
          // переводится в READY, дубль Submission не создаётся.
          const result = await prisma.$transaction(async (tx) => {
            const existing = await tx.submission.findUnique({
              where: { imageId }, select: { id: true },
            });
            if (existing) {
              await tx.blankImage.update({
                where: { id: imageId },
                data: {
                  status: 'READY',
                  thumbnailPath: thumbnailPath ? path.basename(thumbnailPath) : null,
                  qrData: qrData ?? null,
                },
              });
              return { id: existing.id, created: false };
            }

            await bumpScoreboardVersion(tx, blank.task?.tournamentId ?? null);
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

            await tx.blankImage.update({
              where: { id: imageId },
              data: {
                status: 'READY',
                thumbnailPath: thumbnailPath ? path.basename(thumbnailPath) : null,
                qrData: qrData ?? null,
              },
            });

            return { id: created.id, created: true };
          });
          submissionId = result.id;
          submissionWasCreated = result.created;
        }
      }
    }

    // Если READY-ветка не выполнялась (NEEDS_RESCAN / FAILED) — обновляем фото
    // отдельно, но с проверкой допустимого перехода.
    if (finalStatus !== 'READY') {
      if (canTransitionBlank(currentStatus, finalStatus as BlankStatus)) {
        await prisma.blankImage.update({
          where: { id: imageId },
          data: {
            status: finalStatus,
            thumbnailPath: thumbnailPath ? path.basename(thumbnailPath) : null,
            qrData: qrData ?? null,
          },
        });
      } else {
        // Недопустимый переход (например, READY -> FAILED) — не портим запись.
        finalStatus = currentStatus as any;
      }
    }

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

/**
 * Push-инвалидация кешированных снимков табло (P2).
 * Gateway вызывает ЭТОТ маршрут на каждой реплике Core после рассылки
 * scoreboard_updated / appeal_resolved...
 */
router.post('/scoreboard/refresh', async (req: Request, res: Response) => {
  try {
    const tournamentId = typeof req.body?.tournamentId === 'string' ? req.body.tournamentId : null;
    if (!tournamentId) return res.status(400).json({ error: 'Не указан tournamentId' });
    await refreshScoreboardOnSignal(tournamentId);
    return res.json({ ok: true, tournamentId });
  } catch (error) {
    console.error('Core: ошибка обновления кеша табло:', error);
    return res.status(500).json({ error: 'Не удалось обновить кеш табло' });
  }
});

export default router;