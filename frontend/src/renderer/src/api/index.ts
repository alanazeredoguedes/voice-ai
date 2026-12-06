import axios from 'axios'
import type { Settings, LogsPage, EdgeVoice, ElevenLabsVoice, SystemLogEntry } from '../types'
import { BACKEND_URL } from './port'
import { syslog } from '../utils/syslog'

const BASE_URL = BACKEND_URL

const http = axios.create({ baseURL: BASE_URL, timeout: 15000 })

// toda chamada ao backend que falha vai para o log do sistema (inclusive "backend não respondeu")
http.interceptors.response.use(undefined, (err: unknown) => {
  if (axios.isCancel(err)) return Promise.reject(err)
  const e = err as { config?: { method?: string; url?: string }; response?: { status: number; data?: unknown }; code?: string; message?: string }
  const where = `${(e.config?.method ?? '?').toUpperCase()} ${e.config?.url ?? '?'}`
  if (e.response) {
    const data = e.response.data as { detail?: unknown } | undefined
    const detail = data?.detail !== undefined ? (typeof data.detail === 'string' ? data.detail : JSON.stringify(data.detail)) : ''
    syslog(e.response.status >= 500 ? 'error' : 'warn', 'api', `${where} → ${e.response.status}${detail ? `: ${detail.slice(0, 500)}` : ''}`)
  } else if (e.code === 'ECONNABORTED') {
    syslog('error', 'api', `${where} → o backend não respondeu a tempo (${e.message ?? 'timeout'})`)
  } else {
    syslog('error', 'api', `${where} → sem resposta do backend (${e.code ?? ''} ${e.message ?? ''})`.trim())
  }
  return Promise.reject(err)
})

export async function getSettings(): Promise<Settings> {
  const { data } = await http.get('/settings')
  return data
}

export async function updateSettings(patch: Partial<Settings>): Promise<Settings> {
  const { data } = await http.put('/settings', patch)
  return data
}

export async function getLogs(limit = 100, offset = 0, mode?: 'transcription' | 'ai' | 'file'): Promise<LogsPage> {
  const { data } = await http.get('/logs', { params: { limit, offset, mode } })
  return data
}

export async function clearLogs(): Promise<void> {
  await http.delete('/logs')
}

export async function getSystemLogs(since = 0): Promise<{ items: SystemLogEntry[]; file: string }> {
  const { data } = await http.get('/logs/system', { params: { since } })
  return data
}

/** O arquivo sistema.log inteiro (inclui sessões anteriores). */
export async function getSystemLogFile(): Promise<string> {
  const { data } = await http.get('/logs/system/file', { responseType: 'text', timeout: 30000 })
  return data
}

export async function clearSystemLogs(): Promise<void> {
  await http.delete('/logs/system')
}

export async function getEdgeVoices(): Promise<EdgeVoice[]> {
  const { data } = await http.get('/voices/edge')
  return data
}

export async function fetchElevenLabsVoices(apiKey: string): Promise<ElevenLabsVoice[]> {
  const { data } = await http.post('/voices/elevenlabs/fetch', { api_key: apiKey })
  return data
}

export async function restartEngine(): Promise<void> {
  await http.post('/engine/restart')
}

export interface HotkeyStatus {
  wayland: boolean
  /** "evdev" = leitura direta (Wayland), "pynput" = normal (X11/Windows) */
  method: string
  needs_permission: boolean
  devices: number
  readable: number
}

export async function getHotkeyStatus(): Promise<HotkeyStatus> {
  const { data } = await http.get('/hotkeys/status')
  return data
}

/** Pede a senha do sistema e libera os atalhos globais no Wayland. Espera a pessoa digitar (até 3 min). */
export async function grantHotkeyAccess(): Promise<HotkeyStatus & { ok: boolean; message: string }> {
  const { data } = await http.post('/hotkeys/grant-access', null, { timeout: 200000 })
  return data
}

export async function captureHotkey(): Promise<string> {
  const { data } = await http.post('/hotkeys/capture', null, { timeout: 12000 })
  return data.hotkey
}

export interface TranscribeResult {
  text: string
  duration_s: number
  proc_s: number
  model: string
  device: string
}

