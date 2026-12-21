import { Prisma } from '@prisma/client';
import prisma from '../config/database';

/**
 * Общая для всех реплик Core версия снимков табло (P2).
 *
 * Локальный in-memory кеш реплики сам по себе не видит записи других реплик:
 * инвалидация в процессе, выставившем оценку, оставляла прогретый снимок другой
 * реплики актуальным до истечения TTL (до 30 секунд). Поэтому версия хранится
 * в PostgreSQL и инкрементируется внутри той же транзакции, что пишет оценку
 * или решение апелляции. Реплика-читатель перед выдачей снятого по TTL кеша
 * сверяет его версию с версией из БД: устаревший снимок не отдаётся никогда.
 */

const NO_TOURNAMENT_KEY = '__no_tournament__';

export interface CachedSnapshot {
  version: bigint;
  data: any[];
}

export type CacheEntry = CachedSnapshot | Promise<CachedSnapshot>;

interface InflightEntry {
  promise: Promise<CachedSnapshot>;
  settledAt: number;
}

const STALE_INFLIGHT_MS = 10_000;

/**
 * Кеш-механика, общая для GET-роута scoreboard и для обработчика событий
 * Gateway: снимки по версии, однопоточный пересчёт (single-flight) и
 * «объединение повторных расчётов одной версии» при одновременном промахе.
 */
export function createSnapshotCache(ttlMs: number) {
  // tournamentId -> снимок (или незавершённый расчёт) + версия, на которой он снят
  const cache = new Map<string, CacheEntry>();
  // tournamentId -> незавершённый расчёт: все промахи одной версии ждут его
  const inflight = new Map<string, InflightEntry>();

  const peekSettled = (tournamentId: string): CachedSnapshot | undefined => {
    const entry = cache.get(tournamentId);
    return entry && !(entry instanceof Promise) ? entry : undefined;
  };

  const getOrCompute = async (
    key: string,
    compute: () => Promise<any[]>,
  ): Promise<CachedSnapshot> => {
    const now = Date.now();

    // Повторные промахи одной и той же версии не плодят параллельные
    // одинаковые запросы к БД — все ждут один расчёт (single-flight).
    const running = inflight.get(key);
    if (running) {
      const fresh = now - running.settledAt < STALE_INFLIGHT_MS;
      if (fresh) return running.promise;
      inflight.delete(key);
    }

    const promise = (async (): Promise<CachedSnapshot> => {
      const [versionRow, data] = await Promise.all([
        prisma.scoreboardVersion.findUnique({ where: { tournamentId: key } }),
        compute(),
      ]);
      return { version: versionRow?.version ?? 0n, data };
    })();

    inflight.set(key, { promise, settledAt: now });
    try {
      const snapshot = await promise;
      cache.set(key, snapshot);
      return snapshot;
    } finally {
      const current = inflight.get(key);
      if (current?.promise === promise) {
        inflight.set(key, { promise, settledAt: Date.now() });
      }
    }
  };

  return {
    cache,

    /** Аккуратная запись снимка в обход single-flight (для пуша из Gateway). */
    set(tournamentId: string, snapshot: CachedSnapshot) {
      cache.set(tournamentId, snapshot);
    },

    /**
     * Возвращает актуальный снимок турнира. Если локальный кеш прогрет, но
     * снят со старой версией (запись сделал другой экземпляр Core), снимок
     * пересчитывается — клиент никогда не получит устаревшие баллы.
     */
    async fresh(
      tournamentId: string,
      compute: () => Promise<any[]>,
    ): Promise<{ snapshot: CachedSnapshot; wasHit: boolean }> {
      const dbVersion = await readSharedVersion(tournamentId);

      const cached = peekSettled(tournamentId);
      const isHit =
        !!cached &&
        cached.version === dbVersion &&
        Date.now() - (cacheTimestamps.get(tournamentId) ?? 0) < ttlMs;

      if (isHit) return { snapshot: cached!, wasHit: true };

      const snapshot = await getOrCompute(tournamentId, compute);
      cacheTimestamps.set(tournamentId, Date.now());
      // Если пока длился расчёт версия снова изменилась, следующий запрос
      // увидит промах и переснимет данные.
      if (snapshot.version !== dbVersion) {
        cacheTimestamps.set(tournamentId, 0);
      }
      return { snapshot, wasHit: false };
    },

    /**
     * Обновление локального кеша по external-signal от Gateway
     * (push-инвалидация вместо ожидания TTL). Снимок, соответствующий уже
     * известной общей версии, не пересчитывается.
     */
    async refreshOnSignal(tournamentId: string, compute: () => Promise<any[]>) {
      const dbVersion = await readSharedVersion(tournamentId);
      const cached = peekSettled(tournamentId);
      if (cached && cached.version >= dbVersion) {
        cacheTimestamps.set(tournamentId, Date.now());
        return;
      }
      const snapshot = await getOrCompute(tournamentId, compute);
      cacheTimestamps.set(tournamentId, Date.now());
      if (snapshot.version !== dbVersion) {
        cacheTimestamps.set(tournamentId, 0);
      }
    },
  };
}

// Отдельно от снимка храним момент, когда он был снят (для проверки TTL).
const cacheTimestamps = new Map<string, number>();

/** Полная очистка локального кеша (используется совместимым invalidate-API). */
export function clearSnapshotCache(cache: Map<string, CacheEntry>, tournamentId?: string) {
  if (tournamentId) {
    cache.delete(tournamentId);
    cacheTimestamps.delete(tournamentId);
  }
}

/** Читает общую версию табло из БД (0, если турнир ещё никто не оценивал). */
export async function readSharedVersion(tournamentId: string): Promise<bigint> {
  const row = await prisma.scoreboardVersion.findUnique({
    where: { tournamentId },
    select: { version: true },
  });
  return row?.version ?? 0n;
}

/**
 * Инкремент общей версии внутри транзакции бизнес-операции.
 * Вызывается строго ДО записей, меняющих табло, чтобы читающая сторона,
 * увидев новую версию, гарантированно видела и новые данные.
 */
export async function bumpScoreboardVersion(
  tx: Prisma.TransactionClient,
  tournamentId: string | null | undefined,
): Promise<void> {
  const key = tournamentId ?? NO_TOURNAMENT_KEY;
  await tx.$executeRaw`
    INSERT INTO "scoreboard_versions" ("tournamentId", "version", "updatedAt")
    VALUES (${key}, 1, NOW())
    ON CONFLICT ("tournamentId")
    DO UPDATE SET "version" = "scoreboard_versions"."version" + 1, "updatedAt" = NOW()
  `;
}
