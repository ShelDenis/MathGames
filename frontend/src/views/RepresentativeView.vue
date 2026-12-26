<script setup lang="ts">
import { ref, onMounted, onUnmounted } from 'vue'
import axios from 'axios'
import { io, Socket } from 'socket.io-client'
import jsQR from 'jsqr'  // ← НОВЫЙ ИМПОРТ

const API_URL = 'http://localhost:3001/api'
let socket: Socket
let currentImageId: string | null = null
let statusTimer: ReturnType<typeof setInterval> | null = null
// Стабильный ключ текущей попытки загрузки (повтор после потери ответа).
let uploadRequestKey = ''

// Терминальные статусы обработки: после них опрос статуса больше не нужен.
const FINAL_STATUSES = ['ready', 'needs_rescan', 'failed']

interface RecognizedData {
  taskTitle?: string
  teamName?: string
  multiplier: number
  basePoints: number
}

const selectedFile = ref<File | null>(null)
const uploadStatus = ref<'idle' | 'uploading' | 'processing' | 'success' | 'error'>('idle')
const statusMessage = ref('')
const recognizedQr = ref<RecognizedData | null>(null)
const clientQrStatus = ref<'none' | 'found' | 'not_found'>('none')  // ← НОВОЕ
const isAlreadyUploaded = ref(false)
const uploadError = ref('')
const showManualEntry = ref(false)
const manualBlankCode = ref('')
const isManualSubmitting = ref(false)

const handleFileSelect = async (event: Event) => {
  const target = event.target as HTMLInputElement
  if (target.files && target.files[0]) {
    selectedFile.value = target.files[0]
    
    // 🚀 МГНОВЕННАЯ КЛИЕНТСКАЯ ПРОВЕРКА QR
    await checkQrOnClient(target.files[0])
  }
}

const checkQrOnClient = async (file: File) => {
  clientQrStatus.value = 'none'
  
  try {
    // Читаем файл как Image
    const img = new Image()
    const url = URL.createObjectURL(file)
    
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve()
      img.onerror = () => reject(new Error('Не удалось загрузить изображение'))
      img.src = url
    })
    
    // Рисуем на canvas для получения пикселей
    const canvas = document.createElement('canvas')
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    
    // Ограничиваем размер для производительности
    const maxSize = 1000
    const scale = Math.min(maxSize / img.width, maxSize / img.height, 1)
    canvas.width = img.width * scale
    canvas.height = img.height * scale
    
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
    const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height)
    
    // Пытаемся найти QR
    const code = jsQR(imageData.data, imageData.width, imageData.height)
    
    if (code && code.data) {
      clientQrStatus.value = 'found'
      console.log('✅ Клиент нашел QR:', code.data)
    } else {
      clientQrStatus.value = 'not_found'
      console.log('⚠️ Клиент не нашел QR')
    }
    
    URL.revokeObjectURL(url)
  } catch (error) {
    console.error('Ошибка клиентской проверки QR:', error)
  }
}