export async function getTranslatePackages(): Promise<import('../types').TranslatePackage[]> {
  const { data } = await http.get('/translate/packages')
  return data
}

export async function installTranslatePackage(from_code: string, to_code: string): Promise<void> {
  await http.post('/translate/packages/install', { from_code, to_code })
}

export async function removeTranslatePackage(from_code: string, to_code: string): Promise<void> {
  await http.delete(`/translate/packages/${from_code}/${to_code}`)
}

export async function getTranslateRuntime(): Promise<import('../types').TranslateRuntime> {
  const { data } = await http.get('/translate/runtime')
  return data
}

/** Carrega o modelo de tradução (gpu = na placa de vídeo) já com o par de idiomas escolhido */
export async function loadTranslateRuntime(
  gpu: boolean,
  from_code?: string,
  to_code?: string,
): Promise<import('../types').TranslateRuntime> {
  const { data } = await http.post('/translate/runtime/load', { gpu, from_code, to_code }, { timeout: 180000 })
  return data
}

export async function unloadTranslateRuntime(): Promise<import('../types').TranslateRuntime> {
  const { data } = await http.post('/translate/runtime/unload')
  return data
}

export async function translateText(
  text: string,
  from_code: string,
  to_code: string
): Promise<{ translated: string; from_code: string; to_code: string }> {
  const { data } = await http.post('/translate/text', { text, from_code, to_code })
  return data
}

export async function listFileTranslations(): Promise<import('../types').FileTranslation[]> {
  const { data } = await http.get('/translate/files')
  return data
}

export async function startFileTranslation(
  file: File,
  from_code: string,
  to_code: string
): Promise<import('../types').FileTranslation> {
  const form = new FormData()
  form.append('file', file, file.name)
  form.append('from_code', from_code)
  form.append('to_code', to_code)
  const { data } = await http.post('/translate/files', form, {
    headers: { 'Content-Type': 'multipart/form-data' },
    timeout: 300000
  })
  return data
}

export async function deleteAllFileTranslations(): Promise<void> {
  await http.delete('/translate/files')
}

export async function deleteFileTranslation(id: string): Promise<void> {
  await http.delete(`/translate/files/${id}`)
}

/** Imagem de uma página do PDF (original ou traduzido), para comparar lado a lado */
export function fileTranslationPreviewUrl(
  id: string,
  page: number,
  which: 'original' | 'translated',
  scale = 1.4,
  rotate = 0,
  theme: PdfTheme = 'original'
): string {
  return `${BASE_URL}/translate/files/${id}/preview?page=${page}&which=${which}&scale=${scale}&rotate=${rotate}&theme=${theme}`
}

export type PdfTheme = 'original' | 'dark'

/** Tamanho de cada página do PDF traduzido, em pontos ([largura, altura]) */
export async function getFileTranslationPageSizes(id: string): Promise<number[][]> {
  const { data } = await http.get(`/translate/files/${id}/pages`)
  return data.sizes
}

/** Caminho do arquivo traduzido no tema escolhido (o escuro é gerado na primeira vez, só PDF) */
export async function getFileTranslationPath(id: string, theme: PdfTheme): Promise<{ path: string; name: string }> {
  const { data } = await http.get(`/translate/files/${id}/file`, { params: { theme }, timeout: 300000 })
  return data
}

export async function listChats(): Promise<import('../types').ChatList> {
  const { data } = await http.get('/chat/chats')
  return data
}

export async function createChat(name: string, systemPrompt = ''): Promise<import('../types').Chat> {
  const { data } = await http.post('/chat/chats', { name, system_prompt: systemPrompt })
  return data
}

export async function updateChat(
  id: number,
  patch: { name?: string; system_prompt?: string }
): Promise<import('../types').Chat> {
  const { data } = await http.patch(`/chat/chats/${id}`, patch)
  return data
}

export async function deleteChat(id: number): Promise<{ active_id: number }> {
  const { data } = await http.delete(`/chat/chats/${id}`)
  return data
}

export async function activateChat(id: number): Promise<void> {
  await http.post(`/chat/chats/${id}/activate`)
}

export async function getChatMessages(chatId: number): Promise<import('../types').ChatMessage[]> {
  const { data } = await http.get(`/chat/chats/${chatId}/messages`)
  return data
}

