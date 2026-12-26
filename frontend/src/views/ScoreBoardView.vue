<script setup lang="ts">
import { ref, onMounted, onUnmounted, computed, watch } from 'vue'
import axios from 'axios'
import { io, Socket } from 'socket.io-client'

const API_URL = 'http://localhost:3001/api'
const WS_URL = 'http://localhost:3001'

interface Task { id: string; title: string; code: string; maxPoints: number }
interface Team { id: string; name: string }
interface Submission {
  id: string
  teamId: string
  taskId: string
  points: number
  status: string
  appeal?: { status: string } | null
  task?: Task
  team?: Team
}

const tasks = ref<Task[]>([])
const teams = ref<Team[]>([])
const submissions = ref<Submission[]>([])
const tournaments = ref<any[]>([])
const selectedTournamentId = ref('')
const isLoading = ref(false)

// 🚀 Кеши: ETag и данные по каждому турниру
const etagCache = ref<Record<string, string>>({})
const dataCache = ref<Record<string, Submission[]>>({})

// Модалка апелляции
const showAppealModal = ref(false)
const selectedSub = ref<Submission | null>(null)
const appealReason = ref('')

// 🛡️ Флаг монтирования для защиты от async-гонок
let isMounted = true

let socket: Socket | null = null
let socketConnected = false

// 🛡️ Безопасное отключение сокета
const disconnectSocket = () => {
  if (socket) {
    try {
      socket.disconnect()
    } catch (e) {
      // ignore
    }
    socket = null
    socketConnected = false
  }
}

// 🛡️ Единый onUnmounted
onUnmounted(() => {
  isMounted = false
  disconnectSocket()
})

// 🛡️ Безопасный computed — никогда не падает
const scoreboard = computed(() => {
  const matrix: Record<string, Record<string, Submission>> = {}
  if (!teams.value || !tasks.value) return matrix

  try {
    teams.value.forEach(t => {
      if (!t?.id) return
      matrix[t.id] = {}
      tasks.value.forEach(task => {
        if (!task?.id) return
        const s = submissions.value.find(sub => sub?.teamId === t.id && sub?.taskId === task.id)
        if (s) matrix[t.id][task.id] = s
      })
    })
  } catch (e) {
    console.warn('Ошибка в scoreboard computed:', e)
  }
  return matrix
})

const getCellClass = (sub?: Submission) => {
  if (!sub) return 'bg-gray-100 text-gray-300'
  try {
    if (sub.status === 'APPEALED') return 'bg-yellow-200 text-yellow-900'
    if (sub.status === 'RESOLVED' && sub.appeal?.status === 'ACCEPTED') return 'bg-green-400 text-white'
    if (sub.status === 'RESOLVED' && sub.appeal?.status === 'REJECTED') return 'bg-red-400 text-white'
    if (sub.points > 0) return 'bg-green-500 text-white'
  } catch (e) {
    // ignore
  }
  return 'bg-red-500 text-white'
}

const getTotalPoints = (teamId: string) => {
  try {
    const vals = scoreboard.value[teamId]
    if (!vals) return 0
    return Object.values(vals).reduce((sum: number, s: any) => sum + (s?.points || 0), 0)
  } catch (e) {
    return 0
  }
}

const openAppeal = (sub: Submission) => {
  selectedSub.value = sub
  appealReason.value = ''
  showAppealModal.value = true
}

const submitAppeal = async () => {
  if (!selectedSub.value || !appealReason.value) return
  try {
    await axios.post(`${API_URL}/submissions/${selectedSub.value.id}/appeal`, {
      reason: appealReason.value
    })
    if (!isMounted) return // 🛡️
    showAppealModal.value = false
    delete etagCache.value[selectedTournamentId.value]
    delete dataCache.value[selectedTournamentId.value]
    await loadData(true)
  } catch (e) {
    if (!isMounted) return
    console.error('Ошибка подачи апелляции:', e)
    alert('Не удалось подать апелляцию')
  }
}

const loadTasksAndTeams = async () => {
  if (!selectedTournamentId.value) return
  try {
    const [tRes, tmRes] = await Promise.all([
      axios.get(`${API_URL}/tasks?tournamentId=${selectedTournamentId.value}`),
      axios.get(`${API_URL}/tournaments/${selectedTournamentId.value}/teams`)
    ])
    if (!isMounted) return // 🛡️
    tasks.value = Array.isArray(tRes.data) ? tRes.data : []
    teams.value = Array.isArray(tmRes.data) ? tmRes.data : []
  } catch (e) {
    if (!isMounted) return
    console.error('Ошибка загрузки задач/команд:', e)
    tasks.value = []
    teams.value = []
  }
}