const uploadImage = async () => {
  if (!selectedFile.value) {
    alert('Выберите файл')
    return
  }

  // Предупреждение, если клиент не нашел QR
  if (clientQrStatus.value === 'not_found') {
    if (!confirm('⚠️ QR-код не найден на изображении. Всё равно загрузить?')) {
      return
    }
  }

  uploadStatus.value = 'uploading'
  statusMessage.value = 'Загрузка файла...'
  recognizedQr.value = null

  const formData = new FormData()
  formData.append('image', selectedFile.value)

  // Стабильный ключ попытки загрузки: если ответ потерян и представитель
  // повторяет загрузку того же файла в рамках этой сессии, сервер вернёт тот
  // же imageId и не создаст второе решение.
  if (!uploadRequestKey) {
    uploadRequestKey =
      (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + '-' + Math.random().toString(36).slice(2))
  }

  // try {
  //   await axios.post(`${API_URL}/upload`, formData, {
  //     headers: { 'Content-Type': 'multipart/form-data' }
  //   })
  //   uploadStatus.value = 'processing'
  //   statusMessage.value = 'Обработка на сервере...'
  // } catch (error) {
  //   uploadStatus.value = 'error'
  //   statusMessage.value = 'Ошибка загрузки'
  // }
  try {
    // const response = await axios.post(`${API_URL}/upload`, formData, {
    //   headers: { 'Content-Type': 'multipart/form-data' }
    // })
    const token = localStorage.getItem('token')

    const response = await axios.post(`${API_URL}/upload`, formData, {
      headers: {
        Authorization: token ? `Bearer ${token}` : '',
        'x-upload-request-id': uploadRequestKey || undefined
      }
    })
    // Запрос прошёл успешно — следующая загрузка получит новый ключ.
    uploadRequestKey = ''

    currentImageId = response.data.imageId

    uploadStatus.value = 'processing'
    statusMessage.value = 'Обработка на сервере...'

    // Запрашиваем статус по HTTP: результат может прийти раньше, чем мы
    // подпишемся на socket, или событие может потеряться. Дальше статус
    // периодически обновляется до терминального (см. startStatusPolling).
    startStatusPolling()
  } catch (error: any) {
    // 🚀 НОВАЯ ЛОГИКА ОБРАБОТКИ ОШИБОК
    if (error.response?.status === 409) {
      // Бэкенд сообщил, что решение уже существует
      uploadStatus.value = 'error'
      statusMessage.value = '⚠️ Решение уже загружено'
      uploadError.value = error.response.data.error || 'Эта задача уже была решена данной командой.'
      selectedFile.value = null // Сбрасываем файл, чтобы можно было выбрать другой (если это ошибка)
    } else {
      // Любая другая ошибка (сеть, 500, 401 и т.д.)
      uploadStatus.value = 'error'
      statusMessage.value = 'Ошибка загрузки'
      uploadError.value = 'Не удалось загрузить файл. Проверьте соединение или попробуйте позже.'
      console.error('Ошибка загрузки изображения:', error)
    }
  }
}

// onMounted(() => {
//   socket = io('http://localhost:3001')
//   socket.on('image_processed', (data) => {
//     if (data.status === 'ready') {
//       uploadStatus.value = 'success'
//       statusMessage.value = '✅ Готово! Работа отправлена жюри'
//       selectedFile.value = null
      
//       if (data.qrData) {
//         try {
//           const qrPayload = JSON.parse(data.qrData)
//           recognizedQr.value = {
//             multiplier: qrPayload.multiplier,
//             basePoints: qrPayload.basePoints,
//             taskTitle: qrPayload.taskTitle || `Задача ${qrPayload.taskId}`,
//             teamName: qrPayload.teamName || `Команда ${qrPayload.teamId}`
//           }
//         } catch {
//           recognizedQr.value = null
//         }
//       }
//     } else if (data.status === 'needs_rescan') {
//       uploadStatus.value = 'error'
//       statusMessage.value = '⚠️ QR-код не распознан сервером. Переснимите бланк.'
//       recognizedQr.value = null
//     } else {
//       uploadStatus.value = 'error'
//       statusMessage.value = '❌ Ошибка обработки'
//       recognizedQr.value = null
//     }
//   })
// })

// Применяет результат обработки к интерфейсу. Используется и для realtime-события,
// и для ответа HTTP-запроса статуса.
const applyImageResult = (data: { imageId?: string; status?: string }) => {
  if (!currentImageId || data.imageId !== currentImageId) {
    return
  }

  if (data.status === 'ready') {
    uploadStatus.value = 'success'
    statusMessage.value = '✅ Готово! Работа отправлена жюри'
    selectedFile.value = null
    recognizedQr.value = null
  } else if (data.status === 'needs_rescan') {
    uploadStatus.value = 'error'
    statusMessage.value = '⚠️ QR-код не распознан сервером. Переснимите бланк.'
    recognizedQr.value = null
  } else if (data.status === 'failed' || data.status === 'duplicate') {
    // 🚀 Единое понятное сообщение и для ошибок, и для дубликатов
    uploadStatus.value = 'error'
    statusMessage.value = '❌ Ошибка: возможно, это решение уже было загружено ранее, или QR-код поврежден.'
    uploadError.value = 'Повторная загрузка запрещена или не удалась'
    recognizedQr.value = null
  }
}

// Запрашивает статус текущего изображения по HTTP (Core проверяет права: владелец или админ).
const fetchImageStatus = async () => {
  if (!currentImageId) return
  try {
    const token = localStorage.getItem('token')
    const response = await axios.get(`${API_URL}/images/${currentImageId}/status`, {
      headers: { Authorization: token ? `Bearer ${token}` : '' },
    })
    applyImageResult(response.data)
    if (FINAL_STATUSES.includes(response.data.status)) {
      stopStatusPolling()
    }
  } catch (error) {
    // Сеть/сервер временно недоступны — попробуем в следующий раз.
    console.error('Не удалось получить статус изображения:', error)
  }
}

