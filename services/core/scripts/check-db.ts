import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

async function check() {
  try {
    const result = await prisma.$queryRaw<Array<{ database: string }>>`
      SELECT current_database() AS database
    `;

    if (result[0]?.database !== 'mathgames') {
      console.error('❌ Core Service подключён не к базе mathgames.');
      console.error(`   Сейчас: ${result[0]?.database ?? 'неизвестно'}`);
      console.error('   Проверьте DATABASE_URL в services/core/.env');
      process.exit(1);
    }

    console.log('✅ Core Service подключён к базе mathgames');
  } catch (error) {
    console.error('❌ Не удалось подключиться к базе Core:', error);
    process.exit(1);
  } finally {
    await prisma.$disconnect();
  }
}

check();
