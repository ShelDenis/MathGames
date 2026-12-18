#!/bin/bash

# Цвета для вывода
GREEN='\033[0;32m'
BLUE='\033[0;34m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
NC='\033[0m'

echo -e "${BLUE}🚀 Полный запуск MathGames Microservices${NC}"
echo "================================================"

# 1. Проверка Redis
echo -e "\n${YELLOW}1. Проверка Redis...${NC}"
if command -v redis-cli &> /dev/null; then
    redis-cli ping > /dev/null 2>&1
    if [ $? -eq 0 ]; then
        echo -e "${GREEN}✅ Redis подключен${NC}"
    else
        echo -e "${RED}❌ Redis не отвечает! Запустите службу Redis.${NC}"
        exit 1
    fi
else
    echo -e "${YELLOW}⚠️  redis-cli не найден, пропускаем проверку${NC}"
fi

# 2. Установка зависимостей (если нужно)
echo -e "\n${YELLOW}2. Проверка зависимостей...${NC}"
if [ ! -d "node_modules" ]; then
    echo "Установка корневых зависимостей..."
    npm install
fi

for dir in services/auth services/core services/gateway backend frontend; do
    if [ ! -d "$dir/node_modules" ]; then
        echo "Установка зависимостей в $dir..."
        npm --prefix "$dir" install
    fi
done

# 3. Подготовка баз данных
echo -e "\n${YELLOW}3. Подготовка баз данных...${NC}"
echo "Auth Service (mathgames_auth)..."
npm --prefix services/auth run db:push
npm --prefix services/auth run db:generate

echo "Core Service (mathgames)..."
npm --prefix services/core run db:push
npm --prefix services/core run db:generate

echo "Backend/Image Worker (mathgames)..."
npm --prefix backend run db:push
npm --prefix backend run db:generate

# 4. Запуск всех сервисов
echo -e "\n${GREEN}🔥 Запуск 5 сервисов параллельно...${NC}"
echo "------------------------------------------------"
echo "Auth Service:     http://localhost:3002"
echo "Core Service:     http://localhost:3003"
echo "Image Worker:     http://localhost:3004"
echo "API Gateway:      http://localhost:3001"
echo "Frontend:         http://localhost:5173"
echo "------------------------------------------------"
echo "Нажмите Ctrl+C для остановки всех сервисов"
echo ""

npm run dev