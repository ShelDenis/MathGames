import prisma from '../config/database';
import type { Prisma } from '@prisma/client';

/**
 * Единый запрос снимка табло. Используется и HTTP-роутом GET /api/scoreboard,
 * и обработчиком событий Gateway — чтобы инвалидация по external-signal не
 * порождала отдельную (расходящуюся) версию выборки.
 *
 * `client` позволяет прочитать данные внутри той же транзакции, в которой
 * читается версия табло (согласованный снимок БД); по умолчанию — обычный клиент.
 */
export async function fetchScoreboardSubmissions(
  tournamentId: string,
  client: Prisma.TransactionClient = prisma,
) {
  return client.submission.findMany({
    where: {
      // Ограничение по турниру через связь task -> tournament
      task: { tournamentId },
      // Только проверенные работы
      status: { in: ['SCORED', 'APPEALED', 'RESOLVED'] },
    },
    include: { task: true, team: true, appeal: true },
    orderBy: { createdAt: 'desc' },
  });
}