export async function sendChatMessage(
  chatId: number,
  text: string,
  attachments: { name: string; mime: string; data: string }[] = []
): Promise<{ user_message_id: number; files: { id: string }[] }> {
  const { data } = await http.post(`/chat/chats/${chatId}/message`, { text, attachments }, { timeout: 60000 })
  return data
}

/** endereço de um arquivo anexado a uma mensagem (a tela mostra a miniatura no histórico) */
export function chatFileUrl(chatId: number, fileId: string): string {
  return `${BASE_URL}/chat/chats/${chatId}/files/${fileId}`
}

/** Busca de novo as imagens de UM bloco da resposta. Sem `note`: repesquisar; com texto: refinar. */
export async function refreshMediaGroup(
  messageId: number,
  groupId: string,
  note = '',
  signal?: AbortSignal
): Promise<{ ok: boolean; error?: string; group?: import('../types').MediaGroup }> {
  const { data } = await http.post(`/chat/messages/${messageId}/media/${groupId}/refresh`, { note }, { timeout: 120000, signal })
  return data
}

/** Transcreve uma fala curta gravada na tela (refinar por voz). Não fica no histórico. */
export async function transcribeVoiceNote(blob: Blob): Promise<string> {
  const form = new FormData()
  form.append('file', blob, 'voz.webm')
  const { data } = await http.post('/transcribe/voice-note', form, {
    headers: { 'Content-Type': 'multipart/form-data' },
    timeout: 60000
  })
  return String(data?.text ?? '').trim()
}

/** A IA (Sonnet) escreve o system prompt de um chat. Com `current`, ajusta esse prompt conforme `description`. */
export async function generateSystemPrompt(description: string, current = '', signal?: AbortSignal): Promise<string> {
  const { data } = await http.post('/chat/system-prompt/generate', { description, current }, { timeout: 150000, signal })
  if (!data?.ok) throw new Error(data?.error || 'Não consegui criar o prompt agora')
  return String(data.prompt)
}

export async function clearChatMessages(chatId: number): Promise<void> {
  await http.delete(`/chat/chats/${chatId}/messages`)
}

export async function deleteChatMessage(id: number): Promise<void> {
  await http.delete(`/chat/messages/${id}`)
}

export interface MediaTestResult {
  ok: boolean
  count?: number
  ms?: number
  sample?: string
  error?: string
}

/** Busca de teste num provedor de mídia (sem fallback). `serperKey` testa uma chave antes de salvar. */
export async function testMediaProvider(
  provider: 'duckduckgo' | 'serper' | 'youtube',
  serperKey?: string
): Promise<MediaTestResult> {
  const { data } = await http.post(
    '/media/test',
    { provider, serper_api_key: serperKey },
    { timeout: 30000 }
  )
  return data
}

/** Fala o texto de novo. `ref` identifica a mensagem (o ícone dela pisca enquanto fala). */
/** Fala de novo uma resposta. Com `message_id` (e trecho start/end no texto), usa os áudios salvos no disco. */
export async function replaySpeech(
  text: string,
  ref?: string,
  range?: { message_id?: number; start?: number; end?: number | null }
): Promise<{ ok: boolean; reason?: string }> {
  const { data } = await http.post('/engine/tts/speak', { text, ref, ...range })
  return data
}

// ---------- Armazenamento ----------
export async function getStorage(): Promise<import('../types').StorageInfo> {
  const { data } = await http.get('/storage', { timeout: 60000 })
  return data
}

export async function getStorageLibraries(): Promise<import('../types').LibraryUsage[]> {
  const { data } = await http.get('/storage/libraries')
  return data
}

export async function clearAllSpeechCache(): Promise<void> {
  await http.delete('/storage/speech-cache')
}

export async function clearChatSpeechCache(chatId: number): Promise<void> {
  await http.delete(`/chat/chats/${chatId}/speech-cache`)
}

export interface EngineLoading {
  loading: boolean
  progress: number
  phase: string
  model?: string
  device?: string
  /** segundos desde o início do carregamento */
  elapsed?: number
  /** passou bastante do tempo normal: a tela mostra o tempo em vez da % */
  slow?: boolean
}

export interface EngineStatus {
  ready: boolean
  model: string | null
  device: string | null
  /** andamento do carregamento do modelo */
  loading?: EngineLoading | null
}