const loadScoreboard = async (force = false) => {
  if (!selectedTournamentId.value) return
  isLoading.value = true

  try {
    const etag = etagCache.value[selectedTournamentId.value]
    const headers: Record<string, string> = {}
    if (etag && !force) {
      headers['If-None-Match'] = etag
    }

    const response = await axios.get(
        `${API_URL}/scoreboard?tournamentId=${selectedTournamentId.value}`,
        { headers }
      )

    if (!isMounted) return // 🛡️

    if (response.status === 304) {
      submissions.value = dataCache.value[selectedTournamentId.value] || []
      console.log('♻️ Табло не изменилось, использован кеш')
    } else {
      const serverEtag = response.headers['etag']
      if (serverEtag) {
        etagCache.value[selectedTournamentId.value] = serverEtag
      }
      dataCache.value[selectedTournamentId.value] = Array.isArray(response.data) ? response.data : []
      submissions.value = dataCache.value[selectedTournamentId.value]
    }
  } catch (e: any) {
    if (!isMounted) return
    if (e.response?.status === 304) {
      submissions.value = dataCache.value[selectedTournamentId.value] || []
      console.log('♻️ Табло не изменилось (через catch), использован кеш')
    } else {
      console.error('Ошибка загрузки табло:', e)
    }
  } finally {
    if (isMounted) isLoading.value = false
  }
}

const loadData = async (force = false) => {
  try {
    await loadTasksAndTeams()
    if (!isMounted) return // 🛡️
    await loadScoreboard(force)
  } catch (e) {
    if (!isMounted) return
    console.error('Критическая ошибка loadData:', e)
  }
}

const loadTournaments = async () => {
  try {
    const { data } = await axios.get(`${API_URL}/tournaments`)
    if (!isMounted) return // 🛡️
    tournaments.value = Array.isArray(data) ? data : []
    if (tournaments.value.length > 0 && !selectedTournamentId.value) {
      selectedTournamentId.value = tournaments.value[0].id
    }
  } catch (e) {
    if (!isMounted) return
    console.error('Ошибка загрузки турниров:', e)
  }
}

// 🛡️ Live-обновления через Socket.IO с проверкой isMounted
const setupSocket = () => {
  if (socketConnected) return

  try {
    socket = io(WS_URL, {
      reconnection: true,
      reconnectionAttempts: 3,
      timeout: 5000
    })
    socketConnected = true

    const invalidateAndReload = () => {
      if (!isMounted) return // 🛡️ КРИТИЧНО: не обновляем размонтированный компонент
      delete etagCache.value[selectedTournamentId.value]
      delete dataCache.value[selectedTournamentId.value]
      loadScoreboard(true)
    }

    socket.on('scoreboard_updated', () => {
      console.log('📡 Обновление табло')
      invalidateAndReload()
    })

    socket.on('new_submission', () => {
      console.log('📡 Новая работа')
      invalidateAndReload()
    })

    socket.on('new_appeal', () => {
      console.log('📡 Новая апелляция')
      invalidateAndReload()
    })

    socket.on('appeal_resolved', () => {
      console.log('📡 Апелляция рассмотрена')
      invalidateAndReload()
    })

    socket.on('submission_scored', () => {
      console.log('📡 Работа оценена')
      invalidateAndReload()
    })
  } catch (e) {
    console.error('Ошибка Socket.IO:', e)
  }
}

watch(selectedTournamentId, (newId) => {
  if (!isMounted) return // 🛡️
  if (dataCache.value[newId]) {
    submissions.value = dataCache.value[newId]
  }
  loadData()
})

