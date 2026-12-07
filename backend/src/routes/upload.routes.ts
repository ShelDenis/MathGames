import { Router, Request, Response } from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { authMiddleware, requireRole, AuthRequest } from '../auth/auth';
// import { processImage } from '../services/image.service';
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

    // Запись BlankImage создаёт Core через внутренний API. Worker не подключается
    // к БД Core и не имеет Prisma-модели Submission.
    const registration = await fetch(`${coreUrl}/api/internal/images`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-internal-service-secret': internalSecret,
      },
      body: JSON.stringify({ filePath: req.file.filename, uploadedBy: req.user!.id }),
      signal: AbortSignal.timeout(5000),
    });
    if (!registration.ok) {
      fs.unlink(req.file.path, () => undefined);
      return res.status(503).json({ error: 'Core Service не смог зарегистрировать изображение' });
    }
    const blankImage = await registration.json() as { id: string };

    try {
      await enqueueImage({
        imageId: blankImage.id,
        filePath: req.file.path,
        uploadedById: req.user!.id,
      });
    } catch (queueError) {
      console.error('Не удалось добавить изображение в очередь:', queueError);
      await fetch(`${coreUrl}/api/internal/images/${encodeURIComponent(blankImage.id)}/processed`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-internal-service-secret': internalSecret,
        },
        body: JSON.stringify({ status: 'FAILED' }),
        signal: AbortSignal.timeout(2000),
      }).catch(() => undefined);
      return res.status(503).json({ error: 'Очередь обработки изображений недоступна' });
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