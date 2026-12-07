import 'dotenv/config';
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

async function main() {
  const existingTeams = await prisma.$queryRaw<Array<{ teams: string | null }>>`
    SELECT to_regclass('public.teams')::text AS teams
  `;
  if (!existingTeams[0]?.teams) {
    console.log('Существующая таблица teams не найдена: перенос старых участников не требуется.');
    return;
  }

  // Create the target table first so the old Core users.teamId assignments can be copied
  // before `prisma db push` removes the duplicated User model/table.
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS "team_members" (
      "id" TEXT NOT NULL,
      "teamId" TEXT NOT NULL,
      "userId" TEXT NOT NULL,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT "team_members_pkey" PRIMARY KEY ("id"),
      CONSTRAINT "team_members_teamId_fkey"
        FOREIGN KEY ("teamId") REFERENCES "teams"("id")
        ON DELETE CASCADE ON UPDATE CASCADE
    )
  `);
  await prisma.$executeRawUnsafe(`
    CREATE UNIQUE INDEX IF NOT EXISTS "team_members_teamId_userId_key"
    ON "team_members"("teamId", "userId")
  `);
  await prisma.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "team_members_userId_idx"
    ON "team_members"("userId")
  `);

  await prisma.$executeRawUnsafe(`
    DO $$
    BEGIN
      IF to_regclass('public.users') IS NOT NULL
         AND EXISTS (
           SELECT 1 FROM information_schema.columns
           WHERE table_schema = 'public'
             AND table_name = 'users'
             AND column_name = 'teamId'
         ) THEN
        EXECUTE '
          INSERT INTO "team_members" ("id", "teamId", "userId", "createdAt")
          SELECT gen_random_uuid()::text, "teamId", "id", "createdAt"
          FROM "users"
          WHERE "teamId" IS NOT NULL
          ON CONFLICT ("teamId", "userId") DO NOTHING
        ';
      END IF;
    END $$;
  `);

  console.log('Проверка/перенос членства команд завершены.');
}

main()
  .catch((error) => {
    console.error('Не удалось перенести членство команд:', error);
    process.exitCode = 1;
  })
  .finally(async () => prisma.$disconnect());
