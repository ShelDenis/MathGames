
import { Queue } from 'bullmq';
import IORedis from 'ioredis';

const connection = new IORedis(
  process.env.REDIS_URL ?? 'redis://localhost:6379',
  { maxRetriesPerRequest: null, lazyConnect: true }
);

export const imageQueue = new Queue('image-processing', {
  connection,
  defaultJobOptions: {
    attempts: 3,
    backoff: { type: 'exponential', delay: 2000 },
    removeOnComplete: { count: 1000 },
    removeOnFail: { count: 5000 }
  }
});

export async function enqueueImage(data: {
  imageId: string;
  filePath: string;
  uploadedById: string;
}) {
  // jobId = imageId. BullMQ молча игнорирует add, пока в очереди есть
  // старое задание с тем же jobId — в том числе FAILED. Из-за этого повтор
  // после исчерпания попыток не выполнялся, а изображение оставалось
  // в PROCESSING навсегда. Учитываем состояние существующей задачи:
  // failed/completed — удаляем и добавляем свежую (данные актуальны,
  // попытки сбрасываются); waiting/active/delayed — уже идёт, дедупликация.
  const jobId = data.imageId;
  const existing = await imageQueue.getJob(jobId);
  if (existing) {
    const state = await existing.getState();
    if (state === 'failed' || state === 'completed') {
      await existing.remove();
    } else {
      return;
    }
  }
  await imageQueue.add(
    'process-image',
    {
      ...data,
      receivedAt: new Date().toISOString()
    },
    { jobId }
  );
}
