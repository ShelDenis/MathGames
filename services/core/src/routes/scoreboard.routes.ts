import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import { createSnapshotCache } from '../services/scoreboard-version';
import { fetchScoreboardSubmissions } from '../services/scoreboard-query';

const router = Router();

// TTL локального снимка: 30 секунд. Сам по себе TTL больше не является
// источником согласованности между репликами — перед выдачей прогретого
// снимка версия всегда сверяется с общей версией в БД (см. fresh()).
const CACHE_TTL = 30000;

const snapshots = createSnapshotCache(CACHE_TTL);

// Совместимый API инвалидации: другие роуты вызывают её после записи оценки
// или решения апелляции. Локальная очистка — лишь оптимизация; корректность
// для всех реплик обеспечивает инкремент общей версии в той же транзакции.
export function invalidateScoreboardCache(tournamentId: string) {
  if (tournamentId) {
    snapshots.cache.delete(tournamentId);
    console.log(`🗑️ Локальный кеш табло турнира ${tournamentId} сброшен (общая версия обновлена в БД)`);
  }
}

/**
 * Push-инвалидация по сигналу Gateway (external-signal). Вызывается из
 * internal-роута на КАЖДОЙ реплике Core сразу после события scoreboard_updated /
 * appeal_resolved: реплика сбрасывает устаревший снимок и прогревает новый.
 * Если несколько сигналов пришли одновременно, повторные расчёты одной версии
 * объединяются (single-flight внутри createSnapshotCache).
 */
export async function refreshScoreboardOnSignal(tournamentId?: string | null) {
  if (!tournamentId) return;
  await snapshots.refreshOnSignal(tournamentId, (tx) => fetchScoreboardSubmissions(tournamentId, tx));
}

// GET /api/scoreboard?tournamentId=xxx
router.get('/', async (req: Request, res: Response) => {
  try {
    const tournamentId = req.query.tournamentId as string;

    // ОБЯЗАТЕЛЬНАЯ фильтрация по турниру
    if (!tournamentId) {
      return res.status(400).json({ 
        error: 'Не указан tournamentId. Используйте ?tournamentId=xxx' 
      });
    }

    // Кеш актуален только если локальный снимок снят на текущей ОБЩЕЙ версии.
    // Прогретый снимок другой реплики после чужой записи — промах, данные
    // переснимаются; устаревший ответ клиент не получит никогда.
    const { snapshot, wasHit } = await snapshots.fresh(tournamentId, (tx) =>
      fetchScoreboardSubmissions(tournamentId, tx),
    );
    const etag = computeEtag(snapshot.data);

    if (wasHit) {
      const ifNoneMatch = req.headers['if-none-match'];

      if (ifNoneMatch === etag) {
        console.log(`♻️ Табло турнира ${tournamentId}: 304 Not Modified (кеш)`);
        // ETag клиента устарел после инвалидации снимка — сбрасываем,
        // чтобы следующий запрос вернул актуальный снимок табло.
        res.removeHeader('ETag');
        return res.status(304).end();
      }

      console.log(`📦 Табло турнира ${tournamentId}: HIT из кеша (${snapshot.data.length} записей)`);
      res.set({
        'ETag': etag,
        'Cache-Control': 'public, max-age=30',
        'X-Cache': 'HIT',
      });
      return res.json(snapshot.data);
    }

    console.log(`🔄 Табло турнира ${tournamentId}: MISS, запрос к БД (версия ${snapshot.version})`);

    // Проверяем If-None-Match
    const ifNoneMatch = req.headers['if-none-match'];
    if (ifNoneMatch === etag) {
      console.log(`♻️ Табло турнира ${tournamentId}: 304 Not Modified (ETag)`);
      return res.status(304).end();
    }

    console.log(`✅ Табло турнира ${tournamentId}: ${snapshot.data.length} записей, кеш обновлён`);

    res.set({
      'ETag': etag,
      'Cache-Control': 'public, max-age=30',
      'X-Cache': 'MISS',
    });

    res.json(snapshot.data);
  } catch (error) {
    console.error('Ошибка загрузки табло:', error);
    res.status(500).json({ error: 'Ошибка загрузки табло' });
  }
});

function computeEtag(data: unknown[]): string {
  const payload = JSON.stringify(data);
  return `"${crypto.createHash('md5').update(payload).digest('hex')}"`;
}

export default router;