const startStatusPolling = () => {
  stopStatusPolling()
  fetchImageStatus()
  statusTimer = setInterval(fetchImageStatus, 5000)
}

const stopStatusPolling = () => {
  if (statusTimer) {
    clearInterval(statusTimer)
    statusTimer = null
  }
}

const submitManualCode = async () => {
  if (!currentImageId || !manualBlankCode.value.trim()) return

  isManualSubmitting.value = true
  uploadError.value = ''

  try {
    const token = localStorage.getItem('token')
    const response = await axios.post(
      `${API_URL}/images/${currentImageId}/manual-resolve`,
      { blankCode: manualBlankCode.value.trim() },
      { headers: { Authorization: token ? `Bearer ${token}` : '' } }
    )

    if (response.data.success) {
      uploadStatus.value = 'success'
      statusMessage.value = '✅ Бланк успешно привязан вручную! Работа отправлена жюри.'
      showManualEntry.value = false
      manualBlankCode.value = ''
      currentImageId = null // Сбрасываем, чтобы можно было загрузить следующий
      stopStatusPolling()
    }
  } catch (error: any) {
    uploadStatus.value = 'error'
    if (error.response?.status === 409) {
      uploadError.value = error.response.data.error || 'Это решение уже было загружено.'
      statusMessage.value = '⚠️ Дубликат'
    } else if (error.response?.status === 404) {
      uploadError.value = 'Бланк с таким кодом не найден. Проверьте правильность ввода.'
      statusMessage.value = '❌ Код не найден'
    } else {
      uploadError.value = 'Ошибка при привязке бланка. Попробуйте снова.'
      statusMessage.value = '❌ Ошибка сервера'
    }
  } finally {
    isManualSubmitting.value = false
  }
}

onMounted(() => {
  // Токен передаётся, чтобы Gateway поместил сокет в комнату владельца (user:<id>)
  // и персональные события image_processed доходили до этого пользователя.
  socket = io('http://localhost:3001', {
    auth: { token: localStorage.getItem('token') ?? '' },
  })

  socket.on('image_processed', applyImageResult)

  // После переподключения мог быть пропущен результат: синхронизируемся по HTTP.
  // Событие reconnect эмитит Manager (socket.io), поэтому слушаем socket.io.on
  // (socket.on('reconnect') в socket.io-client 4.x не срабатывает).
  socket.io.on('reconnect', () => {
    fetchImageStatus()
  })

  socket.on('connect_error', (error) => {
    console.error(
      'Ошибка подключения к Image Worker:',
      error.message
    )
  })
})

onUnmounted(() => {
  stopStatusPolling()
  socket?.disconnect()
})
</script>

