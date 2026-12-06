# Especificação: rotas de GPU no Voice AI (para o translate-hq)

## Objetivo
Quando o translate-hq (tradutor de HQ local) for traduzir, ele precisa de VRAM. O Voice AI deve permitir que o
translate-hq peça, temporariamente, para trocar o Whisper por um modelo leve (ou para CPU), liberando a VRAM do modelo
pesado, e depois peça para voltar ao modelo normal. O translate-hq chama essas rotas sozinho, sem ação do usuário.

## Contexto medido (RTX 5070 Ti 16 GB)
- Tradução no melhor modo (Gemma 12B com 2 pedidos simultâneos + 2 processos) tem pico de ~14,4 GB com o Voice AI no tiny.
- Acima de ~14,5 GB de pico a tradução falha por falta de VRAM.
- Por isso o Voice AI precisa ficar em no máximo ~1,5 GB de VRAM durante a tradução.

## Servidor
- Backend FastAPI do Voice AI, só em 127.0.0.1 (porta atual: 18450, `VOICE_AI_PORT`).
- Respostas em JSON. Funcionar tanto no app empacotado (AppImage) quanto em modo dev.

## Rotas

### 1. `GET /gpu/estado`
Resposta 200:
```json
{
  "modo": "normal",
  "modelo_atual": "large-v3-turbo",
  "dispositivo_atual": "cuda",
  "modelo_configurado": "large-v3-turbo",
  "dispositivo_configurado": "cuda",
  "transcrevendo": false,
  "reduzido_por": null,
  "reduzido_desde": null,
  "expira_em_s": null,
  "vram_processo_mib": 2700
}
```
- `modo`: `"normal"` ou `"reduzido"`.
- `vram_processo_mib`: VRAM usada pelo processo do backend (pode vir do `nvidia-smi --query-compute-apps` filtrando o PID do próprio processo). Se não conseguir medir, `null`.

### 2. `POST /gpu/reduzir`
Corpo:
```json
{"cliente": "translate-hq", "modelo": "tiny", "dispositivo": "cuda", "timeout_s": 900}
```
- `dispositivo`: `"cuda"` ou `"cpu"`.
- Comportamento:
  1. Se estiver transcrevendo, espera terminar (até 30 s). Se não terminar, responde **409** com `{"erro": "ocupado", "tentar_em_s": 5}`.
  2. Guarda o modelo e o dispositivo atuais para restaurar depois.
  3. **Descarrega o modelo atual de verdade** (apagar o objeto do modelo, `gc.collect()`, liberar o cache da GPU: `torch.cuda.empty_cache()` se houver torch; no faster-whisper/ctranslate2, apagar o `WhisperModel` libera a memória dele).
  4. Carrega o modelo pedido no dispositivo pedido.
  5. Responde **200** só depois de terminar, com o mesmo JSON de `/gpu/estado` mais `"vram_liberada_mib"` (diferença antes/depois, se medível).
- **Temporário:** NÃO altera as configurações salvas do usuário (banco `settings`). Só o modelo em memória.
- **Idempotente:** chamar de novo estando reduzido não recarrega nada; só **renova o prazo** (`timeout_s`).
- **Prazo de segurança:** se o translate-hq não chamar `/gpu/restaurar` dentro de `timeout_s` (ex.: travou), o Voice AI restaura sozinho.
- A transcrição pelo atalho continua funcionando durante o modo reduzido (com o modelo leve).

### 3. `POST /gpu/restaurar`
Corpo:
```json
{"cliente": "translate-hq"}
```
- Descarrega o modelo leve e recarrega o modelo/dispositivo guardados (ou, se o usuário mudou a configuração no meio do caminho, a configuração mais recente do usuário).
- Responde **200** depois de carregado, com o JSON de `/gpu/estado`.
- **Idempotente:** se já estiver em modo normal, responde 200 sem fazer nada.

## Erros
- Falha ao carregar o modelo pedido: tentar `tiny` na CPU como reserva e responder **200** com `"aviso": "..."`; se nem isso der, **503** com `{"erro": "..."}`.
- Qualquer erro deve deixar o Voice AI funcional (nunca sem modelo nenhum carregado).

## Concorrência
- Uma trava para que troca de modelo e transcrição nunca aconteçam ao mesmo tempo.

## O que trazer de volta para o translate-hq
1. Confirmação das rotas, porta e formato (ou o que mudou).
2. Medições de VRAM do processo do Voice AI em cada estado:
   - large-v3-turbo / cuda, small / cuda, tiny / cuda, tiny / cpu, e "reduzido" (logo depois de `/gpu/reduzir`).
3. Tempo de `/gpu/reduzir` e de `/gpu/restaurar` (segundos).
4. Se, com o modelo na CPU, ainda sobra memória presa na GPU (contexto CUDA) e quanto.

## Como o translate-hq vai usar (para referência)
1. No início de cada tradução: `GET /gpu/estado`. Se o Voice AI não responder, segue normalmente.
2. Se a VRAM livre for insuficiente: `POST /gpu/reduzir` (`tiny`, `cuda`; ou `cpu` se a medição mostrar que vale mais), `timeout_s` 900.
3. Em traduções longas, renova chamando `/gpu/reduzir` de novo a cada ~5 min.
4. Ao terminar a fila de traduções (e após ~1 min sem novos pedidos): `POST /gpu/restaurar`.
5. Escolhe 2 processos + Gemma com 2 pedidos simultâneos se houver VRAM; senão, 1 processo.


> Implementado com mudanças. O contrato atual está em `docs/API_GPU_CONTRATO.md`.
