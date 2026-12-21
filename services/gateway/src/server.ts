import { config } from './config'; // первым: читает .env
import express from 'express';
import cors from 'cors';
import http from 'http';
import { timingSafeEqual } from 'crypto';
import jwt, { JwtPayload } from 'jsonwebtoken';
import { Server as SocketServer } from 'socket.io';
import { createProxyMiddleware } from 'http-proxy-middleware';
import { roundRobin, Balancer } from './balancer';
import { authenticate, requestLogger } from './middleware';

const app = express();
app.disable('x-powered-by');

// ВАЖНО: express.json() здесь не подключаем: Gateway не читает тело запроса,
// а передаёт его сервисам как есть (иначе загрузка файлов сломается).
app.use(cors({ origin: config.corsOrigin === '*' ? true : config.corsOrigin.split(',') }));
app.use(requestLogger);

// ---------- Health check ----------
app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok', service: 'gateway', timestamp: new Date().toISOString() });
});

// Сводка по всем сервисам (удобно для проверки и мониторинга)
const downstream = [
  { name: 'auth', url: config.authUrl },
  ...config.coreUrls.map((url) => ({ name: 'core', url })),
  ...config.imageWorkerUrls.map((url) => ({ name: 'image-worker', url })),
];

app.get('/api/health/all', async (_req, res) => {
  const services = await Promise.all(
    downstream.map(async ({ name, url }) => {
      try {
        const r = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(2000) });
        return { name, url, ok: r.ok };
      } catch {
        return { name, url, ok: false };
      }
    }),
  );
  const allOk = services.every((s) => s.ok);
  res.status(allOk ? 200 : 503).json({ status: allOk ? 'ok' : 'degraded', services });
});

// ---------- Внутренние события и единый Socket.IO ----------
const internalEventsSecret = process.env.INTERNAL_EVENTS_SECRET ?? '';
const allowedEvents = new Set([
  'new_submission', 'image_processed', 'scoreboard_updated', 'new_appeal', 'appeal_resolved',
]);

// Кому адресуются события: приватные данные решений и очереди жюри не уходят
// анонимным зрителям и ученикам; табло остаётся публичным.
// 'user' — отправить владельцу изображения (комната user:<uploadedBy>).
const eventTargets: Record<string, 'jury' | 'user' | 'all'> = {
  new_submission: 'jury',
  new_appeal: 'jury',
  appeal_resolved: 'jury',
  image_processed: 'user',
  scoreboard_updated: 'all',
};

// Push-инвалидация снимков табло на ВСЕХ репликах Core (P2).
// Инвалидация в процессе, выставившем оценку, не достигает других реплик:
// их прогретые кеш протухает до 30 секунд. Поэтому Gateway — единственный,
// кто знает все адреса Core, — после рассылки события асинхронно шлёт сигнал
// каждой реплике; реплика сбрасывает устаревший снимок и прогревает новый.
async function notifyCoreReplicasRefresh(tournamentId: string | undefined) {
  if (!tournamentId) return;
  await Promise.allSettled(
    config.coreUrls.map(async (url) => {
      const response = await fetch(`${url}/api/internal/scoreboard/refresh`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-internal-service-secret': internalEventsSecret,
        },
        body: JSON.stringify({ tournamentId }),
        signal: AbortSignal.timeout(3000),
      });
      if (!response.ok) {
        console.error(`Core ${url}: отказ принять сигнал инвалидации табло (HTTP ${response.status})`);
      }
    }),
  );
}

app.post('/internal/events', express.json({ limit: '256kb' }), (req, res) => {
  const supplied = req.header('x-internal-events-secret') ?? '';
  const a = Buffer.from(internalEventsSecret);
  const b = Buffer.from(supplied);
  const authorized = internalEventsSecret.length > 0 && a.length === b.length && timingSafeEqual(a, b);
  if (!authorized) return res.status(401).json({ error: 'Недействительный внутренний ключ' });

  const { event, payload } = req.body as { event?: string; payload?: unknown };
  if (!event || !allowedEvents.has(event)) {
    return res.status(400).json({ error: 'Неизвестный тип события' });
  }

  const target = eventTargets[event] ?? 'all';
  if (target === 'user') {
    const uploadedBy = (payload as { uploadedBy?: string } | null)?.uploadedBy;
    if (uploadedBy) {
      io.to(`user:${uploadedBy}`).emit(event, payload);
    }
    // Если владелец не подключён, событие теряется: фронтенд дополнительно
    // запрашивает статус изображения по HTTP.
  } else if (target === 'jury') {
    io.to('jury').emit(event, payload);
  } else {
    io.emit(event, payload);
  }

  // Сигнал репликам не должен задерживать ответ Core и не может «уронить»
  // обработку события: доставка best-effort, согласованность гарантирует
  // общая версия табло в БД, проверяемая при каждом промахе локального кеша.
  if (event === 'scoreboard_updated' || event === 'appeal_resolved' || event === 'new_appeal') {
    const tournamentId = (payload as { task?: { tournamentId?: string }; tournamentId?: string } | null)
      ?.tournamentId ?? (payload as { task?: { tournamentId?: string } } | null)?.task?.tournamentId;
    void notifyCoreReplicasRefresh(typeof tournamentId === 'string' ? tournamentId : undefined);
  }

  return res.status(202).json({ accepted: true, event });
});

// ---------- Проверка JWT ----------
app.use(authenticate);

