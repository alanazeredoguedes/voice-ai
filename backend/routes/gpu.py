"""Rotas para outro programa (ex.: translate-hq) pedir memória da placa de vídeo emprestada.

- POST /gpu/reduzir: troca o Whisper pelo modelo mais leve já baixado (o programa não escolhe o modelo).
- POST /gpu/restaurar: volta para o large-v3-turbo (ou o melhor modelo baixado, se ele não estiver baixado).
- GET  /gpu/estado: modo atual, modelo carregado e VRAM usada pelo backend.

A troca é igual à feita pela tela: muda as Configurações salvas, aparece um aviso no app e fica no log do sistema.
Se o programa não renovar (chamando /gpu/reduzir de novo) nem restaurar dentro do prazo, o app restaura sozinho.
Se a pessoa trocar o modelo na mão enquanto está reduzido, vale a escolha dela (o prazo deixa de valer).
Contrato para os outros programas: docs/API_GPU_CONTRATO.md.
"""
import asyncio
import os
import subprocess
import time

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel

from .. import system_log
from ..settings_store import update as save_settings
from .models import WHISPER_MODELS, _is_downloaded

router = APIRouter(prefix="/gpu", tags=["gpu"])

PRAZO_PADRAO_S = 5 * 60  # sem renovação do pedido, volta sozinho ao modelo normal
ESPERA_TRANSCRICAO_S = 30
ESPERA_CARREGAR_S = 180
# restaurar: o primeiro desta lista que estiver baixado
PREFERENCIA_RESTAURAR = ["large-v3-turbo", "large-v3", "medium", "small", "base", "tiny"]

_trava = asyncio.Lock()  # uma troca por vez
_reduzido: dict | None = None  # {"cliente", "desde", "expira", "modelo", "anterior"}
_vigia: asyncio.Task | None = None


class ReduzirBody(BaseModel):
    cliente: str = "desconhecido"
    timeout_s: int = PRAZO_PADRAO_S


class RestaurarBody(BaseModel):
    cliente: str = "desconhecido"


def _vram_mib() -> int | None:
    """VRAM usada por este processo (nvidia-smi filtrando o PID)."""
    try:
        out = subprocess.run(
            ["nvidia-smi", "--query-compute-apps=pid,used_memory", "--format=csv,noheader,nounits"],
            capture_output=True, text=True, timeout=5,
        ).stdout
        for line in out.splitlines():
            pid, mem = (x.strip() for x in line.split(","))
            if int(pid) == os.getpid():
                return int(mem)
        return 0
    except Exception:
        return None


def _baixados() -> list[str]:
    return [m["id"] for m in WHISPER_MODELS if _is_downloaded(m["id"])]  # do menor para o maior


def _modelo_leve() -> str | None:
    b = _baixados()
    return b[0] if b else None


def _modelo_restaurar() -> str | None:
    b = set(_baixados())
    return next((m for m in PREFERENCIA_RESTAURAR if m in b), None)


def _transcrevendo(engine) -> bool:
    return bool(engine) and (engine._recording or engine._infer_lock.locked() or not engine._segment_queue.empty())


def _conferir_troca_manual(orch) -> None:
    """A pessoa trocou o modelo na mão durante o modo reduzido: sai do modo reduzido (vale a escolha dela)."""
    global _reduzido
    if _reduzido and orch.settings.get("model") != _reduzido["modelo"]:
        system_log.log("info", "gpu", f"modelo trocado na mão durante o modo reduzido de {_reduzido['cliente']}: "
                                      "o prazo de restauração automática foi cancelado")
        _reduzido = None


def _estado(orch) -> dict:
    _conferir_troca_manual(orch)
    e = orch.engine
    return {
        "modo": "reduzido" if _reduzido else "normal",
        "modelo_atual": e._model_size if e else None,
        "dispositivo_atual": e._loaded_device if e else None,
        "carregado": bool(e and e.ready),
        "modelo_configurado": orch.settings.get("model"),
        "dispositivo_configurado": orch.settings.get("device"),
        "transcrevendo": _transcrevendo(e),
        "reduzido_por": _reduzido["cliente"] if _reduzido else None,
        "reduzido_desde": _reduzido["desde"] if _reduzido else None,
        "expira_em_s": max(0, round(_reduzido["expira"] - time.time())) if _reduzido else None,
        "modelos_baixados": _baixados(),
        "vram_processo_mib": _vram_mib(),
    }


async def _esperar_livre(orch) -> bool:
    fim = time.monotonic() + ESPERA_TRANSCRICAO_S
    while _transcrevendo(orch.engine):
        if time.monotonic() > fim:
            return False
        await asyncio.sleep(0.25)
    return True


async def _trocar(orch, modelo: str, aviso: str) -> bool:
    """Troca o modelo como a tela faz (salva nas Configurações, solta o antigo da placa, carrega o novo) e avisa
    o app (aviso flutuante + log do sistema). True quando o modelo novo está pronto para uso."""
    anterior = orch.settings.get("model")
    system_log.log("info", "gpu", f"{aviso}: {anterior} → {modelo}")
    orch.state.emit({"type": "gpu_model_switch", "text": aviso, "model": modelo, "previous": anterior})
    if anterior != modelo:
        await save_settings({"model": modelo})
        await orch.apply_settings({"model": modelo})
    fim = time.monotonic() + ESPERA_CARREGAR_S
    while time.monotonic() < fim:
        if orch.engine and orch.engine.ready:
            return True
        if orch._engine_thread and not orch._engine_thread.is_alive():
            return False  # o carregamento deu erro
        await asyncio.sleep(0.25)
    return False


