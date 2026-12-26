<script setup lang="ts">
import { ref, onMounted, watch } from 'vue'
import axios from 'axios'

interface Task {
  id: string
  title: string
  description: string
  maxPoints: number
  answer?: string | null
  code?: string | null
}

interface Tournament { id: string; name: string }

const tasks = ref<Task[]>([])
const tournaments = ref<Tournament[]>([])
const selectedTournamentId = ref('')

const newTask = ref({
  title: '',
  description: '',
  maxPoints: 10,
  tournamentId: '',
  code: '',
  answer: '',
})

const API_URL = 'http://localhost:3001/api'

const createTask = async () => {
  try {
    await axios.post(`${API_URL}/tasks`, newTask.value)
    newTask.value = {
      title: '',
      description: '',
      maxPoints: 10,
      tournamentId: '',
      code: '',
      answer: '',
    }
    await loadTasks()
  } catch (error) {
    console.error('Ошибка создания задачи:', error)
    alert('Не удалось создать задачу. Проверьте консоль.')
  }
}

const loadTournaments = async () => {
  const { data } = await axios.get(`${API_URL}/tournaments`)
  tournaments.value = data
}

const loadTasks = async () => {
  const url = selectedTournamentId.value
    ? `${API_URL}/tasks?tournamentId=${selectedTournamentId.value}`
    : `${API_URL}/tasks`
  const { data } = await axios.get(url)
  tasks.value = data
}

watch(selectedTournamentId, () => {
  loadTasks()
})

onMounted(() => {
  loadTournaments()
  loadTasks()
})
</script>

<template>
  <div class="p-8 max-w-4xl mx-auto font-sans">
    <h1 class="text-3xl font-bold mb-6 text-gray-800">📚 Банк задач</h1>

    <div class="mb-6 p-4 bg-gray-50 rounded-lg">
      <label class="block font-semibold mb-2">Фильтр по турниру:</label>
      <select v-model="selectedTournamentId" class="w-full p-3 border rounded bg-white">
        <option value="">Все задачи (без фильтра)</option>
        <option v-for="t in tournaments" :key="t.id" :value="t.id">
          {{ t.name }}
        </option>
      </select>
    </div>

    <form @submit.prevent="createTask" class="mb-8 p-6 bg-blue-50 border border-blue-200 rounded-lg shadow-sm">
      <h2 class="text-xl font-semibold mb-4 text-blue-800">Создать новую задачу</h2>

      <div class="mb-3">
        <label class="block font-semibold mb-1">Турнир (необязательно):</label>
        <select v-model="newTask.tournamentId" class="w-full p-2 border rounded">
          <option value="">Общая задача (без турнира)</option>
          <option v-for="t in tournaments" :key="t.id" :value="t.id">
            {{ t.name }}
          </option>
        </select>
      </div>
      <div class="mb-3">
        <label class="block font-semibold mb-1">
          Код задачи <span class="text-gray-500 text-sm font-normal">(необязательно, автогенерация)</span>:
        </label>
        <input
          v-model="newTask.code"
          class="w-full p-2 border rounded font-mono"
          placeholder="T001 (или оставьте пустым для автогенерации)"
          maxlength="10"
        />
      </div>
      <input
        v-model="newTask.title"
        placeholder="Название задачи (например, 'Теорема Пифагора')"
        class="w-full p-3 mb-3 border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500"
        required
      />
      <textarea
        v-model="newTask.description"
        placeholder="Описание или условие задачи"
        class="w-full p-3 mb-3 border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500"
        rows="3"
        required
      />
      <input
        v-model="newTask.answer"
        placeholder="Правильный ответ (например, 42)"
        class="w-full p-3 mb-3 border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500"
        required
      />
      <input
        v-model.number="newTask.maxPoints"
        type="number"
        placeholder="Максимальные баллы"
        class="w-full p-3 mb-4 border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500"
        required
      />

      <button
        type="submit"
        class="w-full bg-blue-600 text-white font-semibold py-3 px-4 rounded hover:bg-blue-700 transition duration-200"
      >
        ➕ Добавить задачу
      </button>
    </form>

    <div class="space-y-4">
      <h2 class="text-2xl font-semibold text-gray-700 mb-4">Список задач ({{ tasks.length }})</h2>

      <div
        v-for="task in tasks"
        :key="task.id"
        class="p-5 bg-white border border-gray-200 rounded-lg shadow-sm hover:shadow-md transition"
      >
        <div class="flex justify-between items-start">
          <div class="flex-1">
            <h3 class="text-lg font-bold text-gray-800">{{ task.title }}</h3>
            <p class="text-gray-600 mt-2 whitespace-pre-wrap">{{ task.description }}</p>
            <p class="mt-2 text-sm text-green-700">
              <strong>Правильный ответ:</strong> <span class="font-mono">{{ task.answer ?? '—' }}</span>
            </p>
            <span class="inline-block mt-3 bg-green-100 text-green-800 text-sm font-semibold px-3 py-1 rounded">
              Макс. баллов: {{ task.maxPoints }}
            </span>
          </div>
        </div>

        <div class="mt-4 flex gap-2 flex-wrap">
          <a :href="`${API_URL}/blanks/generate?taskId=${task.id}&multiplier=1&count=5`" target="_blank"
             class="text-sm bg-gray-200 text-gray-800 px-3 py-1 rounded hover:bg-gray-300 flex items-center gap-1">
            🖨️ Бланки ×1 (5 шт)
          </a>
          <a :href="`${API_URL}/blanks/generate?taskId=${task.id}&multiplier=2&count=5`" target="_blank"
             class="text-sm bg-blue-100 text-blue-800 px-3 py-1 rounded hover:bg-blue-200 flex items-center gap-1">
            🖨️ Бланки ×2 (5 шт)
          </a>
          <a :href="`${API_URL}/blanks/generate?taskId=${task.id}&multiplier=3&count=5`" target="_blank"
             class="text-sm bg-purple-100 text-purple-800 px-3 py-1 rounded hover:bg-purple-200 flex items-center gap-1">
            🖨️ Бланки ×3 (5 шт)
          </a>
        </div>
      </div>

      <div v-if="tasks.length === 0" class="text-center text-gray-500 py-8">
        Пока нет ни одной задачи. Создайте первую выше! ☝️
      </div>
    </div>
  </div>
</template>