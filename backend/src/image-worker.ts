import express from 'express';
import cors from 'cors';
import http from 'http';
// import dotenv from 'dotenv';
import 'dotenv/config';
import path from 'path';
import fs from 'fs';
import IORedis from 'ioredis';
import { Worker } from 'bullmq';

import { markImageFailed, processImage } from './services/image.service';
import { enqueueImage } from './services/image.queue';
import uploadRoutes from './routes/upload.routes';

// dotenv.config();

const WORKER_INSTANCE_ID = process.env.WORKER_INSTANCE_ID || 'default';
const MAX_WORKER_INSTANCES = 1;
const requestedReplicas = parseInt(process.env.WORKER_REPLICAS || '1', 10);

if (isNaN(requestedReplicas) || requestedReplicas > MAX_WORKER_INSTANCES) {
  console.error('❌ ОШИБКА: Image Worker не поддерживает несколько реплик с локальным хранилищем!');
  console.error('   Установите WORKER_REPLICAS=1 в backend/.env');
  console.error('   Или настройте общее хранилище (S3/NFS) для нескольких реплик.');
  process.exit(1);
}

console.log(`✅ Проверка реплик пройдена: запрошено ${requestedReplicas}, максимум ${MAX_WORKER_INSTANCES}`);

const app = express();
const server = http.createServer(app);

app.use(cors());
app.use(express.json());

const uploadDir = path.join(__dirname, '../uploads');

if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

app.use('/uploads', express.static(uploadDir));
app.use('/api/upload', uploadRoutes);

app.get('/api/health', (_req, res) => {
  res.json({
    status: 'ok',
    service: 'image-worker',
    timestamp: new Date().toISOString()
  });
});

const connection = new IORedis(
  process.env.REDIS_URL ?? 'redis://127.0.0.1:6379',
  { maxRetriesPerRequest: null }
);

const worker = new Worker(
  'image-processing',
  async (job) => {
    console.log(`Обрабатываем изображение ${job.data.imageId}`);

    // 🚨 Проверка: файл должен существовать на локальном диске
    if (!fs.existsSync(job.data.filePath)) {
      throw new Error(`Файл не найден: ${job.data.filePath}. Возможно, обработка попала на другую реплику.`);
    }

    await processImage(job.data.imageId, job.data.filePath);

    return { imageId: job.data.imageId, status: 'processed' };
  },
  {
    connection,
    concurrency: Number(process.env.WORKER_CONCURRENCY ?? 5)
  }
);

worker.on('completed', (job) => {
  console.log(`Задача ${job.id} завершена`);
});

worker.on('failed', (job, error) => {
  console.error(`Ошибка задачи ${job?.id}:`, error.message);
  if (job && job.attemptsMade >= Number(job.opts.attempts ?? 1)) {
    void markImageFailed(job.data.imageId).catch((failure) => {
      console.error(`Не удалось отметить изображение ${job.data.imageId} как FAILED:`, failure);
    });
  }
});

// Восстановление после падения между регистрацией изображения в Core и
// постановкой задания в Redis: такие записи остаются в PROCESSING навсегда.
// При старте worker перезаводит их в очередь (если файл на месте) или
// помечает FAILED (если файл потерян).
const coreUrl = (process.env.CORE_SERVICE_URL ?? 'http://localhost:3003').replace(/\/$/, '');
const internalSecret = process.env.INTERNAL_SERVICE_SECRET ?? '';
const stuckMinutes = Math.max(1, Number(process.env.STUCK_IMAGE_MINUTES ?? 5));

async function recoverStuckImages(): Promise<void> {
  if (!internalSecret) {
    console.warn('Восстановление пропущено: INTERNAL_SERVICE_SECRET не задан');
    return;
  }
  const response = await fetch(
    `${coreUrl}/api/internal/images/stuck?olderThanMinutes=${stuckMinutes}`,
    { headers: { 'x-internal-service-secret': internalSecret }, signal: AbortSignal.timeout(5000) },
  );
  if (!response.ok) {
    throw new Error(`Core вернул HTTP ${response.status}`);
  }
  const { images } = (await response.json()) as { images: Array<{ id: string; filePath: string; uploadedBy: string }> };
  for (const image of images) {
    const filePath = path.join(uploadDir, image.filePath);
    if (fs.existsSync(filePath)) {
      // jobId = imageId: enqueueImage сам учитывает состояние существующей
      // задачи — failed/completed перезаводит в очередь, активная не дублируется.
      await enqueueImage({ imageId: image.id, filePath, uploadedById: image.uploadedBy });
      console.log(`Восстановление: изображение ${image.id} перезапущено в обработку`);
    } else {
      await markImageFailed(image.id);
      console.warn(`Восстановление: файл ${image.filePath} не найден, изображение ${image.id} помечено FAILED`);
    }
  }
  if (images.length > 0) {
    console.log(`Восстановление: обработано застрявших изображений: ${images.length}`);
  }
}

recoverStuckImages().catch((error) => {
  console.error('Восстановление застрявших изображений не выполнено:', error.message);
});

// Периодическое восстановление: сбой может произойти между записью фото в Core
// и постановкой задания в Redis не только до старта worker'а. Повторяем проверку
// по таймеру; повторная постановка дедуплицируется BullMQ (jobId = imageId).
const recoveryIntervalMs = Math.max(60_000, Number(process.env.STUCK_IMAGE_SCAN_MS ?? 120_000));
const recoveryTimer = setInterval(() => {
  recoverStuckImages().catch((error) => {
    console.error('Периодическое восстановление не выполнено:', error.message);
  });
}, recoveryIntervalMs);

const PORT = Number(process.env.IMAGE_WORKER_PORT ?? 3004);

server.listen(PORT, () => {
  console.log(`Image Worker запущен: http://localhost:${PORT}`);
});

async function shutdown() {
  clearInterval(recoveryTimer);
  await worker.close();
  await connection.quit();
  server.close(() => process.exit(0));
}

process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