onMounted(() => {
  loadTournaments()
  setupSocket()
})
</script>
<template>
  <div class="p-4 max-w-full mx-auto">
    <h1 class="text-2xl font-bold mb-4">🏆 Табло результатов</h1>

    <!-- Селектор турнира -->
    <div class="mb-4">
      <label class="block font-semibold mb-2">Выберите турнир:</label>
      <select v-model="selectedTournamentId" class="w-full p-3 border rounded bg-white">
        <option v-for="t in tournaments" :key="t.id" :value="t.id">{{ t.name }}</option>
      </select>
    </div>

    <!-- Индикатор загрузки -->
    <div v-if="isLoading" class="text-center text-gray-500 py-4">⏳ Загрузка...</div>

    <!-- Таблица результатов -->
    <div v-else-if="tasks.length > 0 && teams.length > 0" class="overflow-x-auto shadow-lg rounded-lg border">
      <table class="w-full border-collapse text-sm">
        <thead>
          <tr class="bg-gray-800 text-white">
            <!-- Столбец команд: сужен до ширины содержимого -->
            <th class="border border-gray-600 p-2 text-left sticky left-0 bg-gray-800 z-10 whitespace-nowrap">
              Команда
            </th>
            <!-- Только коды задач, с fallback №1, №2... -->
            <th
              v-for="(task, idx) in tasks"
              :key="task.id"
              class="border border-gray-600 p-1 text-center min-w-[40px]"
              :title="task.title"
            >
              <div class="text-xs font-mono font-bold">
                {{ task.code || `№${idx + 1}` }}
              </div>
            </th>
            <th class="border border-gray-600 p-2 text-center bg-blue-900 font-bold min-w-[60px]">Σ</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="team in teams" :key="team.id" class="hover:bg-gray-50">
            <!-- Название команды: без переноса -->
            <td class="border border-gray-300 p-2 font-semibold sticky left-0 bg-white z-10 whitespace-nowrap">
              {{ team.name }}
            </td>

            <!-- Ячейки с баллами -->
            <td
              v-for="task in tasks"
              :key="task.id"
              :class="[
                'border border-gray-300 p-1 text-center text-xs font-bold relative group',
                getCellClass(scoreboard[team.id]?.[task.id])
              ]"
            >
              <span>{{ scoreboard[team.id]?.[task.id]?.points ?? '' }}</span>

              <!-- Кнопка апелляции (появляется при наведении, только для SCORED) -->
              <button
                v-if="scoreboard[team.id]?.[task.id]?.status === 'SCORED'"
                @click.stop="openAppeal(scoreboard[team.id][task.id])"
                class="absolute top-0 right-0 opacity-0 group-hover:opacity-100 bg-white text-gray-700 rounded-bl shadow-md px-1 py-0.5 text-[10px] hover:bg-yellow-100 transition"
                title="Подать апелляцию"
              >
                ⚖️
              </button>

              <!-- Индикатор: апелляция подана -->
              <span
                v-else-if="scoreboard[team.id]?.[task.id]?.status === 'APPEALED'"
                class="absolute top-0 right-0 text-[10px] px-1"
                title="Апелляция подана"
              >
                ⏳
              </span>

              <!-- Индикатор: апелляция рассмотрена -->
              <span
                v-else-if="scoreboard[team.id]?.[task.id]?.status === 'RESOLVED'"
                class="absolute top-0 right-0 text-[10px] px-1"
                :title="scoreboard[team.id][task.id].appeal?.status === 'ACCEPTED' ? 'Апелляция принята' : 'Апелляция отклонена'"
              >
                {{ scoreboard[team.id][task.id].appeal?.status === 'ACCEPTED' ? '✅' : '❌' }}
              </span>
            </td>

            <td class="border border-gray-300 p-2 text-center font-bold bg-blue-50 text-lg">
              {{ getTotalPoints(team.id) }}
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <!-- Заглушка, если данных нет -->
    <div v-else class="text-center text-gray-500 py-12">
      <p>Нет данных для отображения</p>
    </div>

    <!-- Модальное окно апелляции -->
    <div
      v-if="showAppealModal"
      class="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center p-4 z-50"
    >
      <div class="bg-white p-6 rounded-lg max-w-md w-full shadow-xl">
        <h3 class="text-xl font-bold mb-2">Подача апелляции</h3>
        <p class="text-sm text-gray-600 mb-4">
          Задача: <strong>{{ selectedSub?.task?.code || '—' }} {{ selectedSub?.task?.title }}</strong><br />
          Текущий балл: <strong>{{ selectedSub?.points }}</strong>
        </p>
        <textarea
          v-model="appealReason"
          placeholder="Опишите, почему решение должно быть пересмотрено..."
          class="w-full p-3 border rounded mb-4 focus:ring-2 focus:ring-blue-500 outline-none"
          rows="4"
        ></textarea>
        <div class="flex gap-2 justify-end">
          <button
            @click="showAppealModal = false"
            class="px-4 py-2 text-gray-600 hover:bg-gray-100 rounded"
          >
            Отмена
          </button>
          <button
            @click="submitAppeal"
            class="px-4 py-2 bg-blue-600 text-white rounded hover:bg-blue-700"
          >
            Отправить
          </button>
        </div>
      </div>
    </div>
  </div>
</template>