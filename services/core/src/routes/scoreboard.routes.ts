import { Router, Request, Response } from 'express';
import prisma from '../config/database';
import crypto from 'crypto';

const router = Router();

// 🚀 In-memory кеш: tournamentId -> { etag, data, timestamp }
const scoreboardCache = new Map<string, {
  etag: string;
  data: any[];
  timestamp: number;
}>();

// TTL кеша: 30 секунд
const CACHE_TTL = 30000;

// 🚀 Функция инвалидации кеша (вызывается из других роутов)
export function invalidateScoreboardCache(tournamentId: string) {
  if (tournamentId) {
    scoreboardCache.delete(tournamentId);
    console.log(`🗑️ Кеш табло турнира ${tournamentId} инвалидирован`);
  }
}

// GET /api/scoreboard?tournamentId=xxx
router.get('/', async (req: Request, res: Response) => {
  try {
    const tournamentId = req.query.tournamentId as string;

    // 🚨 ОБЯЗАТЕЛЬНАЯ фильтрация по турниру
    if (!tournamentId) {
      return res.status(400).json({ 
        error: 'Не указан tournamentId. Используйте ?tournamentId=xxx' 
      });
    }

    // Проверяем кеш
    const cached = scoreboardCache.get(tournamentId);
    const now = Date.now();

    if (cached && (now - cached.timestamp) < CACHE_TTL) {
      // Кеш актуален — проверяем ETag
      const ifNoneMatch = req.headers['if-none-match'];
      
      if (ifNoneMatch === cached.etag) {
        console.log(`♻️ Табло турнира ${tournamentId}: 304 Not Modified (кеш)`);
        // ETag клиента устарел после инвалидации снимка — сбрасываем,
        // чтобы следующий запрос вернул актуальный снимок табло.
        res.removeHeader('ETag');
        return res.status(304).end();
      }

      console.log(`📦 Табло турнира ${tournamentId}: HIT из кеша (${cached.data.length} записей)`);
      res.set({
        'ETag': cached.etag,
        'Cache-Control': 'public, max-age=30',
        'X-Cache': 'HIT',
      });
      return res.json(cached.data);
    }

    // 🚀 ОПТИМИЗИРОВАННЫЙ ЗАПРОС: только для конкретного турнира
    console.log(`🔄 Табло турнира ${tournamentId}: MISS, запрос к БД`);
    
    const submissions = await prisma.submission.findMany({
      where: {
        // ✅ ОГРАНИЧЕНИЕ ПО ТУРНИРУ через связь task -> tournament
        task: {
          tournamentId: tournamentId
        },
        // Только проверенные работы
        status: {
          in: ['SCORED', 'APPEALED', 'RESOLVED']
        }
      },
      include: {
        task: true,
        team: true,
        appeal: true,
      },
      orderBy: {
        createdAt: 'desc'
      }
    });

    // Генерируем ETag от содержимого
    const payload = JSON.stringify(submissions);
    const etag = `"${crypto.createHash('md5').update(payload).digest('hex')}"`;

    // Проверяем If-None-Match
    const ifNoneMatch = req.headers['if-none-match'];
    if (ifNoneMatch === etag) {
      console.log(`♻️ Табло турнира ${tournamentId}: 304 Not Modified (ETag)`);
      return res.status(304).end();
    }

    // Сохраняем в кеш
    scoreboardCache.set(tournamentId, {
      etag,
      data: submissions,
      timestamp: now
    });

    console.log(`✅ Табло турнира ${tournamentId}: ${submissions.length} записей, кеш обновлён`);

    res.set({
      'ETag': etag,
      'Cache-Control': 'public, max-age=30',
      'X-Cache': 'MISS',
    });

    res.json(submissions);
  } catch (error) {
    console.error('Ошибка загрузки табло:', error);
    res.status(500).json({ error: 'Ошибка загрузки табло' });
  }
});

export default router;