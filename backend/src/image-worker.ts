import express from 'express';
import cors from 'cors';
import http from 'http';
// import dotenv from 'dotenv';
import 'dotenv/config';
import path from 'path';
import fs from 'fs';
import IORedis from 'ioredis';
import { Worker } from 'bullmq';

import { initSocket } from './config/socket';
import { processImage } from './services/image.service';
import { recoverProcessingImages } from './services/image.queue';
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

initSocket(server);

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

void recoverProcessingImages();
const recoveryTimer = setInterval(() => {
  void recoverProcessingImages();
}, 10000);
worker.on('completed', (job) => {
  console.log(`Задача ${job.id} завершена`);
});

worker.on('failed', (job, error) => {
  console.error(`Ошибка задачи ${job?.id}:`, error.message);
});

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