// ---------- Приватные фотографии ----------
// Изображения бланков — приватные данные: доступ только у Жюри и Администратора.
// Токен можно передать заголовком Authorization или query-параметром token
// (нужно для <img src> и window.open, которые не умеют заголовки).
const PHOTO_ROLES = new Set(['JURY', 'ADMIN']);

app.use('/uploads', (req, res, next) => {
  const header = req.headers.authorization;
  let token: string | undefined;
  if (header?.startsWith('Bearer ')) {
    token = header.slice(7);
  } else if (typeof req.query.token === 'string' && req.query.token.length > 0) {
    token = req.query.token;
  }

  if (!token) {
    return res.status(401).json({ error: 'Токен не предоставлен' });
  }

  try {
    const payload = jwt.verify(token, config.jwtSecret) as JwtPayload;
    if (!PHOTO_ROLES.has(String(payload.role))) {
      return res.status(403).json({ error: 'Недостаточно прав для просмотра изображений' });
    }
    return next();
  } catch {
    return res.status(401).json({ error: 'Недействительный токен' });
  }
});

// ---------- Проксирование ----------
const onError =
  (service: string, balancer?: Balancer) =>
  (err: Error, _req: unknown, res: unknown, target?: unknown) => {
    console.error(`[proxy:${service}] ${err.message}`);
    if (balancer && target) balancer.markDown(target); // адрес на 10 секунд в карантин
    const response = res as http.ServerResponse;
    if (typeof response.writeHead === 'function' && !response.headersSent) {
      response.writeHead(502, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ error: `Сервис «${service}» недоступен` }));
    }
  };

const imageBalancer = roundRobin(config.imageWorkerUrls);
const coreBalancer = roundRobin(config.coreUrls);

// 1) Авторизация -> Auth Service
const authProxy = createProxyMiddleware({
  target: config.authUrl,
  pathFilter: '/api/auth',
  changeOrigin: true,
  on: { error: onError('auth') },
});

if (config.imageWorkerUrls.length > 1) {
  console.error('❌ Gateway: Image Worker не поддерживает несколько реплик с локальным хранилищем!');
  console.error('   Оставьте только один URL в config.imageWorkerUrls');
  console.error('   Для нескольких реплик настройте общее хранилище (S3/NFS)');
  process.exit(1);
}

const IMAGE_WORKER_URL = config.imageWorkerUrls[0];

console.log(`✅ Image Worker: ${IMAGE_WORKER_URL} (локальное хранилище, 1 реплика)`);

const imageProxy = createProxyMiddleware({
  target: IMAGE_WORKER_URL,  // ← Всегда на одну и ту же реплику
  pathFilter: (path) => path.startsWith('/api/upload') || path.startsWith('/uploads'),
  changeOrigin: true,
  on: {
    error: (err, req, res) => {
      console.error(`[image-worker] Ошибка прокси:`, err.message);
      if (res && !res.headersSent) {
        res.status(502).json({ error: 'Image Worker недоступен' });
      }
    },
  },
});

// 4) Всё остальное под /api -> Core Service (по кругу)
const coreProxy = createProxyMiddleware({
  target: config.coreUrls[0],
  router: () => coreBalancer.next(),
  pathFilter: '/api',
  changeOrigin: true,
  on: { error: onError('core', coreBalancer) },
});

app.use(authProxy);
app.use(imageProxy);
app.use(coreProxy);

app.use((_req, res) => {
  res.status(404).json({ error: 'Маршрут не найден' });
});

const server = http.createServer(app);
const io = new SocketServer(server, {
  cors: {
    origin: config.corsOrigin === '*' ? true : config.corsOrigin.split(','),
    methods: ['GET', 'POST'],
  },
});
io.on('connection', (socket) => {
  // Авторизация Socket.IO: токен из handshake.auth.token или handshake.query.token.
  // Валидный токен -> комната 'jury' (для Жюри/Админа) и комната владельца 'user:<id>'.
  // Без токена соединение остаётся анонимным и получает только публичные события.
  const token =
    (socket.handshake.auth?.token as string | undefined) ??
    (typeof socket.handshake.query.token === 'string' ? socket.handshake.query.token : undefined);

  if (token) {
    try {
      const payload = jwt.verify(token, config.jwtSecret) as JwtPayload;
      if (payload.role === 'JURY' || payload.role === 'ADMIN') {
        socket.join('jury');
      }
      if (payload.id) {
        socket.join(`user:${payload.id}`);
      }
      console.log(`[socket.io] клиент подключён: ${socket.id} (роль: ${payload.role ?? 'нет'})`);
      return;
    } catch {
      console.log(`[socket.io] клиент подключён: ${socket.id} (недействительный токен, анонимно)`);
      return;
    }
  }

  console.log(`[socket.io] клиент подключён: ${socket.id} (анонимно)`);
  socket.on('disconnect', () => console.log(`[socket.io] клиент отключён: ${socket.id}`));
});

server.listen(config.port, () => {
  console.log(`✅ API Gateway запущен: http://localhost:${config.port}`);
  console.log(`   auth         -> ${config.authUrl}`);
  console.log(`   core         -> ${config.coreUrls.join(', ')}`);
  console.log(`   image-worker -> ${config.imageWorkerUrls.join(', ')}`);
  console.log('   Socket.IO    -> Gateway (единая точка realtime-событий)');
});

const shutdown = () => {
  console.log('Gateway останавливается...');
  server.close(() => process.exit(0));
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
