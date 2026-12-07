# Исправления замечаний (105, 62, 82)

## Что изменено

1. **Core / членство в команде.** Core больше не хранит дублирующую модель `User`. Членство хранится в `TeamMember` с внешним `userId`. Перед добавлением Core проверяет пользователя через внутренний HTTP API Auth. Повторное добавление не создаёт дубликат.
2. **Image Worker / создание решения.** Worker больше не использует Prisma для `BlankImage`, `PrintedBlank` или `Submission`. Он регистрирует изображение и отправляет результат распознавания в Core по защищённому внутреннему API. Только Core проверяет код бланка и создаёт `Submission`; повторная доставка одного `imageId` идемпотентна.
3. **Socket.IO.** Socket.IO перенесён в API Gateway. Core публикует события через защищённый `POST /internal/events`; браузерные клиенты подключаются к Gateway. `RepresentativeView` также подключается к порту 3001, а не напрямую к Worker.

## Настройка на Windows

1. Установить Node.js 20.19+ (или 22.12+) и PostgreSQL.
2. Создать в PostgreSQL две базы: `mathgames_auth` и `mathgames` (например, через pgAdmin).
3. Создать файлы `.env` из шаблонов:
   - `services/auth/.env.example` → `services/auth/.env`;
   - `services/core/.env.example` → `services/core/.env`;
   - `services/gateway/.env.example` → `services/gateway/.env`;
   - `backend/.env.example` → `backend/.env`.
4. Во всех четырёх `.env` заменить `JWT_SECRET` одним и тем же длинным случайным секретом. Его можно сгенерировать командой:

   ```bash
   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
   ```

5. В Auth, Core и Worker (`backend/.env`) установить одинаковый `INTERNAL_SERVICE_SECRET` — отдельный длинный секрет.
6. В Core и Gateway установить одинаковый `INTERNAL_EVENTS_SECRET` — ещё один отдельный длинный секрет.
7. В каждом `DATABASE_URL` указать свой пароль PostgreSQL. Auth должен подключаться к `mathgames_auth`, Core — к `mathgames`.
8. Из корня репозитория выполнить:

   ```bash
   npm install
   npm run install:all
   ```

   Это также установит `socket.io` для Gateway и обновит его `package-lock.json`.

9. Перед миграцией существующей базы сделать резервную копию. Затем выполнить:

   ```bash
   npm run db:prepare
   npm --prefix services/auth run db:generate
   ```

   `db:prepare` проверяет базы, генерирует Prisma Client Core, переносит старые назначения `users.teamId` в `team_members` (если прежняя таблица `teams` существует), затем применяет новую схему Core. Если старые ID пользователей в Core не совпадают с ID в Auth, сначала потребуется сопоставить их; не продолжайте миграцию членства вслепую.

10. Запустить Redis и PostgreSQL. Из корня запустить:

   ```bash
   npm run dev
   ```

11. Открыть `http://localhost:5173`. Gateway доступен на `http://localhost:3001`, Core — на `http://localhost:3003`, Auth — на `http://localhost:3002`, Image Worker — на `http://localhost:3004`.

## Проверка

- Добавление в команду: Core проверяет пользователя через Auth; повторное добавление не создаёт вторую запись.
- Фото: Worker принимает файл, ставит задачу в BullMQ и не подключается к БД Core.
- QR: Core создаёт не более одного `Submission` для одного `imageId`.
- Временный отказ Core: обработчик выбрасывает ошибку, BullMQ повторяет задачу; после исчерпания попыток изображение помечается `FAILED`.
- Realtime: клиенты подключаются к Socket.IO Gateway; события `new_submission`, `image_processed`, `scoreboard_updated`, `new_appeal` и `appeal_resolved` приходят через него.

## Ограничения, которые важно понимать

- Локальное хранилище файлов по-прежнему требует одну реплику Image Worker. Для нескольких реплик нужно общее хранилище файлов (например, S3/NFS).
- Доставка realtime-событий в Gateway сейчас выполняется внутренним HTTP-запросом с таймаутом. Если Gateway временно недоступен, бизнес-операция не откатывается и realtime-событие может быть потеряно; клиент должен обновить состояние по HTTP при переподключении. Для гарантированной доставки в будущем нужен transactional outbox или Redis Streams.
- Старые неиспользуемые маршруты монолита в `backend/src/routes` оставлены для минимизации объёма изменений; рабочий Image Worker использует только upload route и image queue.
- Архив не содержит пользовательские `.env`, поэтому их нужно создать самостоятельно. Не загружайте `.env` в GitHub.