async def _restaurar(orch, cliente: str, motivo: str) -> dict:
    global _reduzido
    async with _trava:
        _conferir_troca_manual(orch)
        if not _reduzido:
            return _estado(orch)
        if not await _esperar_livre(orch):
            return {"erro": "ocupado", "tentar_em_s": 5}
        alvo = _modelo_restaurar() or _reduzido["anterior"]
        anterior_reduzido = _reduzido
        _reduzido = None
        t0 = time.monotonic()
        ok = await _trocar(orch, alvo, f"Modelo restaurado para {alvo} ({motivo}, {cliente})")
        if ok:
            return _estado(orch) | {"tempo_s": round(time.monotonic() - t0, 1)}
        # Não carregou (quase sempre: falta memória na placa porque outro programa ainda a ocupa).
        # Nunca fica sem modelo: volta para o leve e continua "reduzido", para um próximo
        # /gpu/restaurar (ou o prazo de segurança) tentar de novo quando houver memória.
        leve = _modelo_leve() or anterior_reduzido["modelo"]
        system_log.log("warn", "gpu", f"não deu para carregar {alvo} (provável falta de memória na placa de vídeo); "
                                         f"voltando para {leve} até a próxima tentativa")
        await _trocar(orch, leve, f"Sem memória na placa para {alvo}: usando {leve} por enquanto")
        _reduzido = {"cliente": cliente, "desde": time.time(), "expira": time.time() + PRAZO_PADRAO_S,
                     "modelo": leve, "anterior": anterior_reduzido["anterior"]}
        _garantir_vigia(orch)
        return _estado(orch) | {"erro": "sem_memoria", "nao_carregou": alvo, "tempo_s": round(time.monotonic() - t0, 1)}


def _garantir_vigia(orch) -> None:
    """Prazo de segurança rodando (restaura sozinho se o outro programa não renovar nem restaurar)."""
    global _vigia
    if _vigia is None or _vigia.done():
        _vigia = asyncio.create_task(_vigiar_prazo(orch))


async def _vigiar_prazo(orch) -> None:
    """Prazo de segurança: o outro programa travou e não restaurou nem renovou, volta sozinho."""
    while True:
        _conferir_troca_manual(orch)
        if not _reduzido:
            return
        espera = _reduzido["expira"] - time.time()
        if espera <= 0:
            await _restaurar(orch, _reduzido["cliente"], "prazo acabou sem renovação")
            return
        await asyncio.sleep(min(espera, 30))


@router.get("/estado")
async def estado(request: Request) -> dict:
    return await asyncio.to_thread(_estado, request.app.state.orchestrator)


@router.post("/reduzir")
async def reduzir(body: ReduzirBody, request: Request):
    global _reduzido, _vigia
    orch = request.app.state.orchestrator
    prazo = max(60, body.timeout_s)
    async with _trava:
        _conferir_troca_manual(orch)
        if _reduzido:  # já reduzido: só renova o prazo
            _reduzido["expira"] = time.time() + prazo
            _reduzido["cliente"] = body.cliente
            return _estado(orch)
        leve = _modelo_leve()
        if leve is None:
            return JSONResponse({"erro": "nenhum modelo baixado"}, status_code=503)
        if not await _esperar_livre(orch):
            return JSONResponse({"erro": "ocupado", "tentar_em_s": 5}, status_code=409)
        anterior = orch.settings.get("model")
        antes = await asyncio.to_thread(_vram_mib)
        t0 = time.monotonic()
        if not await _trocar(orch, leve, f"Modelo trocado para {leve} a pedido de {body.cliente} (liberar placa de vídeo)"):
            await _trocar(orch, anterior, f"Não deu para carregar {leve}: voltando para {anterior}")
            return JSONResponse({"erro": f"não deu para carregar {leve}"}, status_code=503)
        _reduzido = {"cliente": body.cliente, "desde": time.time(), "expira": time.time() + prazo,
                     "modelo": leve, "anterior": anterior}
        res = await asyncio.to_thread(_estado, orch)
        if antes is not None and res["vram_processo_mib"] is not None:
            res["vram_liberada_mib"] = antes - res["vram_processo_mib"]
        res["tempo_s"] = round(time.monotonic() - t0, 1)
    _garantir_vigia(orch)
    return res


@router.post("/restaurar")
async def restaurar(body: RestaurarBody, request: Request):
    res = await _restaurar(request.app.state.orchestrator, body.cliente, "pedido pela API")
    if res.get("erro") == "ocupado":
        return JSONResponse(res, status_code=409)
    if res.get("erro"):
        return JSONResponse(res, status_code=503)  # sem memória: ficou no modelo leve, tentar de novo depois
    return res
