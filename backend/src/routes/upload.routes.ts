import { Router, Request, Response } from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { authMiddleware, requireRole, AuthRequest } from '../auth/auth';
import { enqueueImage } from '../services/image.queue';

const router = Router();

// Настройка multer
const uploadDir = path.join(__dirname, '../../uploads');
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, uploadDir);
  },
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
    cb(null, uniqueSuffix + path.extname(file.originalname));
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024 }, // 10 MB
  fileFilter: (req, file, cb) => {
    const allowedTypes = /jpeg|jpg|png|heic/;
    const extname = allowedTypes.test(path.extname(file.originalname).toLowerCase());
    const mimetype = allowedTypes.test(file.mimetype);
    if (extname && mimetype) {
      return cb(null, true);
    }
    cb(new Error('Только изображения (jpeg, jpg, png, heic)'));
  }
});

// POST /api/upload
router.post('/', authMiddleware, requireRole('REPRESENTATIVE', 'ADMIN'), upload.single('image'), async (req: AuthRequest, res: Response) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'Файл не загружен' });
    }

    const coreUrl = (process.env.CORE_SERVICE_URL ?? 'http://localhost:3003').replace(/\/$/, '');
    const internalSecret = process.env.INTERNAL_SERVICE_SECRET ?? '';
    if (!internalSecret) {
      fs.unlink(req.file.path, () => undefined);
      return res.status(503).json({ error: 'Не настроен ключ взаимодействия с Core Service' });
    }

    // Стабильный ключ запроса загрузки. Клиент может прислать свой
    // (заголовок x-upload-request-id — повтор после потери ответа), иначе
    // ключ выводится из имени файла, размера и пользователя: повтор той же
    // фотографии от того же представителя даёт тот же ключ, поэтому повтор
    // не создаёт второе фото и второе решение.
    const clientRequestId = typeof req.header('x-upload-request-id') === 'string'
      ? String(req.header('x-upload-request-id')).trim()
      : '';
    const fileHash = crypto
      .createHash('sha256')
      .update(`${req.file.originalname}:${req.file.size}`)
      .digest('hex');
    const uploadRequestId = (clientRequestId || `${req.user!.id}:${fileHash}`).slice(0, 191);

    // Запись BlankImage создаёт Core через внутренний API. Worker не подключается
    // к БД Core и не имеет Prisma-модели Submission.
    // [112] Core возвращает канонический filePath сохранённого оригинала.
    // Worker обязан использовать именно его для очереди, а свой локальный файл
    // удалить, если пути разошлись (повтор с тем же uploadRequestId).
    let blankImage: { id: string; filePath: string; status: string } | null = null;
    let registrationError = '';
    // До трёх попыток: если ответ потерян (таймаут/разрыв), повтор с тем же
    // uploadRequestId вернёт уже созданную запись вместо новой.
    for (let attempt = 1; attempt <= 3 && !blankImage; attempt++) {
      try {
        const registration = await fetch(`${coreUrl}/api/internal/images`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-internal-service-secret': internalSecret,
          },
          body: JSON.stringify({
            filePath: req.file.filename,
            uploadedBy: req.user!.id,
            uploadRequestId,
          }),
          signal: AbortSignal.timeout(5000),
        });
        if (!registration.ok) {
          registrationError = `Core вернул HTTP ${registration.status}`;
          // 4xx — системная ошибка, повтор бессмысленен
          if (registration.status < 500) break;
          continue;
        }
        blankImage = await registration.json() as { id: string; filePath: string; status: string };
      } catch (err: any) {
        registrationError = err?.message ?? String(err);
      }
    }

    if (!blankImage) {
      fs.unlink(req.file.path, () => undefined);
      console.error('Не удалось зарегистрировать изображение в Core:', registrationError);
      return res.status(503).json({ error: 'Core Service не смог зарегистрировать изображение' });
    }

    // [112] Канонический путь от Core — именно он должен попасть в очередь.
    const canonicalPath = blankImage.filePath;
    const localPath = path.basename(req.file.path);

    // Если Core вернул другой путь, значит это повтор с тем же uploadRequestId:
    // оригинал уже лежит под каноническим именем, наш новый файл — лишний.
    if (canonicalPath !== localPath) {
      fs.unlink(req.file.path, () => undefined);
    }

    // Проверяем, что оригинал реально есть на диске (вдруг его удалили).
    const canonicalFullPath = path.join(uploadDir, canonicalPath);
    if (!fs.existsSync(canonicalFullPath)) {
      // Оригинал потерян — фиксируем ошибку, свой файл уже удалили выше.
      // Если canonicalPath === localPath, файл должен был существовать.
      return res.status(503).json({ error: 'Оригинал изображения не найден на диске' });
    }

    try {
      await enqueueImage({
        imageId: blankImage.id,
        filePath: canonicalFullPath, // ← канонический путь, не req.file.path
        uploadedById: req.user!.id,
      });
    } catch (queueError) {
      console.error('Не удалось добавить изображение в очередь:', queueError);
      // Постановку задания НЕ откатываем отметкой FAILED: между записью фото
      // в Core и заданием в Redis возможен сбой процесса. Запись остаётся в
      // PROCESSING, и worker восстанавливает её сам: recoverStuckImages при
      // старте (и периодически) перезаводит зависшие изображения в очередь по
      // тому же imageId — BullMQ дедуплицирует задание, повторное распознавание
      // не создаёт второе решение (Submission идемпотентен по imageId).
      return res.status(503).json({ error: 'Очередь обработки изображений недоступна, попробуйте позже' });
    }

    return res.json({
      success: true,
      imageId: blankImage.id,
      message: 'Изображение добавлено в очередь обработки',
    });

  } catch (error) {
    console.error('Ошибка загрузки:', error);
    res.status(500).json({ error: 'Ошибка загрузки файла' });
  }
});

export default router;