<template>
  <div class="p-8 max-w-2xl mx-auto">
    <h1 class="text-3xl font-bold mb-6">📸 Загрузка бланков</h1>

    <div class="bg-blue-50 border border-blue-200 rounded-lg p-4 mb-6">
      <p class="text-blue-800 text-sm">
        <strong>Инструкция:</strong> сфотографируйте бланк с QR-кодом. 
        Система автоматически распознает данные из QR.
      </p>
    </div>

    <form @submit.prevent="uploadImage" class="space-y-4">
      <div>
        <label class="block font-semibold mb-2">Фото бланка:</label>
        <input 
          type="file" 
          accept="image/*" 
          capture="environment"
          @change="handleFileSelect"
          class="w-full p-3 border rounded bg-white"
          required
        />
        <p class="text-xs text-gray-500 mt-1">
          💡 Можно сделать фото прямо с камеры телефона
        </p>
      </div>

      <!-- 🚀 НОВЫЙ ИНДИКАТОР КЛИЕНТСКОЙ ПРОВЕРКИ -->
      <div v-if="clientQrStatus !== 'none'" class="p-3 rounded-lg border"
        :class="{
          'bg-green-50 border-green-300 text-green-800': clientQrStatus === 'found',
          'bg-yellow-50 border-yellow-300 text-yellow-800': clientQrStatus === 'not_found'
        }">
        <div class="flex items-center gap-2">
          <span class="text-xl">
            {{ clientQrStatus === 'found' ? '✅' : '⚠️' }}
          </span>
          <span class="text-sm font-medium">
            {{ clientQrStatus === 'found' 
              ? 'QR-код найден на изображении' 
              : 'QR-код не обнаружен. Убедитесь, что бланк сфотографирован целиком.' }}
          </span>
        </div>
      </div>

      <button 
        type="submit"
        :disabled="uploadStatus === 'uploading' || uploadStatus === 'processing'"
        class="w-full bg-blue-600 text-white py-3 rounded hover:bg-blue-700 disabled:bg-gray-400 disabled:cursor-not-allowed font-semibold"
      >
        📤 Загрузить бланк
      </button>
    </form>

    <!-- Статус обработки -->
    <div 
      v-if="statusMessage" 
      class="mt-6 p-4 rounded-lg border"
      :class="{
        'bg-blue-100 border-blue-300 text-blue-800': uploadStatus === 'uploading' || uploadStatus === 'processing',
        'bg-green-100 border-green-300 text-green-800': uploadStatus === 'success',
        'bg-red-100 border-red-300 text-red-800': uploadStatus === 'error'
      }"
    >
      <div class="flex items-center gap-2">
        <span class="text-2xl">
          {{ uploadStatus === 'uploading' ? '⏳' : 
             uploadStatus === 'processing' ? '⚙️' : 
             uploadStatus === 'success' ? '✅' : '❌' }}
        </span>
        <span>{{ statusMessage }}</span>
      </div>
    </div>

    <!-- 🚀 Детальное сообщение об ошибке (например, о дубликате) -->
    <div v-if="uploadError && uploadStatus === 'error'" class="mt-4 p-4 bg-yellow-50 border border-yellow-300 rounded-lg text-yellow-900">
      <div class="flex items-start gap-3">
        <span class="text-xl">⚠️</span>
        <div>
          <p class="font-semibold mb-1">Загрузка отклонена:</p>
          <p class="text-sm">{{ uploadError }}</p>
        </div>
      </div>
    </div>

    <!-- 📝 Кнопка и форма для ручного ввода (показывается, если есть текущее изображение или произошла ошибка) -->
    <div class="mt-6 text-center border-t pt-4">
      <button
        @click="showManualEntry = !showManualEntry"
        class="text-sm text-blue-600 hover:text-blue-800 underline font-medium flex items-center justify-center gap-1 mx-auto"
      >
        <span>📝</span> Ввести код бланка вручную (если QR не читается)
      </button>

      <div v-if="showManualEntry" class="mt-4 p-4 bg-blue-50 border border-blue-200 rounded-lg text-left">
        <label class="block text-sm font-semibold text-gray-800 mb-2">
          Введите код, напечатанный на бланке:
        </label>
        <div class="flex gap-2">
          <input
            v-model="manualBlankCode"
            type="text"
            placeholder="Например: 45989"
            class="flex-1 p-2 border border-gray-300 rounded focus:ring-2 focus:ring-blue-500 focus:border-blue-500 outline-none"
            @keyup.enter="submitManualCode"
          />
          <button
            @click="submitManualCode"
            :disabled="isManualSubmitting || !manualBlankCode.trim()"
            class="px-4 py-2 bg-green-600 text-white rounded hover:bg-green-700 disabled:bg-gray-400 disabled:cursor-not-allowed font-medium transition-colors"
          >
            {{ isManualSubmitting ? 'Привязка...' : 'Привязать' }}
          </button>
        </div>
        <p class="text-xs text-gray-600 mt-2">
          💡 Система найдёт команду и задачу по этому коду и привяжет их к загруженному выше фото.
        </p>
      </div>
    </div>

    <!-- Распознанные данные из QR (серверная проверка) -->
    <div v-if="recognizedQr && uploadStatus === 'success'" class="mt-6 p-6 bg-green-50 border-2 border-green-300 rounded-lg">
      <h4 class="font-bold text-green-800 mb-3 text-lg">📋 Распознанные данные (сервер):</h4>
      <div class="space-y-2 text-green-900">
        <p><strong>Задача:</strong> {{ recognizedQr.taskTitle }}</p>
        <p><strong>Команда:</strong> {{ recognizedQr.teamName }}</p>
        <p><strong>Множитель:</strong> ×{{ recognizedQr.multiplier }}</p>
        <p><strong>Базовые баллы:</strong> {{ recognizedQr.basePoints }}</p>
        <div class="mt-3 pt-3 border-t border-green-300">
          <p class="font-bold text-xl">
            Макс. за задачу: {{ recognizedQr.multiplier * recognizedQr.basePoints }} баллов
          </p>
        </div>
      </div>
    </div>
  </div>
</template>