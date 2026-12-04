import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

async function check() {
  try {
    // Проверяем, что база Core содержит таблицу tournaments (её НЕ должно быть в Auth)
    const result = await prisma.$queryRaw`
      SELECT EXISTS (
        SELECT FROM information_schema.tables 
        WHERE table_name = 'tournaments'
      ) as exists;
    ` as any[];

    if (!result[0]?.exists) {
      console.error('❌ ОШИБКА: Core Service не видит таблицу tournaments!');
      console.error('   Проверьте DATABASE_URL в services/core/.env');
      console.error('   Должно быть: .../mathgames');
      process.exit(1);
    }

    // Проверяем, что это НЕ база Auth (там не должно быть таблицы users с полями Auth)
    const authCheck = await prisma.$queryRaw`
      SELECT EXISTS (
        SELECT FROM information_schema.columns 
        WHERE table_name = 'users' AND column_name = 'passwordHash'
      ) as exists;
    ` as any[];

    if (authCheck[0]?.exists) {
      console.warn('⚠️  Предупреждение: в базе Core найдена таблица users с полем passwordHash');
      console.warn('   Возможно, базы перемешаны. Проверьте конфигурацию.');
    }

    console.log('✅ Core Service подключён к правильной базе (mathgames)');
  } catch (e) {
    console.error('❌ Не удалось подключиться к базе Core:', e);
    process.exit(1);
  } finally {
    await prisma.$disconnect();
  }
}

check();