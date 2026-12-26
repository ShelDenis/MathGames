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

/**
 * Кеш-механика, общая для GET-роута scoreboard и для обработчика событий
 * Gateway: снимки по версии, однопоточный пересчёт (single-flight) и
 * «объединение повторных расчётов одной версии» при одновременном промахе.
 *
 * Незавершённые расчёты объединяются по паре «турнир, версия»: расчёт, снятый
 * со старой версии, не обслуживает запросы актуальной версии. Завершённый
 * расчёт удаляется из inflight и повторно не возвращается.
 */
export function createSnapshotCache(ttlMs: number) {
  // tournamentId -> снимок (или незавершённый расчёт) + версия, на которой он снят
  const cache = new Map<string, CacheEntry>();
  // «tournamentId@версия» -> незавершённый расчёт именно этой версии
  const inflight = new Map<string, Promise<CachedSnapshot>>();

  const peekSettled = (tournamentId: string): CachedSnapshot | undefined => {
    const entry = cache.get(tournamentId);
    return entry && !(entry instanceof Promise) ? entry : undefined;
  };

  const getOrCompute = async (
    tournamentId: string,
    expectedVersion: bigint,
    compute: (tx: Prisma.TransactionClient) => Promise<any[]>,
  ): Promise<CachedSnapshot> => {
    // Повторные промахи одной и той же версии не плодят параллельные
    // одинаковые запросы к БД — все ждут один расчёт (single-flight).
    // Расчёт другой версии не может обслуживать этот запрос.
    const key = `${tournamentId}@${expectedVersion}`;
    const running = inflight.get(key);
    if (running) return running;

    const promise = (async (): Promise<CachedSnapshot> => {
      // Версия и данные читаются в одной транзакции REPEATABLE READ — из
      // согласованного снимка БД: версия соответствует ровно этим данным, а
      // не записи, закоммиченной между двумя независимыми чтениями.
      return prisma.$transaction(
        async (tx) => {
          const versionRow = await tx.scoreboardVersion.findUnique({
            where: { tournamentId },
          });
          const data = await compute(tx);
          return { version: versionRow?.version ?? 0n, data };
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
      );
    })();

    inflight.set(key, promise);
    try {
      const snapshot = await promise;
      // Более старый снимок не затирает более свежий (гонка двух версий).
      const prev = peekSettled(tournamentId);
      if (!prev || prev.version <= snapshot.version) {
        cache.set(tournamentId, snapshot);
      }
      return snapshot;
    } finally {
      // Завершённый расчёт удаляется из inflight: повторно он больше не
      // выдаётся — следующий промах снимет уже актуальную версию.
      const current = inflight.get(key);
      if (current === promise) inflight.delete(key);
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
      compute: (tx: Prisma.TransactionClient) => Promise<any[]>,
    ): Promise<{ snapshot: CachedSnapshot; wasHit: boolean }> {
      const dbVersion = await readSharedVersion(tournamentId);

      const cached = peekSettled(tournamentId);
      const isHit =
        !!cached &&
        cached.version === dbVersion &&
        Date.now() - (cacheTimestamps.get(tournamentId) ?? 0) < ttlMs;

      if (isHit) return { snapshot: cached!, wasHit: true };

      // Расчёт объединяется по паре «турнир, версия»: снимок выдаётся для
      // версии, актуальной на момент запроса, — старый расчёт не переиспользуется.
      const snapshot = await getOrCompute(tournamentId, dbVersion, compute);
      // Кеш греется, только если снимок не старше запрошенной версии.
      // Если во время расчёта версия ушла вперёд, снимок снят со свежей
      // версии — его можно отдавать; запрос со ещё более свежей версии
      // при следующем обращении переснимет данные.
      cacheTimestamps.set(
        tournamentId,
        snapshot.version >= dbVersion ? Date.now() : 0,
      );
      return { snapshot, wasHit: false };
    },

    /**
     * Обновление локального кеша по external-signal от Gateway
     * (push-инвалидация вместо ожидания TTL). Снимок, соответствующий уже
     * известной общей версии, не пересчитывается.
     */
    async refreshOnSignal(tournamentId: string, compute: (tx: Prisma.TransactionClient) => Promise<any[]>) {
      const dbVersion = await readSharedVersion(tournamentId);
      const cached = peekSettled(tournamentId);
      if (cached && cached.version >= dbVersion) {
        cacheTimestamps.set(tournamentId, Date.now());
        return;
      }
      const snapshot = await getOrCompute(tournamentId, dbVersion, compute);
      cacheTimestamps.set(
        tournamentId,
        snapshot.version >= dbVersion ? Date.now() : 0,
      );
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
