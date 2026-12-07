"""Testes do /gpu/restaurar quando falta memória na placa de vídeo (sem placa de verdade: tudo simulado).

Rodar (na raiz do projeto): ``backend/venv/bin/python -m backend.tests.test_gpu_restaurar``
"""

import asyncio
import queue
import threading
import time

from backend.routes import gpu

MEMORIA_LIVRE = {"ok": False}  # o large só carrega quando "há memória"


class Thread:
    def __init__(self, viva):
        self.viva = viva

    def is_alive(self):
        return self.viva


class Engine:
    def __init__(self, modelo, pronto):
        self._model_size = modelo
        self._loaded_device = "cuda"
        self.ready = pronto
        self._recording = False
        self._infer_lock = threading.Lock()
        self._segment_queue = queue.Queue()


class State:
    def emit(self, _):
        pass


class Orch:
    def __init__(self, modelo):
        self.settings = {"model": modelo, "device": "auto"}
        self.state = State()
        self.engine = Engine(modelo, True)
        self._engine_thread = Thread(True)

    async def apply_settings(self, patch):
        self.settings.update(patch)
        m = patch["model"]
        carrega = m == "tiny" or MEMORIA_LIVRE["ok"]
        self.engine = Engine(m, carrega)
        self._engine_thread = Thread(carrega)  # sem memória: a thread de carga morre (CUDA out of memory)


async def _salvar(_):
    pass


def _preparar():
    gpu.save_settings = _salvar
    gpu._vram_mib = lambda: 100
    gpu._baixados = lambda: ["tiny", "large-v3-turbo"]
    gpu._modelo_leve = lambda: "tiny"
    gpu._modelo_restaurar = lambda: "large-v3-turbo"
    gpu.system_log.log = lambda *a, **k: None
    gpu._reduzido = None
    gpu._vigia = None


async def _cenario():
    _preparar()
    orch = Orch("large-v3-turbo")
    # reduz (simula o pedido do tradutor)
    gpu._reduzido = {"cliente": "translate-hq", "desde": time.time(), "expira": time.time() + 300,
                     "modelo": "tiny", "anterior": "large-v3-turbo"}
    orch.settings["model"] = "tiny"
    orch.engine = Engine("tiny", True)

    # 1) sem memória: não fica sem modelo, volta para o tiny e continua reduzido
    MEMORIA_LIVRE["ok"] = False
    res = await gpu._restaurar(orch, "translate-hq", "teste")
    assert res["erro"] == "sem_memoria", res
    assert res["nao_carregou"] == "large-v3-turbo", res
    assert orch.engine._model_size == "tiny" and orch.engine.ready, "ficou sem modelo"
    assert gpu._reduzido is not None and gpu._reduzido["anterior"] == "large-v3-turbo", "deveria continuar reduzido"
    assert res["modo"] == "reduzido"

    # 2) com memória: a próxima tentativa volta ao large e sai do modo reduzido
    MEMORIA_LIVRE["ok"] = True
    res = await gpu._restaurar(orch, "translate-hq", "teste")
    assert "erro" not in res, res
    assert orch.engine._model_size == "large-v3-turbo" and orch.engine.ready
    assert gpu._reduzido is None and res["modo"] == "normal"

    # 3) já normal: não faz nada
    res = await gpu._restaurar(orch, "translate-hq", "teste")
    assert res["modo"] == "normal" and "erro" not in res
    if gpu._vigia:
        gpu._vigia.cancel()


def main():
    asyncio.run(_cenario())
    print("ok: restaurar sem memória volta ao modelo leve e tenta de novo depois")


if __name__ == "__main__":
    main()
