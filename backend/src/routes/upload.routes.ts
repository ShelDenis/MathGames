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

    // Стабильный ключ запроса загрузки привязан к владельцу и к отпечатку
    // СОДЕРЖИМОГО файла (sha256 байт), а не к имени и размеру: два разных
    // файла с одинаковым именем и размером — разные загрузки, а не повтор.
    // Клиентский x-upload-request-id остаётся допустимым, но Core сверяет
    // владельца и отпечаток и вернёт 409, если ключ занят другим файлом.
    const clientRequestId = typeof req.header('x-upload-request-id') === 'string'
      ? String(req.header('x-upload-request-id')).trim()
      : '';
    const contentHash = await new Promise<string>((resolve, reject) => {
      const hash = crypto.createHash('sha256');
      const stream = fs.createReadStream(req.file!.path);
      stream.on('data', (chunk) => hash.update(chunk));
      stream.on('end', () => resolve(hash.digest('hex')));
      stream.on('error', reject);
    });
    const uploadRequestId = (clientRequestId || `${req.user!.id}:${contentHash}`).slice(0, 191);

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
            contentHash,
          }),
          signal: AbortSignal.timeout(5000),
        });
        if (!registration.ok) {
          registrationError = `Core вернул HTTP ${registration.status}`;
          // 409 — ключ занят другим файлом: повтор бессмысленен, отдаём
          // конфликт клиенту как есть.
          if (registration.status === 409) {
            const details = await registration.json().catch(() => ({})) as { error?: string };
            fs.unlink(req.file.path, () => undefined);
            return res.status(409).json({ error: details.error ?? 'Конфликт ключа загрузки' });
          }
          // Прочие 4xx — повтор бессмысленен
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
    const canonicalFullPath = path.join(uploadDir, canonicalPath);

    // Если Core вернул другой путь, значит это повтор с тем же uploadRequestId.
    // Новую копию удаляем ТОЛЬКО после того, убедились, что канонический
    // оригинал реально лежит на диске: иначе (ответ Core потерян, оригинал
    // удалён) мы потеряли бы обе копии и осталась бы пустая запись.
    if (canonicalPath !== localPath) {
      if (fs.existsSync(canonicalFullPath)) {
        // Оригинал на месте — новая копия лишняя.
        fs.unlink(req.file.path, () => undefined);
      } else {
        // Оригинал потерян — новая копия становится оригиналом.
        fs.renameSync(req.file.path, canonicalFullPath);
        console.warn(`Канонический оригинал ${canonicalPath} отсутствовал, восстановлен из копии повторной загрузки`);
      }
    }

    // Проверяем, что оригинал реально есть на диске (вдруг его удалили).
    if (!fs.existsSync(canonicalFullPath)) {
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