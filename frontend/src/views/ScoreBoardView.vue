<script setup lang="ts">
import { ref, onMounted, computed, watch } from 'vue'
import axios from 'axios'

const API_URL = 'http://localhost:3001/api'
interface Task { id: string; title: string; code: string; maxPoints: number }
interface Team { id: string; name: string }
interface Submission {
  id: string
  teamId: string
  taskId: string
  points: number
  status: string
  appeal?: { status: string } | null
}

const tasks = ref<Task[]>([])
const teams = ref<Team[]>([])
const submissions = ref<Submission[]>([])
const tournaments = ref<any[]>([])
const selectedTournamentId = ref('')

// Модалка апелляции
const showAppealModal = ref(false)
const selectedSub = ref<Submission | null>(null)
const appealReason = ref('')

const scoreboard = computed(() => {
  const matrix: Record<string, Record<string, Submission>> = {}
  teams.value.forEach(t => {
    matrix[t.id] = {}
    tasks.value.forEach(task => {
      const s = submissions.value.find(sub => sub.teamId === t.id && sub.taskId === task.id)
      if (s) matrix[t.id][task.id] = s
    })
  })
  return matrix
})

const getCellClass = (sub?: Submission) => {
  if (!sub) return 'bg-gray-100 text-gray-300'
  if (sub.status === 'APPEALED') return 'bg-yellow-200 text-yellow-900'
  if (sub.status === 'RESOLVED' && sub.appeal?.status === 'ACCEPTED') return 'bg-green-400 text-white'
  if (sub.status === 'RESOLVED' && sub.appeal?.status === 'REJECTED') return 'bg-red-400 text-white'
  if (sub.points > 0) return 'bg-green-500 text-white'
  return 'bg-red-500 text-white'
}

const getTotalPoints = (teamId: string) => {
  return Object.values(scoreboard.value[teamId] || {}).reduce((sum: number, s: any) => sum + (s.points || 0), 0)
}

// Открыть модалку апелляции
const openAppeal = (sub: Submission) => {
  selectedSub.value = sub
  appealReason.value = ''
  showAppealModal.value = true
}

// Подать апелляцию
const submitAppeal = async () => {
  if (!selectedSub.value || !appealReason.value) return
  try {
    await axios.post(`${API_URL}/submissions/${selectedSub.value.id}/appeal`, {
      reason: appealReason.value
    })
    showAppealModal.value = false
    await loadData()
  } catch (e) {
    console.error('Ошибка подачи апелляции:', e)
    alert('Не удалось подать апелляцию')
  }
}

const loadData = async () => {
  if (!selectedTournamentId.value) return
  try {
    const [tRes, tmRes, sRes] = await Promise.all([
      axios.get(`${API_URL}/tasks?tournamentId=${selectedTournamentId.value}`),
      axios.get(`${API_URL}/tournaments/${selectedTournamentId.value}/teams`),
      axios.get(`${API_URL}/scoreboard`)
    ])
    tasks.value = tRes.data
    teams.value = tmRes.data
    submissions.value = sRes.data
  } catch (e) {
    console.error('Ошибка загрузки данных табло:', e)
  }
}

const loadTournaments = async () => {
  try {
    const { data } = await axios.get(`${API_URL}/tournaments`)
    tournaments.value = data
    if (data.length > 0) selectedTournamentId.value = data[0].id
  } catch (e) {
    console.error('Ошибка загрузки турниров:', e)
  }
}

watch(selectedTournamentId, () => loadData())

onMounted(() => {
  loadTournaments()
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

    <!-- Таблица результатов -->
    <div v-if="tasks.length > 0 && teams.length > 0" class="overflow-x-auto shadow-lg rounded-lg border">
      <table class="w-full border-collapse text-sm">
        <thead>
          <tr class="bg-gray-800 text-white">
            <!-- Столбец команд: ширина по содержимому, без переноса -->
            <th class="border border-gray-600 p-2 text-left sticky left-0 bg-gray-800 z-10 whitespace-nowrap">
              Команда
            </th>
            <!-- Столбцы задач: код или fallback №1, №2... -->
            <th
              v-for="(task, idx) in tasks"
              :key="task.id"
              class="border border-gray-600 p-1 text-center min-w-[50px]"
              :title="task.title"
            >
              <div class="text-xs font-mono font-bold">
                {{ task.code || `№${idx + 1}` }}
              </div>
            </th>
            <!-- Итоговая сумма -->
            <th class="border border-gray-600 p-2 text-center bg-blue-900 font-bold min-w-[60px]">
              Σ
            </th>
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
              <!-- Баллы -->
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

            <!-- Итоговая сумма по команде -->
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