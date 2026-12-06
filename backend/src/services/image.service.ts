import sharp from 'sharp';
import jsQR from 'jsqr';
import path from 'path';
import prisma from '../config/database';
import { getIO } from '../config/socket';

export async function processImage(imageId: string, filePath: string) {
  const io = getIO();
  const thumbnailPath = filePath + '_thumb.jpg';

  // Ошибки чтения изображения не подавляем: BullMQ должен иметь
  // возможность повторить обработку.
  await sharp(filePath)
    .resize(300, 300, { fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 80 })
    .toFile(thumbnailPath);

  const { data, info } = await sharp(filePath)
    .rotate()
    .resize(1000, 1000, {
      fit: 'inside',
      withoutEnlargement: true
    })
    .toColourspace('srgb')
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const pixels = new Uint8ClampedArray(
    data.buffer,
    data.byteOffset,
    data.byteLength
  );

  const code = jsQR(pixels, info.width, info.height);
  const qrData = code?.data ?? null;
  const match = qrData
    ? /^BLANK:(\d{5})$/.exec(qrData.trim())
    : null;
  const blankCode = match?.[1] ?? null;

  if (qrData && !blankCode) {
    console.warn('QR имеет неподдерживаемый формат:', qrData);
  }

  if (!qrData) {
    console.warn('QR-код не распознан:', imageId);
  }

  const result = await prisma.$transaction(async (tx) => {
    let submissionId: string | undefined;
    let newSubmission: {
      id: string;
      task: unknown;
      team: unknown;
    } | null = null;

    if (blankCode) {
      // Проверяем существующую заявку прежде, чем создавать новую.
      // Это делает повторную обработку одного imageId идемпотентной.
      const existing = await tx.submission.findUnique({
        where: { imageId },
        include: { task: true, team: true }
      });

      if (existing) {
        submissionId = existing.id;
      } else {
        const blank = await tx.printedBlank.findUnique({
          where: { code: blankCode },
          include: { task: true, team: true }
        });

        if (blank) {
          const created = await tx.submission.create({
            data: {
              taskId: blank.taskId,
              teamId: blank.teamId,
              multiplier: blank.multiplier,
              status: 'PENDING_REVIEW',
              imageId
            },
            include: { task: true, team: true }
          });

          submissionId = created.id;
          newSubmission = {
            id: created.id,
            task: created.task,
            team: created.team
          };

          console.log(
            `QR распознан: ${blank.code}, задача ${blank.task.code ?? blank.taskId}, команда ${blank.team.name}, ×${blank.multiplier}`
          );
        } else {
          console.warn(`QR-код не найден в базе: ${blankCode}`);
        }
      }
    }

    const status = submissionId ? 'READY' : 'NEEDS_RESCAN';

    // Обновление статуса и создание заявки входят в одну транзакцию.
    // Если любое действие завершится ошибкой, транзакция откатится.
    await tx.blankImage.update({
      where: { id: imageId },
      data: {
        status,
        thumbnailPath: path.basename(thumbnailPath),
        qrData
      }
    });

    return { status, submissionId, newSubmission };
  });

  // События отправляем только после успешного коммита.
  if (result.newSubmission) {
    io.emit('new_submission', result.newSubmission);
  }

  io.emit('image_processed', {
    imageId,
    status: result.status.toLowerCase(),
    submissionId: result.submissionId,
    qrData
  });
}
