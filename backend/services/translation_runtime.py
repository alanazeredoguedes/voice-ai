"""Modelo de tradução (Argos) na memória só quando a pessoa pede.

A tradução é pouco usada, então não fica ocupando a placa de vídeo: a aba Traduzir mostra um botão
"Carregar" e só então o modelo vai para a placa (ou para o processador, se a pessoa preferir). Um botão
solta a memória, e depois de IDLE_UNLOAD_S sem traduzir nada ela é solta sozinha.

Só o modelo de tradução (ctranslate2) vai para a placa. A separação de frases (stanza/minisbd) fica sempre
no processador: com ela na placa, o torch iniciava o CUDA dele à parte e prendia memória até fechar o app.
"""
from __future__ import annotations

import gc
import threading
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager

IDLE_UNLOAD_S = 15 * 60


class NotLoaded(Exception):
    pass


class Busy(Exception):
    pass


class TranslationRuntime:
    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._device: str | None = None  # None = não carregado
        self._loading = False
        self._active = 0  # traduções em andamento (não dá para soltar o modelo no meio)
        self._last_used = 0.0
        self._watcher: threading.Thread | None = None
        self._listener: Callable[[dict], None] | None = None
        self._gpu: bool | None = None

    # ---------- estado ----------
    def set_listener(self, fn: Callable[[dict], None]) -> None:
        """Avisa a tela (WebSocket) quando o modelo carrega ou é solto (inclusive sozinho, por falta de uso)."""
        self._listener = fn

    def _notify(self) -> None:
        if self._listener:
            try:
                self._listener({"type": "translate_runtime", "runtime": self.status()})
            except Exception:
                pass

    def gpu_available(self) -> bool:
        if self._gpu is None:
            try:
                import ctranslate2

                self._gpu = ctranslate2.get_cuda_device_count() > 0
            except Exception:
                self._gpu = False
        return self._gpu

    def status(self) -> dict:
        return {
            "loaded": self._device is not None,
            "device": self._device,
            "loading": self._loading,
            "busy": self._active > 0,
            "gpu_available": self.gpu_available(),
            "idle_unload_s": IDLE_UNLOAD_S,
        }

    # ---------- carregar / soltar ----------
    def load(self, prefer_gpu: bool, warm: tuple[str, str] | None = None) -> dict:
        """Escolhe onde o modelo roda e já carrega o par de idiomas `warm` (os outros carregam no 1º uso)."""
        device = "cuda" if prefer_gpu and self.gpu_available() else "cpu"
        with self._lock:
            if self._device is not None and self._device != device:
                self._unload_locked()
            self._loading = True
        self._notify()
        try:
            if device == "cuda":
                from .speech_engine import SpeechEngine

                SpeechEngine._preload_nvidia_libs()  # cuBLAS/cuDNN (o Whisper pode estar na CPU)
            with self._lock:
                self._device = device
                if warm:
                    try:
                        self._prepare(self._translation(*warm))
                    except ValueError:
                        pass  # par não instalado: carrega quando a pessoa escolher um que exista
                self._last_used = time.monotonic()
        except Exception:
            with self._lock:
                self._unload_locked()
            raise
        finally:
            self._loading = False
        self._start_watcher()
        self._notify()
        return self.status()

    def unload(self) -> dict:
        with self._lock:
            if self._active:
                raise Busy()
            self._unload_locked()
        self._notify()
        return self.status()

    def _unload_locked(self) -> None:
        self._device = None
        try:
            import argostranslate.translate as at
        except Exception:
            return
        for item in list(at.installed_translates):
            self._release(getattr(item, "cached_translation", None))
        at.installed_translates.clear()
        at.get_installed_languages.cache_clear()
        gc.collect()

    def _release(self, t) -> None:
        if t is None:
            return
        for attr in ("underlying", "t1", "t2"):
            self._release(getattr(t, attr, None))
        translator = getattr(t, "translator", None)
        if translator is not None:
            try:
                translator.unload_model()
            except Exception:
                pass
            t.translator = None
        sentencizer = getattr(t, "sentencizer", None)
        if sentencizer is not None:
            for attr in ("stanza_pipeline", "detector", "nlp"):
                if hasattr(sentencizer, attr):
                    setattr(sentencizer, attr, None)

    # ---------- uso ----------
    def _translation(self, from_code: str, to_code: str):
        import argostranslate.translate as at

        try:
            t = at.get_translation_from_codes(from_code, to_code)
        except Exception:
            t = None
        if t is None:
            raise ValueError(f"Modelo {from_code}→{to_code} não está instalado")
        return t

    def _prepare(self, t) -> None:
        """Cria o tradutor do ctranslate2 no dispositivo escolhido. O Argos criaria no `settings.device`, que
        também liga a separação de frases na placa; por isso o tradutor é criado aqui e o settings fica na CPU."""
        import argostranslate.settings as settings

        settings.device = "cpu"
        for attr in ("underlying", "t1", "t2"):
            sub = getattr(t, attr, None)
            if sub is not None:
                self._prepare(sub)
        pkg = getattr(t, "pkg", None)
        if pkg is not None and hasattr(t, "translator") and t.translator is None:
            import ctranslate2

            t.translator = ctranslate2.Translator(
                str(pkg.package_path / "model"),
                device=self._device,
                inter_threads=settings.inter_threads,
                intra_threads=settings.intra_threads,
                compute_type=settings.compute_type,
            )

    @contextmanager
    def use(self, from_code: str, to_code: str) -> Iterator[object]:
        """Tradução pronta para usar (`.translate(texto)`). Erro NotLoaded se o modelo não foi carregado."""
        with self._lock:
            if self._device is None:
                raise NotLoaded()
            t = self._translation(from_code, to_code)
            self._prepare(t)
            self._active += 1
        try:
            yield t
        finally:
            with self._lock:
                self._active -= 1
                self._last_used = time.monotonic()

    # ---------- soltar sozinho por falta de uso ----------
    def _start_watcher(self) -> None:
        if self._watcher and self._watcher.is_alive():
            return
        self._watcher = threading.Thread(target=self._watch, daemon=True)
        self._watcher.start()

    def _watch(self) -> None:
        while True:
            time.sleep(30)
            with self._lock:
                if self._device is None:
                    return
                if self._active or time.monotonic() - self._last_used < IDLE_UNLOAD_S:
                    continue
                self._unload_locked()
            print(f"[translate] {IDLE_UNLOAD_S // 60} min sem traduzir: modelo solto da memória", flush=True)
            self._notify()
            return


runtime = TranslationRuntime()