/** Estado do Whisper (a engine reinicia sozinha ao trocar modelo/dispositivo). */
export async function getEngineStatus(): Promise<EngineStatus> {
  const { data } = await http.get('/engine/status')
  return data
}

/** Créditos restantes no Serper. Sem `key`, usa a chave salva. */
export async function getSerperBalance(key?: string): Promise<{ ok: boolean; balance?: number; error?: string }> {
  const { data } = await http.post('/media/serper/balance', { serper_api_key: key ?? null })
  return data
}

export interface ElevenLabsUsage {
  ok: boolean
  used?: number
  limit?: number
  remaining?: number
  tier?: string
  reset_unix?: number
  error?: string
}

/** Créditos do mês na conta ElevenLabs. */
export async function getElevenLabsUsage(apiKey: string): Promise<ElevenLabsUsage> {
  const { data } = await http.post('/voices/elevenlabs/usage', { api_key: apiKey })
  return data
}

/** Para a fala atual (resposta ao vivo ou repetição), sem cancelar o texto. */
export async function stopSpeech(): Promise<void> {
  await http.post('/engine/tts/stop')
}

export async function getTtsMuted(): Promise<boolean> {
  const { data } = await http.get<{ muted: boolean }>('/engine/tts/muted')
  return data.muted
}

export async function setTtsMuted(muted: boolean): Promise<void> {
  await http.put('/engine/tts/muted', { muted })
}

export async function getTtsVolume(): Promise<number> {
  const { data } = await http.get<{ volume: number }>('/engine/tts/volume')
  return data.volume
}

export async function setTtsVolume(volume: number): Promise<void> {
  await http.put('/engine/tts/volume', { volume })
}

export async function getTtsSpeed(): Promise<number> {
  const { data } = await http.get<{ speed: number }>('/engine/tts/speed')
  return data.speed
}

/** Velocidade da fala (0.5 a 3.0); devolve o valor aplicado */
export async function setTtsSpeed(speed: number): Promise<number> {
  const { data } = await http.put<{ speed: number }>('/engine/tts/speed', { speed })
  return data.speed
}

export async function getWhisperModels(): Promise<import('../types').WhisperModel[]> {
  const { data } = await http.get('/models')
  return data
}

export async function downloadWhisperModel(id: string): Promise<void> {
  await http.post(`/models/${id}/download`)
}

export async function deleteWhisperModel(id: string): Promise<void> {
  await http.delete(`/models/${id}`)
}

export async function cancelTranscription(): Promise<void> {
  await http.post('/transcribe/cancel')
}

export async function transcribeFile(file: File): Promise<TranscribeResult> {
  const form = new FormData()
  form.append('file', file)
  const { data } = await http.post('/transcribe/file', form, {
    headers: { 'Content-Type': 'multipart/form-data' },
    timeout: 600_000, // 10 min para arquivos longos
  })
  return data
}

// ---------- Testar desempenho ----------
export async function getBenchmarkInfo(): Promise<import('../types').BenchmarkInfo> {
  const { data } = await http.get('/benchmark/info')
  return data
}

export async function runBenchmark(body: {
  models: string[]
  devices: string[]
  audios: { id: string; minutes: number }[]
  modes: string[]
}): Promise<import('../types').BenchmarkJob> {
  const { data } = await http.post('/benchmark/run', body)
  return data
}

export async function cancelBenchmark(): Promise<void> {
  await http.post('/benchmark/cancel')
}

export function benchmarkAudioUrl(id: string): string {
  return `${BASE_URL}/benchmark/audio/${encodeURIComponent(id)}`
}

/** Trechos [início, fim) do texto de uma resposta que já têm áudio salvo no computador */
/** Modelo do Claude escolhido no app e o nome real de cada escolha (de quando já respondeu). */
export async function getClaudeModel(): Promise<{ selected: string; options: string[]; resolved: Record<string, string> }> {
  const { data } = await http.get('/chat/model')
  return data
}

export async function getAudioRanges(messageId: number): Promise<{ ranges: [number, number][]; audio_pct: number }> {
  const { data } = await http.get(`/chat/messages/${messageId}/audio-ranges`)
  return data
}
