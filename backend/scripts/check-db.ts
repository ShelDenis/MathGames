import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

async function check() {
  try {
    // Backend использует ту же базу, что и Core (mathgames)
    // Проверяем наличие таблицы blank_images (специфична для Backend)
    const result = await prisma.$queryRaw`
      SELECT EXISTS (
        SELECT FROM information_schema.tables 
        WHERE table_name = 'blank_images'
      ) as exists;
    ` as any[];

    if (!result[0]?.exists) {
      console.error('❌ ОШИБКА: Backend не видит таблицу blank_images!');
      console.error('   Проверьте DATABASE_URL в backend/.env');
      console.error('   Должно быть: .../mathgames');
      process.exit(1);
    }

    console.log('✅ Backend подключён к правильной базе (mathgames)');
  } catch (e) {
    console.error('❌ Не удалось подключиться к базе Backend:', e);
    process.exit(1);
  } finally {
    await prisma.$disconnect();
  }
}

check();