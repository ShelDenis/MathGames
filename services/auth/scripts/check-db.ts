import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

async function check() {
  try {
    const result = await prisma.$queryRaw<Array<{ database: string }>>`
      SELECT current_database() AS database
    `;

    if (result[0]?.database !== 'mathgames_auth') {
      console.error('❌ Auth Service подключён не к базе mathgames_auth.');
      console.error(`   Сейчас: ${result[0]?.database ?? 'неизвестно'}`);
      console.error('   Проверьте DATABASE_URL в services/auth/.env');
      process.exit(1);
    }

    console.log('✅ Auth Service подключён к базе mathgames_auth');
  } catch (error) {
    console.error('❌ Не удалось подключиться к базе Auth:', error);
    process.exit(1);
  } finally {
    await prisma.$disconnect();
  }
}

check();
