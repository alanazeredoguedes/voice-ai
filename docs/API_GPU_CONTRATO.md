# Contrato da API de GPU do Voice AI

Para outros programas da máquina (ex.: translate-hq) pedirem memória da placa de vídeo emprestada ao Voice AI.
O Voice AI troca o modelo de transcrição (Whisper) pelo mais leve que já estiver baixado e, depois, volta para o
modelo pesado.

## Onde o Voice AI está rodando

O backend só aceita conexões locais (`127.0.0.1`), sem autenticação. Pode haver dois Voice AI na máquina:

| Modo | Endereço base |
|---|---|
| App instalado (produção) | `http://127.0.0.1:18450` |
| Desenvolvimento (`dev.sh`) | `http://127.0.0.1:18451` |

**Como descobrir:** chamar `GET /gpu/estado` nas duas portas (timeout curto, ex.: 1 s). Usar a que responder 200.
Se as duas responderem, os dois estão rodando e cada um ocupa a placa: reduzir nos dois.
Se nenhuma responder, o Voice AI não está aberto: seguir normalmente.

`GET /health` também existe e responde 200 quando o backend está no ar.

## Rotas

Corpo e respostas em JSON (`Content-Type: application/json`).

### `GET /gpu/estado`

```json
{
  "modo": "normal",
  "modelo_atual": "large-v3-turbo",
  "dispositivo_atual": "cuda",
  "carregado": true,
  "modelo_configurado": "large-v3-turbo",
  "dispositivo_configurado": "auto",
  "transcrevendo": false,
  "reduzido_por": null,
  "reduzido_desde": null,
  "expira_em_s": null,
  "modelos_baixados": ["tiny", "small", "large-v3-turbo"],
  "vram_processo_mib": 2700
}
```

- `modo`: `"normal"` ou `"reduzido"`.
- `carregado`: o modelo atual terminou de carregar e já transcreve.
- `reduzido_desde`: horário Unix (segundos). `expira_em_s`: quanto falta para o Voice AI restaurar sozinho.
- `vram_processo_mib`: VRAM usada pelo backend do Voice AI (`null` se não der para medir).

### `POST /gpu/reduzir`

Corpo: `{"cliente": "translate-hq", "timeout_s": 1200}` (os dois campos são opcionais; sem `timeout_s` o prazo é
300 s = 5 min; mínimo 60). Para trabalhos longos, mandar um `timeout_s` maior e/ou renovar antes de vencer.

- Troca para **o modelo mais leve já baixado** na máquina (tiny, base, small, medium, large-v3-turbo, large-v3, nessa
  ordem). O programa que chama **não escolhe o modelo** e nada é baixado.
- O modelo antigo sai da placa de vídeo antes do novo carregar.
- A troca é igual a feita pela tela: fica salva nas Configurações, aparece um aviso no Voice AI e fica no log do sistema.
- Se estiver transcrevendo, espera até 30 s.
- Responde só **depois** que o modelo leve está carregado (normalmente poucos segundos). Usar timeout de ~3 min.
- **Renovar:** chamar de novo estando reduzido não recarrega nada, só renova o prazo para mais `timeout_s`.
- **Prazo de segurança:** se não renovar nem restaurar dentro do prazo, o Voice AI restaura sozinho.
- Se a pessoa trocar o modelo na mão no Voice AI durante o modo reduzido, vale a escolha dela: o modo reduzido acaba
  e o prazo deixa de valer.

Resposta 200: o JSON de `/gpu/estado` com `"modo": "reduzido"`, mais `"tempo_s"` (duração da troca) e
`"vram_liberada_mib"` (quanto o Voice AI liberou, se der para medir).

### `POST /gpu/restaurar`

Corpo: `{"cliente": "translate-hq"}` (opcional).

- Volta para o **large-v3-turbo**. Se ele não estiver baixado, para o melhor modelo baixado
  (large-v3, medium, small, base, tiny, nessa ordem).
- Também salva nas Configurações, mostra aviso e registra no log.
- Responde depois de carregado, com o JSON de `/gpu/estado` mais `"tempo_s"`.
- Se já estiver em modo normal, responde 200 sem fazer nada.
- **Sem memória na placa** para o modelo normal (outro programa ainda ocupa a placa): o Voice AI **não fica sem
  modelo**. Volta para o modelo leve, continua em modo reduzido (com novo prazo de 5 min) e responde **503**
  `{"erro": "sem_memoria", "nao_carregou": "<modelo>", ...estado}`. O programa deve liberar memória e chamar
  `/gpu/restaurar` de novo; se não chamar, o prazo de segurança tenta sozinho.

## Erros

| Código | Corpo | O que fazer |
|---|---|---|
| 409 | `{"erro": "ocupado", "tentar_em_s": 5}` | Está transcrevendo há mais de 30 s: tentar de novo depois de `tentar_em_s`. |
| 503 | `{"erro": "nenhum modelo baixado"}` | Não há como reduzir: seguir sem reduzir. |
| 503 | `{"erro": "não deu para carregar <modelo>"}` | O Voice AI voltou para o modelo que estava antes. Seguir sem reduzir. |
| 503 (restaurar) | `{"erro": "sem_memoria", "nao_carregou": "<modelo>", ...}` | Faltou memória para o modelo normal; ele ficou no leve. Liberar memória e chamar `/gpu/restaurar` de novo. |
| sem resposta | | Voice AI fechado: seguir normalmente. |

## Fluxo sugerido

1. Antes de começar: `GET /gpu/estado` em 18450 e 18451.
2. Se precisar de VRAM: `POST /gpu/reduzir` com `{"cliente": "<nome do programa>"}` em cada Voice AI que respondeu.
3. Em trabalhos longos: chamar `POST /gpu/reduzir` de novo a cada ~5 min (renova o prazo).
4. Ao terminar: `POST /gpu/restaurar`.

## Exemplo (curl)

```bash
for p in 18450 18451; do curl -s -m 1 http://127.0.0.1:$p/gpu/estado && echo " <- porta $p"; done
curl -s -X POST http://127.0.0.1:18450/gpu/reduzir -H 'Content-Type: application/json' -d '{"cliente":"translate-hq"}'
curl -s -X POST http://127.0.0.1:18450/gpu/restaurar -H 'Content-Type: application/json' -d '{"cliente":"translate-hq"}'
```

## Memória medida (RTX 5070 Ti, backend do Voice AI)

| Modelo | VRAM |
|---|---|
| large-v3-turbo / cuda | ~2,2 GB |
| small / cuda | ~0,8 GB |
| só o CUDA iniciado (sem modelo na placa) | ~0,22 GB |
