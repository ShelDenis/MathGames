
import { Queue } from 'bullmq';
import path from 'path';
import prisma from '../config/database';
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
  await imageQueue.add(
    'process-image',
    {
      ...data,
      receivedAt: new Date().toISOString()
    },
    { jobId: data.imageId }
  );
}


export async function recoverProcessingImages() {
  const images = await prisma.blankImage.findMany({
    where: { status: 'PROCESSING' },
    select: { id: true, filePath: true, uploadedBy: true }
  });

  for (const image of images) {
    try {
      const job = await imageQueue.getJob(image.id);

      if (job) {
        const state = await job.getState();

        if (['waiting', 'active', 'delayed', 'waiting-children', 'prioritized'].includes(state)) {
          continue;
        }

        if (state === 'failed' && job.attemptsMade >= (job.opts.attempts ?? 1)) {
          await prisma.blankImage.update({
            where: { id: image.id },
            data: { status: 'FAILED' }
          });
          continue;
        }

        await job.remove();
      }

      await enqueueImage({
        imageId: image.id,
        filePath: path.join(__dirname, '../../uploads', image.filePath),
        uploadedById: image.uploadedBy
      });
    } catch (error) {
      console.error(`Не удалось восстановить изображение ${image.id}:`, error);
    }
  }
}