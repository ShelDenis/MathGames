import prisma from '../config/database';

/**
 * Единый запрос снимка табло. Используется и HTTP-роутом GET /api/scoreboard,
 * и обработчиком событий Gateway — чтобы инвалидация по external-signal не
 * порождала отдельную (расходящуюся) версию выборки.
 */
export async function fetchScoreboardSubmissions(tournamentId: string) {
  return prisma.submission.findMany({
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
