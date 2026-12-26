import sharp from 'sharp';
import jsQR from 'jsqr';
import path from 'path';
import { getIO } from '../config/socket';

const coreUrl = (process.env.CORE_SERVICE_URL ?? 'http://localhost:3003').replace(/\/$/, '');
const internalSecret = process.env.INTERNAL_SERVICE_SECRET ?? '';

async function reportToCore(imageId: string, payload: {
  status: 'READY' | 'NEEDS_RESCAN' | 'FAILED';
  thumbnailPath?: string | null;
  qrData?: string | null;
  blankCode?: string | null;
}) {
  if (!internalSecret) throw new Error('INTERNAL_SERVICE_SECRET не задан в backend/.env');
  
  const response = await fetch(`${coreUrl}/api/internal/images/${encodeURIComponent(imageId)}/processed`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-internal-service-secret': internalSecret,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(5000),
  });

  // 🚀 СПЕЦИАЛЬНАЯ ОБРАБОТКА ДУБЛИКАТА: не считаем это ошибкой
  if (response.status === 409) {
    console.warn(`⚠️ Дубликат для imageId=${imageId}. Завершаем задачу без повторных попыток.`);
    return { imageId, status: 'duplicate', submissionId: null };
  }

  if (!response.ok) {
    const details = await response.text().catch(() => '');
    throw new Error(`Core не сохранил результат обработки (HTTP ${response.status}): ${details}`);
  }
  
  return response.json() as Promise<{ imageId: string; status: string; submissionId: string | null }>;
}

export async function processImage(imageId: string, filePath: string) {
  const thumbnailPath = `${filePath}_thumb.jpg`;

  // Ошибка файловой обработки или временная ошибка Core должна попасть в BullMQ,
  // чтобы очередь выполнила повторную попытку, а не отметила задачу успешной.
  await sharp(filePath)
    .resize(300, 300, { fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 80 })
    .toFile(thumbnailPath);

  const { data, info } = await sharp(filePath)
    .rotate()
    .resize(1000, 1000, { fit: 'inside', withoutEnlargement: true })
    .toColourspace('srgb')
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const pixels = new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength);
  const code = jsQR(pixels, info.width, info.height);
  const qrData = code?.data?.trim() ?? null;
  const match = qrData ? /^BLANK:(\d{5})$/.exec(qrData) : null;
  const result = await reportToCore(imageId, {
    status: match ? 'READY' : 'NEEDS_RESCAN',
    thumbnailPath: path.basename(thumbnailPath),
    qrData,
    blankCode: match?.[1] ?? null,
  });

  console.log(`Изображение ${imageId} обработано: ${result.status}; submission=${result.submissionId ?? 'нет'}`);
  return result;
}

export async function markImageFailed(imageId: string): Promise<void> {
  await reportToCore(imageId, { status: 'FAILED' });
}
