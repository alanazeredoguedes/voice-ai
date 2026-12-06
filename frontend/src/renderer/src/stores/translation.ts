import { defineStore } from 'pinia'
import { computed, ref, watch } from 'vue'
import type { TranslatePackage, TranslateRuntime } from '../types'
import { getTranslatePackages, getTranslateRuntime, loadTranslateRuntime, unloadTranslateRuntime } from '../api'

export const useTranslationStore = defineStore('translation', () => {
  const packages = ref<TranslatePackage[]>([])
  // última escolha fica salva (vale entre aberturas do app)
  const saved = (key: string, fallback: string): string => {
    try {
      return localStorage.getItem(key) || fallback
    } catch {
      return fallback
    }
  }
  const fromCode = ref(saved('translate.from', 'en'))
  const toCode = ref(saved('translate.to', 'pb'))
  watch([fromCode, toCode], ([f, t]) => {
    try {
      localStorage.setItem('translate.from', f)
      localStorage.setItem('translate.to', t)
    } catch {
      /* sem armazenamento: só não lembra */
    }
  })
  const lastInput = ref('')
  const lastOutput = ref('')
  const loading = ref(false)
  // modelo de tradução na memória (placa de vídeo ou processador): só carrega quando a pessoa pede
  const runtime = ref<TranslateRuntime | null>(null)
  const runtimeBusy = ref(false)  // esperando a resposta de carregar/liberar
  const runtimeError = ref<string | null>(null)
  const loaded = computed(() => !!runtime.value?.loaded)

  function setRuntime(r: TranslateRuntime): void {
    runtime.value = r
  }

  async function fetchRuntime(): Promise<void> {
    try {
      runtime.value = await getTranslateRuntime()
    } catch {
      /* backend sem o motor de tradução: a tela já avisa pelos pacotes */
    }
  }

  function errText(e: unknown, fallback: string): string {
    const r = (e as { response?: { data?: { detail?: unknown } } }).response
    return typeof r?.data?.detail === 'string' ? r.data.detail : fallback
  }

  async function loadModel(gpu: boolean): Promise<void> {
    runtimeBusy.value = true
    runtimeError.value = null
    try {
      runtime.value = await loadTranslateRuntime(gpu, fromCode.value, toCode.value)
    } catch (e: unknown) {
      runtimeError.value = errText(e, 'Não deu para carregar o modelo de tradução')
    } finally {
      runtimeBusy.value = false
    }
  }

  async function unloadModel(): Promise<void> {
    runtimeBusy.value = true
    runtimeError.value = null
    try {
      runtime.value = await unloadTranslateRuntime()
    } catch (e: unknown) {
      runtimeError.value = errText(e, 'Não deu para liberar a memória')
    } finally {
      runtimeBusy.value = false
    }
  }

  const installedPairs = computed(() => packages.value.filter(p => p.installed))
  const hasAnyInstalled = computed(() => installedPairs.value.length > 0)

  const canTranslate = computed(() =>
    installedPairs.value.some(p => p.from_code === fromCode.value && p.to_code === toCode.value)
  )

  /**
   * Com algum modelo instalado, os dois seletores sempre ficam preenchidos com um par que existe: mantém a
   * escolha atual se ela vale; senão prefere inglês → português do Brasil, depois português, depois o primeiro.
   */
  function ensureSelection(): void {
    const pairs = installedPairs.value
    if (!pairs.length) return
    const valid = (f: string, t: string): boolean => pairs.some((p) => p.from_code === f && p.to_code === t)
    if (valid(fromCode.value, toCode.value)) return
    // mesmo idioma de origem, outro destino
    const sameFrom = pairs.filter((p) => p.from_code === fromCode.value)
    const prefer = ['pb', 'pt']
    const pickTo = (list: typeof pairs) => prefer.map((c) => list.find((p) => p.to_code === c)).find(Boolean) ?? list[0]
    if (sameFrom.length) {
      toCode.value = pickTo(sameFrom)!.to_code
      return
    }
    const fromEn = pairs.filter((p) => p.from_code === 'en')
    const pair = fromEn.length ? pickTo(fromEn)! : pickTo(pairs)!
    fromCode.value = pair.from_code
    toCode.value = pair.to_code
  }

  async function fetchPackages(): Promise<void> {
    loading.value = true
    try {
      packages.value = await getTranslatePackages()
      ensureSelection()
    } finally {
      loading.value = false
    }
  }

  function markInstalled(from: string, to: string): void {
    const pkg = packages.value.find(p => p.from_code === from && p.to_code === to)
    if (pkg) pkg.installed = true
    ensureSelection()
  }

  function markRemoved(from: string, to: string): void {
    const pkg = packages.value.find(p => p.from_code === from && p.to_code === to)
    if (pkg) pkg.installed = false
    ensureSelection()
  }

  return {
    packages,
    fromCode,
    toCode,
    lastInput,
    lastOutput,
    loading,
    runtime,
    runtimeBusy,
    runtimeError,
    loaded,
    setRuntime,
    fetchRuntime,
    loadModel,
    unloadModel,
    installedPairs,
    hasAnyInstalled,
    canTranslate,
    fetchPackages,
    markInstalled,
    markRemoved,
    ensureSelection,
  }
})
