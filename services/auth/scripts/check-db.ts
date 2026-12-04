import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

async function check() {
  try {
    // Пытаемся найти таблицу tournaments — её НЕ должно быть в базе Auth
    const result = await prisma.$queryRaw`
      SELECT EXISTS (
        SELECT FROM information_schema.tables 
        WHERE table_name = 'tournaments'
      ) as exists;
    ` as any[];

    if (result[0]?.exists) {
      console.error('❌ ОШИБКА: Auth Service подключён к базе Core!');
      console.error('   Проверьте DATABASE_URL в services/auth/.env');
      console.error('   Должно быть: .../mathgames_auth');
      process.exit(1);
    }

    console.log('✅ Auth Service подключён к правильной базе');
  } catch (e) {
    console.error('❌ Не удалось подключиться к базе:', e);
    process.exit(1);
  } finally {
    await prisma.$disconnect();
  }
}

check();