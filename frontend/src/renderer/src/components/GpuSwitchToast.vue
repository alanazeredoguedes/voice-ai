<script setup lang="ts">
import { onUnmounted, ref } from 'vue'
import { onWsMessage } from '../api/ws'
import { useSettingsStore } from '../stores/settings'
import { useStatusStore } from '../stores/status'

/**
 * Aviso flutuante (em qualquer aba) quando outro programa troca o modelo pela API /gpu (ex.: para liberar a
 * placa de vídeo). Também atualiza as Configurações na tela, porque a troca fica salva.
 */
const settings = useSettingsStore()
const status = useStatusStore()
const toast = ref<{ text: string; model: string } | null>(null)
let timer: ReturnType<typeof setTimeout> | null = null

function chime(): void {
  try {
    const ctx = new AudioContext()
    const osc = ctx.createOscillator()
    const gain = ctx.createGain()
    osc.frequency.value = 880
    gain.gain.setValueAtTime(0.0001, ctx.currentTime)
    gain.gain.exponentialRampToValueAtTime(0.06, ctx.currentTime + 0.02)
    gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.35)
    osc.connect(gain).connect(ctx.destination)
    osc.start()
    osc.stop(ctx.currentTime + 0.36)
    osc.onended = () => void ctx.close()
  } catch {
    /* sem áudio: só o aviso visual */
  }
}

const unsub = onWsMessage((e) => {
  if (e.type !== 'gpu_model_switch') return
  toast.value = { text: e.text ?? 'Modelo trocado', model: e.model ?? '' }
  chime()
  void settings.fetchSettings()
  hideLater(8000)
})

// some depois de um tempo, mas só quando o modelo novo já terminou de carregar
function hideLater(ms: number): void {
  if (timer) clearTimeout(timer)
  timer = setTimeout(() => {
    if (status.engineLoading) hideLater(2000)
    else toast.value = null
  }, ms)
}
onUnmounted(() => {
  unsub()
  if (timer) clearTimeout(timer)
})
</script>

<template>
  <Teleport to="body">
    <Transition name="gpu-toast">
      <div
        v-if="toast"
        class="fixed top-4 right-4 z-[130] w-80 rounded-xl border border-indigo-500/40 bg-slate-900/95 px-4 py-3 shadow-xl shadow-black/40"
      >
        <div class="flex items-start gap-3">
          <svg class="w-5 h-5 text-indigo-400 flex-shrink-0 mt-0.5" fill="none" stroke="currentColor" stroke-width="1.5" viewBox="0 0 24 24">
            <path stroke-linecap="round" stroke-linejoin="round" d="M7.5 21L3 16.5m0 0L7.5 12M3 16.5h13.5m0-13.5L21 7.5m0 0L16.5 12M21 7.5H7.5" />
          </svg>
          <div class="min-w-0 flex-1">
            <p class="text-sm font-medium text-slate-100">Troca de modelo pela API</p>
            <p class="text-xs text-slate-400 mt-0.5">{{ toast.text }}</p>
            <p v-if="status.engineLoading" class="text-xs text-indigo-300 mt-1.5">
              {{ status.engineLoading.phase || 'Carregando' }}…
            </p>
            <p v-else class="text-xs text-emerald-400 mt-1.5">{{ toast.model }} pronto</p>
          </div>
          <button class="text-slate-500 hover:text-slate-200 text-xs" title="Fechar" @click="toast = null">✕</button>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.gpu-toast-enter-active,
.gpu-toast-leave-active {
  transition: opacity 0.2s, transform 0.2s;
}
.gpu-toast-enter-from,
.gpu-toast-leave-to {
  opacity: 0;
  transform: translateY(-6px);
}
</style>
