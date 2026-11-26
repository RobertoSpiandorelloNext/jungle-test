# Teste de carga — resultados

Relatório gerado por `bun run test:load` ([load/load-test.ts](../load-test.ts)). Cada execução grava um JSON completo em `load/results/` (fora do git) e reescreve este arquivo com a execução mais recente de cada perfil.

## Resumo

| Métrica | `default` | `hot-wallet` | `paced` |
| --- | ---: | ---: | ---: |
| Veredito (correção) | **PASS** | **PASS** | **PASS** |
| Execução | 2026-11-26 06:28 UTC | 2026-11-26 06:33 UTC | 2026-11-26 06:34 UTC |
| Carga | 64 workers, malha fechada, 60,1 s | 64 workers, malha fechada, 20,1 s | 64 workers, 120 req/s, 30 s |
| Carteiras quentes | 4 de 200, com 20 % das operações | 1 de 200, com 80 % das operações | 4 de 200, com 20 % das operações |
| Throughput HTTP | 240,4 req/s | 125,2 req/s | 100,3 req/s |
| Operações de negócio (HTTP + SQS) | 266,7 op/s | 139,5 op/s | 112,6 op/s |
| Novas transações gravadas (servidor) | 248,3 /s | 120,3 /s | 110,6 /s |
| Latência HTTP p50 / p95 / p99 | 269 / 427,9 / 550,5 ms | 539,3 / 915,2 / 1.043 ms | 20,5 / 40,8 / 59,3 ms |
| Latência HTTP máxima | 962,5 ms | 1.291,1 ms | 89,4 ms |
| Latência HTTP p95 carteiras quentes / frias | 514,1 ms / 392,9 ms | 930,3 ms / 614,8 ms | 44,1 ms / 39,8 ms |
| Taxa de erro (5xx, timeouts, falhas de envio) | 0 % | 0 % | 0 % |
| Rejeições de negócio (422, esperadas) | 0,55 % | 0,04 % | 0,76 % |
| Aceites pendentes (202, referência ainda ausente) | 0,16 % | 5,02 % | 0 % |
| Conflitos de concorrência (lock timeout, deadlock, versão) | 0 | 0 | 0 |
| Sessões esperando lock de linha (média / máx) | 3,2 / 7 | 27,2 / 29 | 0 / 1 |
| Violações de idempotência | 0 | 0 | 0 |
| SQS fim a fim p50 / p95 / p99 | 7.549 / 20.504 / 26.973 ms | 17.733 / 21.312 / 22.091 ms | 62 / 111 / 133 ms |
| Eventos de integração criados | 485,6 /s | 231,8 /s | 219,3 /s |
| Outbox: atraso de publicação p50 / p95 / p99 | 83.442 / 188.101 / 205.901 ms | 195 / 422 / 510 ms | 165 / 337 / 420 ms |
| Outbox: backlog máximo / lag máximo | 24.213 eventos / 56.987 ms | 94 eventos / 414 ms | 76 eventos / 376 ms |
| Emulador SQS sozinho (calibração): fila vazia / fila cheia | 1.422 msg/s (0 na fila) / 674 msg/s (7.160 na fila) | 1.480 msg/s (0 na fila) / 639 msg/s (7.440 na fila) | 1.496 msg/s (0 na fila) / 672 msg/s (7.510 na fila) |
| Drenagem após a carga: fila de apostas / outbox / total | 10,7 s / 220 s / 225,1 s | 14,1 s / 14,1 s / 14,1 s | 0 s / 0 s / 0 s |
| Reconciliação | 200/200 consistentes | 200/200 consistentes | 200/200 consistentes |

"Veredito" é só correção: reconciliação de todas as carteiras, ledger consistente, nenhuma operação duplicada, perdida ou pendente, DLQ vazia e replays idênticos ao resultado original. Ele não depende dos números de desempenho.

### Efeito da contenção em carteiras quentes

- `hot-wallet` concentra 80 % das operações em cada carteira quente (contra 5 % em `default`). Throughput HTTP: 125,2 req/s contra 240,4 req/s; p95 HTTP: 915,2 ms contra 427,9 ms; p95 das carteiras quentes: 930,3 ms contra 514,1 ms; sessões esperando lock (média): 27,2 contra 3,2; conflitos de concorrência: 0 contra 0; erros: 0 % contra 0 %.
- A serialização por carteira é o comportamento esperado do desenho (lock da linha da wallet): a correção não muda com a contenção, só a latência das operações da carteira disputada e o que elas ocupam de pool e de event loop.

### Carga moderada (ritmo fixo) contra saturação

- `paced`: 120 req/s agendadas (112,6 op/s, ~42 % do throughput de `default`). Latência HTTP p50 / p95 / p99: 20,5 / 40,8 / 59,3 ms, contra 269 / 427,9 / 550,5 ms saturado; atraso de publicação da outbox p50 / p99: 165 ms / 420 ms; SQS fim a fim p50 / p99: 62 ms / 133 ms; drenagem 0 s.
- Abaixo da saturação a latência é o custo real de uma operação (as idas e voltas ao banco dentro da transação), sem a fila dos workers; o mesmo vale para a outbox, que volta a ser dominada pelo intervalo de polling quando o emulador acompanha.

## Perfil `default`

Comando: `bun run test:load` · início 2026-11-26 06:28 UTC · veredito **PASS**

### Ambiente

| Item | Valor |
| --- | --- |
| Sistema operacional | Windows_NT Windows 11 Home Single Language (10.0.26200, x64) |
| CPU | 11th Gen Intel(R) Core(TM) i7-11800H @ 2.30GHz — 16 CPUs lógicas |
| Memória | 15,8 GiB |
| Bun | 1.4.5 (a7733435c) |
| PostgreSQL | PostgreSQL 18.7 on x86_64-pc-linux-musl, compiled by gcc (Alpine 15.2.0) 15.2.0, 64-bit (max_connections=300, shared_buffers=128MB, synchronous_commit=on, fsync=on) |
| SQS | MiniStack 1.5.44 (edição light), imagem `ministackorg/ministack:1.5.44` |
| Docker | Docker Desktop (containerized), 16 vCPUs, 7,6 GiB, kernel 6.18.58.1-microsoft-standard-WSL2, engine 29.7.2; PostgreSQL em `postgres:18-alpine` |
| Instâncias | 3 processos `bun run src/main.ts` com todos os papéis (API, consumidor SQS, relé da outbox, worker de referências pendentes), NODE_ENV=production, LOG_LEVEL=info (logs em arquivo) |
| Pool de conexões | DB_POOL_MAX=10 por instância; lock_timeout 3000 ms |
| Consumidor SQS | 8 grupos em paralelo por instância, lotes de 10, long poll 1 s, visibilidade 30 s |
| Outbox | lote 50, intervalo 250 ms (novo lote imediato quando o anterior veio cheio), relé em todas as instâncias |
| Gerador de carga | 1 processo Bun na mesma máquina; instâncias prontas em 0,7 s; 200 carteiras abertas em 0,8 s |

### Metodologia

- **Fases**: setup (abertura de 200 carteiras pela API: 4 quentes, 10 com saldo baixo de 100.00 BRL e as demais com 1000000.00 BRL), aquecimento de 10 s (descartado), carga estável de 60,1 s (medida), drenagem (até a fila de apostas esvaziar, nada ficar pendente e todo evento da outbox ser publicado e entregue) e verificações.
- **Modelo de carga**: 64 workers em malha fechada: cada worker envia a próxima operação assim que recebe a resposta, sem pausa. Mede o throughput sustentado nessa concorrência; as latências incluem a fila que se forma com o sistema saturado e não têm correção de *coordinated omission* (`TARGET_RPS` ativa ritmo fixo, com latência contada a partir do horário agendado).
- **Carteiras quentes**: 20 % das operações vão para 4 carteira(s), disputando o lock da linha da wallet entre as instâncias; o resto se espalha uniformemente pelas demais.
- **Canais**: 20 % das operações novas vão pela fila SQS FIFO (MessageGroupId = walletId); as demais por HTTP, em round-robin entre as instâncias (como um balanceador). O worker espera a resposta HTTP, mas publica no SQS sem bloquear (no máximo 64 envios em voo), como um produtor assíncrono: assim a lentidão do broker não reduz a concorrência HTTP.
- **Rodadas realistas**: um BET abre a rodada; WIN (0,5x a 4x a aposta), LOSS (0,00), REFUND e ROLLBACK (mesmo valor) liquidam uma rodada aberta da mesma carteira, com a referência e o roundId corretos; 30 % dos ROLLBACKs revertem um WIN. Uma liquidação pode chegar antes do BET que ela referencia (BET ainda na fila SQS): ela é aceita como `PENDING_REFERENCE` (202) e resolvida pelo worker — o caso de entrega fora de ordem do desafio. Quando não há rodada aberta, a liquidação vira um BET (221 vezes nesta execução).
- **Duplicatas**: replays tardios de operações concluídas (mesma chave e payload) por HTTP, por SQS com o mesmo `messageId` (deduplicado pela inbox) e por SQS com `messageId` novo (deduplicado pela chave de idempotência), e pares simultâneos (o mesmo BET enviado ao mesmo tempo para duas instâncias). Replays HTTP de respostas conhecidas são conferidos na hora: mesma transação, `idempotentReplay: true` e, para resultados terminais, mesmo status, `failureCode` e saldo observado.

| Ação | Peso configurado | Sorteado | Requisições na janela |
| --- | ---: | ---: | ---: |
| BET | 55 % | 54,84 % | 10.088 |
| WIN | 20 % | 20,01 % | 3.360 |
| LOSS | 5 % | 5,13 % | 866 |
| REFUND | 5 % | 4,89 % | 839 |
| ROLLBACK | 5 % | 5,15 % | 877 |
| DUPLICATE | 10 % | 9,98 % | 1.750 |

- **Como cada número é medido**:
  - latência HTTP: no gerador, do envio até a leitura completa do corpo da resposta;
  - SQS fim a fim: do `SendMessage` até o `created_at` da transação, gravado quando o processamento obtém o lock da carteira (o commit vem alguns milissegundos depois); os dois relógios são o do host, porque as instâncias rodam nele;
  - outbox: `published_at − occurred_at` de cada evento criado na janela (direto no PostgreSQL); backlog e idade do evento mais antigo não publicado amostrados a cada 1 s; gauge `wallet_outbox_lag_seconds` raspado das instâncias;
  - entrega de eventos: um consumidor downstream no gerador drena a fila de eventos e mede recebimento − `occurredAt`;
  - servidor: `/metrics` de cada instância no início e no fim da janela (deltas dos contadores e histogramas);
  - PostgreSQL: `pg_stat_database` (commits, deadlocks) e `pg_stat_activity` a cada 250 ms (estado e espera das sessões das instâncias);
  - recursos: `docker stats` dos contêineres, CPU do host (`os.cpus()`) e CPU do processo gerador.
- **Verificações de correção ao final**: `POST /wallets/:id/reconciliation` de todas as carteiras, `assertLedgerConsistency` (SQL direto: saldo = créditos − débitos = último `balance_after`, cadeia contínua), toda transação `PROCESSED` que move saldo tem exatamente um lançamento e nenhuma outra tem, nenhuma `FAILED` ou pendente, toda operação entregue foi gravada uma única vez e com o mesmo `transactionId` respondido, DLQ vazia.

### Resultados

#### Throughput

|  | Valor |
| --- | ---: |
| Requisições HTTP na janela | 14.448 (240,4 req/s) |
| Respostas HTTP por segundo (mín / média / máx) | 116 / 239,5 / 323 |
| Mensagens SQS enviadas | 3.332 (55,4 msg/s) |
| Operações originais (sem replays) | 16.030 (266,7 op/s) |
| Novas transações gravadas (contador do servidor) | 248,3 /s |
| Commits no PostgreSQL | 554,5 /s |

#### Latência HTTP (ms, medida no gerador)

|  | n | p50 | p90 | p95 | p99 | máx |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| **todas** | 14.448 | 269 | 378,4 | 427,9 | 550,5 | 962,5 |
| respostas 200/202/422 | 14.448 | 269 | 378,4 | 427,9 | 550,5 | 962,5 |
| carteiras quentes | 2.895 | 301,7 | 457 | 514,1 | 659 | 962,5 |
| carteiras frias | 11.553 | 262,7 | 357,9 | 392,9 | 487,6 | 709,8 |
| BET | 8.227 | 273,3 | 379,8 | 427,6 | 546,9 | 834,6 |
| CONCURRENT_DUPLICATE | 585 | 269,4 | 379,3 | 434,3 | 543 | 790,5 |
| LOSS | 679 | 262,5 | 379,2 | 414,9 | 572,4 | 779,1 |
| REFUND | 667 | 283,5 | 391,6 | 434,5 | 579 | 768,9 |
| REPLAY | 946 | 116,5 | 175,7 | 196,2 | 244,1 | 425,9 |
| ROLLBACK | 695 | 279,4 | 387 | 435,4 | 555,5 | 962,5 |
| WIN | 2.649 | 278,6 | 391,3 | 448,9 | 562 | 850,9 |
| load-d2abafe8-1 | 4.807 | 263,7 | 352,5 | 399,2 | 519,9 | 790,5 |
| load-d2abafe8-2 | 4.821 | 275,5 | 404,5 | 463,2 | 591,4 | 962,5 |
| load-d2abafe8-3 | 4.820 | 269,1 | 375,2 | 414 | 513,2 | 834,6 |

`REPLAY` = reenvio de operação já respondida; `CONCURRENT_DUPLICATE` = a cópia simultânea de um BET (a outra cópia conta como BET).

#### Status HTTP

| Status | Significado | n | % |
| --- | --- | ---: | ---: |
| 200 | PROCESSED (aplicada, ou replay) | 14.346 | 99,29 % |
| 202 | PENDING_REFERENCE (aceita; referência ainda ausente) | 23 | 0,16 % |
| 422 | REJECTED (regra de negócio) | 79 | 0,55 % |

Rejeições de negócio (422) por `failureCode` — esperadas: carteiras de saldo baixo ficam sem saldo e liquidações de apostas rejeitadas não têm o que liquidar:

| failureCode | n | % do HTTP |
| --- | ---: | ---: |
| `INSUFFICIENT_FUNDS` | 66 | 0,46 % |
| `REFERENCE_NOT_PROCESSED` | 7 | 0,05 % |
| `REVERSAL_INSUFFICIENT_FUNDS` | 6 | 0,04 % |

**Erros: nenhum** (taxa de erro 0 %).

#### Capacidade do emulador SQS, medida sozinha antes da execução

3 remetentes no formato do relé da outbox (`SendMessageBatch` de 10 mensagens de ~1 kB, uma chamada após a outra, 200 grupos), numa fila FIFO nova, 5 s por rodada; a segunda rodada parte da profundidade deixada pela primeira:

| Rodada | Profundidade inicial | Mensagens/s | Lote p50 | Lote p95 |
| --- | ---: | ---: | ---: | ---: |
| 1 | 0 | 1.422 | 19,4 ms | 36 ms |
| 2 | 7.160 | 674 | 43,2 ms | 60,1 ms |

#### SQS (fila de apostas)

|  | Valor |
| --- | ---: |
| SendMessage no gerador p50 / p95 / p99 | 275,7 / 582,5 / 695,3 ms |
| Fim a fim (envio → processamento) p50 / p95 / p99 | 7.549 / 20.504 / 26.973 ms |
| Fim a fim máximo | 31.621 ms |
| Fim a fim p95 carteiras quentes / frias | 26.973 ms / 16.900 ms |
| Mensagens liquidadas pelos consumidores (na janela) | 37,1 /s |
| Resultado das mensagens (janela + drenagem) | `ack`: 3.358, `duplicate`: 8 |
| Profundidade máxima da fila (visíveis + em voo) | 1.108 |
| Mensagens na DLQ ao final | 0 |

#### Outbox, eventos e drenagem

|  | Valor |
| --- | ---: |
| Eventos criados na janela (ainda não publicados ao final) | 29.187 (0) |
| Atraso de publicação (commit → SQS) p50 / p95 / p99 | 83.442 / 188.101 / 205.901 ms |
| Atraso de publicação máximo | 212.997 ms |
| Backlog máximo (não publicados, amostra de 1 s) | 24.213 |
| Lag máximo (idade do mais antigo não publicado) | 56.987 ms |
| Gauge `wallet_outbox_lag_seconds` máximo | 213,71 s |
| Publicados / falhas de publicação (servidor, janela + drenagem) | 32.150 / 0 |
| Eventos com tentativa anterior falha | 0 |
| Consumidor downstream: recebidos / únicos / duplicados | 35.861 / 35.861 / 0 |
| Entrega downstream (evento → recebido) p50 / p95 / p99 | 104.343 / 233.320 / 237.458 ms |
| Drenagem: fila de apostas vazia após | 10,7 s |
| Drenagem: referências pendentes resolvidas após | 3,3 s |
| Drenagem: outbox vazia após | 220 s |
| Drenagem: eventos entregues após | 225,1 s |
| Drenagem total | 225,1 s |

#### Concorrência e idempotência

|  | Valor |
| --- | ---: |
| Conflitos de concorrência por motivo | nenhum |
| Retries por componente/motivo | `outbox,UNEXPECTED_ERROR`: 4 |
| Conflitos de idempotência (409) | nenhum |
| Deadlocks (`pg_stat_database`) | 0 |
| Sessões esperando lock de linha (média / máx) | 3,2 / 7 |
| Sessões ativas no banco (média / máx) | 4,7 / 13 |
| Duplicatas enviadas | replays HTTP 1.039 (947 conferidos), SQS com o mesmo messageId 9, SQS com messageId novo 232, pares simultâneos 658 (658 conferidos) |
| Duplicatas detectadas pelo servidor (camada/canal) | `idempotency,http`: 1.535, `idempotency,sqs`: 135, `inbox,sqs`: 8 |
| Violações de idempotência encontradas | 0 |

Onde as sessões ocupadas das instâncias estavam (`pg_stat_activity` a cada 250 ms durante a janela). `CPU` = executando; `Lock:*` = esperando lock de linha/transação; `Client:ClientRead` = transação aberta esperando o próximo comando da aplicação; `IO:WALSync`/`IPC:SyncRep`/`LWLock:WALWrite` = commit gravando o WAL:

| Estado | Espera | % das sessões ocupadas | Sessões por amostra |
| --- | --- | ---: | ---: |
| idle in transaction | `Client:ClientRead` | 80,5 % | 21,77 |
| active | `Lock:transactionid` | 7,7 % | 2,07 |
| active | `CPU` | 3,8 % | 1,02 |
| active | `Lock:tuple` | 3,4 % | 0,92 |
| idle in transaction | `CPU` | 2 % | 0,54 |
| active | `Client:ClientRead` | 1,6 % | 0,43 |
| active | `IO:WalSync` | 0,7 % | 0,18 |
| active | `LWLock:WALWrite` | 0,2 % | 0,07 |
| active | `IO:WalWrite` | 0,1 % | 0,03 |
| active | `IO:DataFileExtend` | 0 % | 0,01 |
| idle in transaction | `IO:WalSync` | 0 % | 0 |
| idle in transaction | `LWLock:WALWrite` | 0 % | 0 |

#### Tempo de processamento no servidor (estimado pelos buckets do histograma, ms)

| Canal / resultado | n | média | p50 | p95 | p99 |
| --- | ---: | ---: | ---: | ---: | ---: |
| `POST /wagering/transactions` (HTTP) | 14.513 | 262,9 | 266,7 | 483,8 | 696,4 |
| `http,processed` | 12.886 | 272,6 | 280,2 | 485,1 | 712,4 |
| `sqs,processed` | 2.121 | 280,7 | 304,1 | 486,1 | 678,6 |
| `http,replay` | 1.535 | 176,2 | 168,4 | 455,7 | 497,7 |
| `sqs,replay` | 135 | 210 | 195,4 | 443,8 | 488,8 |
| `http,rejected` | 69 | 253,8 | 216,9 | 484,2 | 827,5 |
| `http,pending_reference` | 23 | 252,1 | 215 | 494,6 | 885 |
| `sqs,rejected` | 13 | 252,1 | 296,9 | 479,7 | 495,9 |
| `sqs,duplicate` | 8 | 211,9 | 175 | 242,5 | 248,5 |

Buckets de 5, 10, 25, 50, 100, 250, 500 ms...: os percentis são interpolados dentro do bucket, a média é exata.

#### Recursos durante a janela

| Instância | CPU (núcleos) | RSS ao final | Event loop p99 |
| --- | ---: | ---: | ---: |
| load-d2abafe8-1 | 0,91 | 215 MiB | 58,4 ms |
| load-d2abafe8-2 | 0,93 | 204 MiB | 28,3 ms |
| load-d2abafe8-3 | 0,93 | 218 MiB | 50,8 ms |

| Contêiner | Fase | CPU média | CPU máx | Memória máx | Amostras |
| --- | --- | ---: | ---: | ---: | ---: |
| wagering-postgres-1 (postgres) | carga | 178,7 % | 298,8 % | 343 MiB | 30 |
| wagering-sqs-1 (sqs) | carga | 98,9 % | 102,3 % | 108 MiB | 30 |
| wagering-postgres-1 (postgres) | drenagem | 17,6 % | 107,4 % | 347 MiB | 112 |
| wagering-sqs-1 (sqs) | drenagem | 98,2 % | 101,3 % | 112 MiB | 112 |

`docker stats` expressa CPU em % de um núcleo (100 % = 1 núcleo).

CPU do host (visão do Windows, todas as CPUs lógicas): média 92,2 % (14,7 CPUs lógicas ocupadas), máxima 98,9 %. Processo gerador: 0,27 núcleo(s) em média.

CPU dos processos do host na janela, por grupo (os demais programas da máquina aparecem somados):

| Grupo | Núcleos (média) | Processos |
| --- | ---: | ---: |
| bun (instâncias e gerador) | 3,06 | 4 |
| outros processos do host | 2,01 | 65 |
| Docker Desktop / WSL (VM, encaminhamento de portas) | 0,65 | 6 |

#### Consistência ao final

| Verificação | Resultado |
| --- | --- |
| Reconciliação pela API | 200/200 consistentes, 0 divergentes, 0 erros (latência p50/p95 25,2/70,8 ms) |
| `assertLedgerConsistency` (SQL) | ok |
| Transações `FAILED` | 0 |
| Transações ainda pendentes | 0 |
| Transações sem o lançamento esperado (ou com lançamento indevido) | 0 |
| Operações entregues e não gravadas | 0 |
| Respostas com `transactionId` diferente do gravado | 0 |

Transações gravadas pelo provedor do teste (todas as fases; 31 passaram por `PENDING_REFERENCE`, contadas pelos eventos `WagerTransactionPendingReference`):

| Tipo | Status | failureCode | n |
| --- | --- | --- | ---: |
| BET | PROCESSED | — | 11.456 |
| WIN | PROCESSED | — | 3.751 |
| ROLLBACK | PROCESSED | — | 962 |
| LOSS | PROCESSED | — | 962 |
| REFUND | PROCESSED | — | 921 |
| BET | REJECTED | `INSUFFICIENT_FUNDS` | 73 |
| WIN | REJECTED | `REFERENCE_NOT_PROCESSED` | 8 |
| ROLLBACK | REJECTED | `REVERSAL_INSUFFICIENT_FUNDS` | 6 |
| REFUND | REJECTED | `REFERENCE_NOT_PROCESSED` | 1 |

#### Linha do tempo (blocos de 10 s; médias por segundo e máximos do bloco)

| t (s) | Fase | HTTP/s | Erros | SQS/s | Backlog outbox | Lag outbox (ms) | Fila SQS | Locks esperando | CPU host |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 13,7 | warmup | 181,8 | 0 | 43,7 | 887 | 2.269 | 21 | 6 | 94,7 % |
| 23,7 | steady | 232,1 | 0 | 53 | 3.891 | 10.075 | 38 | 6 | 95,1 % |
| 33,7 | steady | 228,2 | 0 | 51,1 | 7.616 | 18.859 | 84 | 7 | 96,1 % |
| 43,8 | steady | 238,8 | 0 | 53,7 | 11.515 | 27.995 | 210 | 5 | 98,5 % |
| 53,8 | steady | 250,6 | 0 | 59 | 15.677 | 37.637 | 449 | 7 | 97,1 % |
| 63,8 | steady | 243,1 | 0 | 56,8 | 19.892 | 47.298 | 729 | 6 | 98,2 % |
| 73,8 | steady | 252,2 | 0 | 57,6 | 24.213 | 56.987 | 1.067 | 6 | 98,9 % |
| 83,8 | drain | 3,4 | 0 | 1,4 | 24.750 | 65.651 | 957 | 0 | 61,8 % |
| 93,8 | drain | 0 | 0 | 0 | 24.245 | 73.972 | 2 | 0 | 58,5 % |
| 103,8 | drain | 0 | 0 | 0 | 22.600 | 80.874 | 0 | 0 | 47,6 % |
| 113,8 | drain | 0 | 0 | 0 | 20.350 | 85.296 | 0 | 0 | 38,5 % |
| 123,8 | drain | 0 | 0 | 0 | 18.500 | 88.987 | 0 | 0 | 45,4 % |
| 133,8 | drain | 0 | 0 | 0 | 16.850 | 95.232 | 0 | 0 | 47,9 % |
| 143,8 | drain | 0 | 0 | 0 | 15.200 | 103.302 | 0 | 0 | 33 % |
| 153,8 | drain | 0 | 0 | 0 | 13.700 | 111.484 | 0 | 0 | 37,8 % |
| 163,9 | drain | 0 | 0 | 0 | 12.600 | 119.945 | 0 | 0 | 30,9 % |
| 173,9 | drain | 0 | 0 | 0 | 11.450 | 128.393 | 0 | 0 | 30,8 % |
| 183,9 | drain | 0 | 0 | 0 | 10.250 | 136.798 | 0 | 0 | 34,8 % |
| 193,9 | drain | 0 | 0 | 0 | 9.200 | 144.503 | 0 | 0 | 32,8 % |
| 203,9 | drain | 0 | 0 | 0 | 8.150 | 152.102 | 0 | 0 | 36,5 % |
| 213,9 | drain | 0 | 0 | 0 | 7.250 | 158.264 | 0 | 0 | 34,2 % |
| 223,9 | drain | 0 | 0 | 0 | 6.350 | 165.985 | 0 | 0 | 48,6 % |
| 233,9 | drain | 0 | 0 | 0 | 5.600 | 173.114 | 0 | 0 | 29,5 % |
| 243,9 | drain | 0 | 0 | 0 | 4.700 | 180.090 | 0 | 0 | 27,7 % |
| 253,9 | drain | 0 | 0 | 0 | 3.800 | 187.959 | 0 | 0 | 36,2 % |
| 263,9 | drain | 0 | 0 | 0 | 3.050 | 196.476 | 0 | 0 | 41,8 % |
| 273,9 | drain | 0 | 0 | 0 | 2.350 | 203.945 | 0 | 0 | 33 % |
| 283,9 | drain | 0 | 0 | 0 | 1.550 | 210.917 | 0 | 0 | 33,6 % |
| 293,9 | drain | 0 | 0 | 0 | 800 | 213.982 | 0 | 0 | 27,5 % |
| 303,9 | drain | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 27,6 % |

### Observações desta execução

- **Instâncias**: 0,92 núcleo em média por instância (inclui as threads de JIT e GC do runtime), com ~82,8 transações novas/s cada (~11,2 ms de CPU por transação, somando HTTP, consumidor SQS, relé da outbox e workers). O JavaScript de cada instância roda num único event loop: perto de 1 núcleo ela está saturada, o throughput para de crescer com mais workers e o excesso vira fila. Escalar é adicionar instâncias — todas são equivalentes e a serialização por carteira fica no banco, que ainda tem folga.
- **Host**: 14,7 de 16 CPUs lógicas ocupadas em média. Processos Bun (instâncias + gerador): 3,06 núcleos; PostgreSQL e MiniStack dentro da VM (docker stats): 2,78; processos do Docker Desktop/WSL visíveis ao Windows: 0,65; demais programas: 2,01. Os ~6,2 núcleos restantes não aparecem em nenhum processo legível sem privilégio de administrador: provavelmente a VM do Docker Desktop (vmmem) e o kernel do Windows encaminhando o tráfego localhost → VM de cada comando SQL e de cada chamada SQS. A máquina inteira está perto do limite, o que também pesa nas latências.
- **Latência**: p50 de 269 ms no gerador contra 266,7 ms medidos pelo servidor (histograma de `POST /wagering/transactions`). Quase todo o tempo é gasto dentro do tratamento: esperando conexão do pool (DB_POOL_MAX=10 por instância) e no event loop saturado, que intercala as outras requisições entre cada comando SQL. O processamento em si é uma fração disso.
- **PostgreSQL**: 1,8 núcleo em média (máx. 3) dos 16 da VM, 554,5 commits/s. 82,5 % das sessões ocupadas estavam "idle in transaction", ou seja, com a transação aberta esperando o próximo comando da aplicação: o banco espera as instâncias, não o contrário. Não é o gargalo de recursos nesta configuração.
- **Contenção**: 11,1 % das sessões ocupadas esperavam um lock de linha (em média 3,2 sessões por amostra, máx. 7) — o `SELECT ... FOR UPDATE` da carteira, que serializa as operações de cada carteira entre todas as instâncias. Carteiras quentes (20 % do tráfego em 4): p95 de 514,1 ms contra 392,9 ms das frias. Nenhum lock timeout, deadlock ou conflito de versão: a espera é ordenada e não há retrabalho.
- **Pipeline de eventos (outbox → SQS)**: a carga criou 485,6 eventos/s (~1,8 por operação), mas os relés publicaram só ~93,1/s: o backlog cresceu ~392,5/s até 24.213 eventos e zerou 220 s depois do fim da carga. O limite é o emulador SQS, que passou a janela a 98,9 % de um núcleo (Python, uma thread). Medido sozinho antes da execução, o emulador faz 1.422 msg/s a partir de 0 mensagens na fila e 674 msg/s a partir de 7.160 mensagens na fila: a vazão cai conforme a fila FIFO cresce. Os atrasos de publicação medidos (p50 83.442 ms, p99 205.901 ms) são essa fila, não o relé. Nenhum evento foi perdido, só atrasado — exatamente a garantia da outbox (o commit nunca depende do broker). O consumidor downstream recebeu 35.861 eventos distintos e 0 repetidos: todo evento gravado chegou à fila. Com SQS real (milhares de mensagens/s por fila FIFO com lotes), o limite voltaria a ser o ciclo do relé e o event loop das instâncias.
- **Fila de apostas (SQS)**: fim a fim p50 7.549 ms / p99 26.973 ms; cada carteira é um MessageGroupId, então as mensagens de uma carteira são processadas uma de cada vez, em ordem (carteiras quentes p95 26.973 ms contra 16.900 ms das frias). A fila acumulou até 1.108 mensagens: os grupos das carteiras quentes são sequenciais por definição; os consumidores (8 grupos por instância) dividem o event loop saturado com o HTTP; cada Receive/Delete fica mais lento com o emulador saturado. Ela esvaziou 10,7 s após o fim da carga, sem nenhuma mensagem na DLQ.
- **Erros**: nenhum (5xx, timeout ou falha de envio) na janela; as respostas 422 são rejeições de negócio esperadas pelo mix.

## Perfil `hot-wallet`

Comando: `LOAD_PROFILE=hot-wallet DURATION_S=20 WARMUP_S=5 HOT_WALLETS=1 HOT_SHARE=0.8 bun run test:load` · início 2026-11-26 06:33 UTC · veredito **PASS**

### Ambiente

| Item | Valor |
| --- | --- |
| Sistema operacional | Windows_NT Windows 11 Home Single Language (10.0.26200, x64) |
| CPU | 11th Gen Intel(R) Core(TM) i7-11800H @ 2.30GHz — 16 CPUs lógicas |
| Memória | 15,8 GiB |
| Bun | 1.4.5 (a7733435c) |
| PostgreSQL | PostgreSQL 18.7 on x86_64-pc-linux-musl, compiled by gcc (Alpine 15.2.0) 15.2.0, 64-bit (max_connections=300, shared_buffers=128MB, synchronous_commit=on, fsync=on) |
| SQS | MiniStack 1.5.44 (edição light), imagem `ministackorg/ministack:1.5.44` |
| Docker | Docker Desktop (containerized), 16 vCPUs, 7,6 GiB, kernel 6.18.58.1-microsoft-standard-WSL2, engine 29.7.2; PostgreSQL em `postgres:18-alpine` |
| Instâncias | 3 processos `bun run src/main.ts` com todos os papéis (API, consumidor SQS, relé da outbox, worker de referências pendentes), NODE_ENV=production, LOG_LEVEL=info (logs em arquivo) |
| Pool de conexões | DB_POOL_MAX=10 por instância; lock_timeout 3000 ms |
| Consumidor SQS | 8 grupos em paralelo por instância, lotes de 10, long poll 1 s, visibilidade 30 s |
| Outbox | lote 50, intervalo 250 ms (novo lote imediato quando o anterior veio cheio), relé em todas as instâncias |
| Gerador de carga | 1 processo Bun na mesma máquina; instâncias prontas em 0,9 s; 200 carteiras abertas em 0,7 s |

### Metodologia

- **Fases**: setup (abertura de 200 carteiras pela API: 1 quentes, 10 com saldo baixo de 100.00 BRL e as demais com 1000000.00 BRL), aquecimento de 5 s (descartado), carga estável de 20,1 s (medida), drenagem (até a fila de apostas esvaziar, nada ficar pendente e todo evento da outbox ser publicado e entregue) e verificações.
- **Modelo de carga**: 64 workers em malha fechada: cada worker envia a próxima operação assim que recebe a resposta, sem pausa. Mede o throughput sustentado nessa concorrência; as latências incluem a fila que se forma com o sistema saturado e não têm correção de *coordinated omission* (`TARGET_RPS` ativa ritmo fixo, com latência contada a partir do horário agendado).
- **Carteiras quentes**: 80 % das operações vão para 1 carteira(s), disputando o lock da linha da wallet entre as instâncias; o resto se espalha uniformemente pelas demais.
- **Canais**: 20 % das operações novas vão pela fila SQS FIFO (MessageGroupId = walletId); as demais por HTTP, em round-robin entre as instâncias (como um balanceador). O worker espera a resposta HTTP, mas publica no SQS sem bloquear (no máximo 64 envios em voo), como um produtor assíncrono: assim a lentidão do broker não reduz a concorrência HTTP.
- **Rodadas realistas**: um BET abre a rodada; WIN (0,5x a 4x a aposta), LOSS (0,00), REFUND e ROLLBACK (mesmo valor) liquidam uma rodada aberta da mesma carteira, com a referência e o roundId corretos; 30 % dos ROLLBACKs revertem um WIN. Uma liquidação pode chegar antes do BET que ela referencia (BET ainda na fila SQS): ela é aceita como `PENDING_REFERENCE` (202) e resolvida pelo worker — o caso de entrega fora de ordem do desafio. Quando não há rodada aberta, a liquidação vira um BET (127 vezes nesta execução).
- **Duplicatas**: replays tardios de operações concluídas (mesma chave e payload) por HTTP, por SQS com o mesmo `messageId` (deduplicado pela inbox) e por SQS com `messageId` novo (deduplicado pela chave de idempotência), e pares simultâneos (o mesmo BET enviado ao mesmo tempo para duas instâncias). Replays HTTP de respostas conhecidas são conferidos na hora: mesma transação, `idempotentReplay: true` e, para resultados terminais, mesmo status, `failureCode` e saldo observado.

| Ação | Peso configurado | Sorteado | Requisições na janela |
| --- | ---: | ---: | ---: |
| BET | 55 % | 55,8 % | 1.831 |
| WIN | 20 % | 19,68 % | 548 |
| LOSS | 5 % | 4,93 % | 135 |
| REFUND | 5 % | 4,91 % | 141 |
| ROLLBACK | 5 % | 5,07 % | 143 |
| DUPLICATE | 10 % | 9,62 % | 273 |

- **Como cada número é medido**:
  - latência HTTP: no gerador, do envio até a leitura completa do corpo da resposta;
  - SQS fim a fim: do `SendMessage` até o `created_at` da transação, gravado quando o processamento obtém o lock da carteira (o commit vem alguns milissegundos depois); os dois relógios são o do host, porque as instâncias rodam nele;
  - outbox: `published_at − occurred_at` de cada evento criado na janela (direto no PostgreSQL); backlog e idade do evento mais antigo não publicado amostrados a cada 1 s; gauge `wallet_outbox_lag_seconds` raspado das instâncias;
  - entrega de eventos: um consumidor downstream no gerador drena a fila de eventos e mede recebimento − `occurredAt`;
  - servidor: `/metrics` de cada instância no início e no fim da janela (deltas dos contadores e histogramas);
  - PostgreSQL: `pg_stat_database` (commits, deadlocks) e `pg_stat_activity` a cada 250 ms (estado e espera das sessões das instâncias);
  - recursos: `docker stats` dos contêineres, CPU do host (`os.cpus()`) e CPU do processo gerador.
- **Verificações de correção ao final**: `POST /wallets/:id/reconciliation` de todas as carteiras, `assertLedgerConsistency` (SQL direto: saldo = créditos − débitos = último `balance_after`, cadeia contínua), toda transação `PROCESSED` que move saldo tem exatamente um lançamento e nenhuma outra tem, nenhuma `FAILED` ou pendente, toda operação entregue foi gravada uma única vez e com o mesmo `transactionId` respondido, DLQ vazia.

### Resultados

#### Throughput

|  | Valor |
| --- | ---: |
| Requisições HTTP na janela | 2.512 (125,2 req/s) |
| Respostas HTTP por segundo (mín / média / máx) | 55 / 122 / 143 |
| Mensagens SQS enviadas | 559 (27,9 msg/s) |
| Operações originais (sem replays) | 2.798 (139,5 op/s) |
| Novas transações gravadas (contador do servidor) | 120,3 /s |
| Commits no PostgreSQL | 281,6 /s |

#### Latência HTTP (ms, medida no gerador)

|  | n | p50 | p90 | p95 | p99 | máx |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| **todas** | 2.512 | 539,3 | 841,9 | 915,2 | 1.043 | 1.291,1 |
| respostas 200/202/422 | 2.512 | 539,3 | 841,9 | 915,2 | 1.043 | 1.291,1 |
| carteiras quentes | 1.993 | 595,1 | 867,2 | 930,3 | 1.062,3 | 1.291,1 |
| carteiras frias | 519 | 318,8 | 546,7 | 614,8 | 692 | 844,3 |
| BET | 1.494 | 546,2 | 835,7 | 898,5 | 1.019,2 | 1.287,6 |
| CONCURRENT_DUPLICATE | 92 | 491,3 | 881 | 1.022,3 | 1.266,5 | 1.266,5 |
| LOSS | 118 | 572 | 870,3 | 979 | 1.043 | 1.095,9 |
| REFUND | 119 | 536,4 | 870 | 934,5 | 1.047,8 | 1.079,8 |
| REPLAY | 148 | 196,8 | 489,1 | 589,5 | 872,6 | 888,9 |
| ROLLBACK | 118 | 576,1 | 907,1 | 971,5 | 1.057,6 | 1.291,1 |
| WIN | 423 | 586,5 | 872,6 | 918,4 | 1.038,6 | 1.144,2 |
| load-1e79f891-1 | 834 | 387,7 | 678,7 | 721,2 | 781,5 | 986,5 |
| load-1e79f891-2 | 839 | 620 | 923,2 | 985,9 | 1.137,4 | 1.291,1 |
| load-1e79f891-3 | 839 | 560,1 | 841,6 | 895 | 1.011,2 | 1.081,4 |

`REPLAY` = reenvio de operação já respondida; `CONCURRENT_DUPLICATE` = a cópia simultânea de um BET (a outra cópia conta como BET).

#### Status HTTP

| Status | Significado | n | % |
| --- | --- | ---: | ---: |
| 200 | PROCESSED (aplicada, ou replay) | 2.385 | 94,94 % |
| 202 | PENDING_REFERENCE (aceita; referência ainda ausente) | 126 | 5,02 % |
| 422 | REJECTED (regra de negócio) | 1 | 0,04 % |

Rejeições de negócio (422) por `failureCode` — esperadas: carteiras de saldo baixo ficam sem saldo e liquidações de apostas rejeitadas não têm o que liquidar:

| failureCode | n | % do HTTP |
| --- | ---: | ---: |
| `INSUFFICIENT_FUNDS` | 1 | 0,04 % |

**Erros: nenhum** (taxa de erro 0 %).

#### Capacidade do emulador SQS, medida sozinha antes da execução

3 remetentes no formato do relé da outbox (`SendMessageBatch` de 10 mensagens de ~1 kB, uma chamada após a outra, 200 grupos), numa fila FIFO nova, 5 s por rodada; a segunda rodada parte da profundidade deixada pela primeira:

| Rodada | Profundidade inicial | Mensagens/s | Lote p50 | Lote p95 |
| --- | ---: | ---: | ---: | ---: |
| 1 | 0 | 1.480 | 18,3 ms | 37,3 ms |
| 2 | 7.440 | 639 | 44,7 ms | 65,7 ms |

#### SQS (fila de apostas)

|  | Valor |
| --- | ---: |
| SendMessage no gerador p50 / p95 / p99 | 7,4 / 16,9 / 25 ms |
| Fim a fim (envio → processamento) p50 / p95 / p99 | 17.733 / 21.312 / 22.091 ms |
| Fim a fim máximo | 22.354 ms |
| Fim a fim p95 carteiras quentes / frias | 21.343 ms / 661 ms |
| Mensagens liquidadas pelos consumidores (na janela) | 7,3 /s |
| Resultado das mensagens (janela + drenagem) | `ack`: 664, `duplicate`: 5 |
| Profundidade máxima da fila (visíveis + em voo) | 525 |
| Mensagens na DLQ ao final | 0 |

#### Outbox, eventos e drenagem

|  | Valor |
| --- | ---: |
| Eventos criados na janela (ainda não publicados ao final) | 4.660 (0) |
| Atraso de publicação (commit → SQS) p50 / p95 / p99 | 195 / 422 / 510 ms |
| Atraso de publicação máximo | 615 ms |
| Backlog máximo (não publicados, amostra de 1 s) | 94 |
| Lag máximo (idade do mais antigo não publicado) | 414 ms |
| Gauge `wallet_outbox_lag_seconds` máximo | 0,51 s |
| Publicados / falhas de publicação (servidor, janela + drenagem) | 5.963 / 0 |
| Eventos com tentativa anterior falha | 0 |
| Consumidor downstream: recebidos / únicos / duplicados | 7.551 / 7.551 / 0 |
| Entrega downstream (evento → recebido) p50 / p95 / p99 | 196 / 391 / 475 ms |
| Drenagem: fila de apostas vazia após | 14,1 s |
| Drenagem: referências pendentes resolvidas após | 7,6 s |
| Drenagem: outbox vazia após | 14,1 s |
| Drenagem: eventos entregues após | 14,1 s |
| Drenagem total | 14,1 s |

#### Concorrência e idempotência

|  | Valor |
| --- | ---: |
| Conflitos de concorrência por motivo | nenhum |
| Retries por componente/motivo | nenhum |
| Conflitos de idempotência (409) | nenhum |
| Deadlocks (`pg_stat_database`) | 0 |
| Sessões esperando lock de linha (média / máx) | 27,2 / 29 |
| Sessões ativas no banco (média / máx) | 27,7 / 29 |
| Duplicatas enviadas | replays HTTP 189 (156 conferidos), SQS com o mesmo messageId 5, SQS com messageId novo 37, pares simultâneos 126 (126 conferidos) |
| Duplicatas detectadas pelo servidor (camada/canal) | `idempotency,http`: 225, `idempotency,sqs`: 14, `inbox,sqs`: 1 |
| Violações de idempotência encontradas | 0 |

Onde as sessões ocupadas das instâncias estavam (`pg_stat_activity` a cada 250 ms durante a janela). `CPU` = executando; `Lock:*` = esperando lock de linha/transação; `Client:ClientRead` = transação aberta esperando o próximo comando da aplicação; `IO:WALSync`/`IPC:SyncRep`/`LWLock:WALWrite` = commit gravando o WAL:

| Estado | Espera | % das sessões ocupadas | Sessões por amostra |
| --- | --- | ---: | ---: |
| active | `Lock:tuple` | 87,8 % | 25,98 |
| idle in transaction | `Client:ClientRead` | 6 % | 1,78 |
| active | `Lock:transactionid` | 4 % | 1,19 |
| active | `CPU` | 1,6 % | 0,48 |
| idle in transaction | `CPU` | 0,3 % | 0,08 |
| active | `Client:ClientRead` | 0,2 % | 0,06 |
| active | `IO:WalWrite` | 0,1 % | 0,03 |
| active | `IO:WalSync` | 0,1 % | 0,03 |

#### Tempo de processamento no servidor (estimado pelos buckets do histograma, ms)

| Canal / resultado | n | média | p50 | p95 | p99 |
| --- | ---: | ---: | ---: | ---: | ---: |
| `POST /wagering/transactions` (HTTP) | 2.577 | 523,1 | 550,9 | 968 | 1.533,6 |
| `http,processed` | 2.226 | 533 | 563,7 | 967,2 | 1.387 |
| `http,replay` | 225 | 381 | 293,2 | 964,6 | 2.017,9 |
| `sqs,processed` | 137 | 379,9 | 366,8 | 904,9 | 981 |
| `http,pending_reference` | 125 | 594,7 | 660,1 | 976,1 | 1.562,5 |
| `sqs,replay` | 14 | 296,6 | 250 | 650 | 930 |
| `http,rejected` | 1 | 166,3 | 175 | 242,5 | 248,5 |
| `sqs,duplicate` | 1 | 729,7 | 750 | 975 | 995 |

Buckets de 5, 10, 25, 50, 100, 250, 500 ms...: os percentis são interpolados dentro do bucket, a média é exata.

#### Recursos durante a janela

| Instância | CPU (núcleos) | RSS ao final | Event loop p99 |
| --- | ---: | ---: | ---: |
| load-1e79f891-1 | 0,47 | 198 MiB | 3,8 ms |
| load-1e79f891-2 | 0,43 | 200 MiB | 2,1 ms |
| load-1e79f891-3 | 0,46 | 203 MiB | 4,8 ms |

| Contêiner | Fase | CPU média | CPU máx | Memória máx | Amostras |
| --- | --- | ---: | ---: | ---: | ---: |
| wagering-postgres-1 (postgres) | carga | 61,3 % | 69,9 % | 340 MiB | 10 |
| wagering-sqs-1 (sqs) | carga | 40,6 % | 50,2 % | 104 MiB | 10 |
| wagering-postgres-1 (postgres) | drenagem | 21,8 % | 29,4 % | 339 MiB | 7 |
| wagering-sqs-1 (sqs) | drenagem | 23,5 % | 30,3 % | 105 MiB | 7 |

`docker stats` expressa CPU em % de um núcleo (100 % = 1 núcleo).

CPU do host (visão do Windows, todas as CPUs lógicas): média 46,4 % (7,4 CPUs lógicas ocupadas), máxima 57 %. Processo gerador: 0,19 núcleo(s) em média.

CPU dos processos do host na janela, por grupo (os demais programas da máquina aparecem somados):

| Grupo | Núcleos (média) | Processos |
| --- | ---: | ---: |
| bun (instâncias e gerador) | 1,54 | 4 |
| outros processos do host | 0,87 | 52 |
| Docker Desktop / WSL (VM, encaminhamento de portas) | 0,3 | 6 |

#### Consistência ao final

| Verificação | Resultado |
| --- | --- |
| Reconciliação pela API | 200/200 consistentes, 0 divergentes, 0 erros (latência p50/p95 25,6/38,8 ms) |
| `assertLedgerConsistency` (SQL) | ok |
| Transações `FAILED` | 0 |
| Transações ainda pendentes | 0 |
| Transações sem o lançamento esperado (ou com lançamento indevido) | 0 |
| Operações entregues e não gravadas | 0 |
| Respostas com `transactionId` diferente do gravado | 0 |

Transações gravadas pelo provedor do teste (todas as fases; 161 passaram por `PENDING_REFERENCE`, contadas pelos eventos `WagerTransactionPendingReference`):

| Tipo | Status | failureCode | n |
| --- | --- | --- | ---: |
| BET | PROCESSED | — | 2.322 |
| WIN | PROCESSED | — | 660 |
| ROLLBACK | PROCESSED | — | 169 |
| LOSS | PROCESSED | — | 167 |
| REFUND | PROCESSED | — | 160 |
| BET | REJECTED | `INSUFFICIENT_FUNDS` | 1 |

#### Linha do tempo (blocos de 5 s; médias por segundo e máximos do bloco)

| t (s) | Fase | HTTP/s | Erros | SQS/s | Backlog outbox | Lag outbox (ms) | Fila SQS | Locks esperando | CPU host |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 13,7 | warmup | 116,2 | 0 | 27,6 | 67 | 390 | 102 | 29 | 48,9 % |
| 18,7 | steady | 116,6 | 0 | 25,6 | 73 | 389 | 192 | 28 | 56,4 % |
| 23,7 | steady | 126,4 | 0 | 26 | 71 | 289 | 295 | 28 | 52,6 % |
| 28,7 | steady | 133,4 | 0 | 30,4 | 94 | 414 | 413 | 28 | 57 % |
| 33,7 | steady | 125 | 0 | 28 | 85 | 411 | 516 | 29 | 50,8 % |
| 38,7 | drain | 7 | 0 | 0 | 25 | 350 | 505 | 0 | 42,9 % |
| 43,7 | drain | 0 | 0 | 0 | 20 | 210 | 315 | 1 | 43,3 % |
| 48,7 | drain | 0 | 0 | 0 | 25 | 342 | 135 | 0 | 29,9 % |

### Observações desta execução

- **Instâncias**: 0,45 núcleo em média por instância (inclui as threads de JIT e GC do runtime), com ~40,1 transações novas/s cada (~11,3 ms de CPU por transação, somando HTTP, consumidor SQS, relé da outbox e workers). Elas não estão saturadas; o limite está em outro ponto (veja abaixo).
- **Host**: 7,4 de 16 CPUs lógicas ocupadas em média. Processos Bun (instâncias + gerador): 1,54 núcleos; PostgreSQL e MiniStack dentro da VM (docker stats): 1,02; processos do Docker Desktop/WSL visíveis ao Windows: 0,3; demais programas: 0,87. Os ~3,7 núcleos restantes não aparecem em nenhum processo legível sem privilégio de administrador: provavelmente a VM do Docker Desktop (vmmem) e o kernel do Windows encaminhando o tráfego localhost → VM de cada comando SQL e de cada chamada SQS. 
- **Latência**: p50 de 539,3 ms no gerador contra 550,9 ms medidos pelo servidor (histograma de `POST /wagering/transactions`). Quase todo o tempo é gasto dentro do tratamento: esperando conexão do pool (DB_POOL_MAX=10 por instância) e esperando o lock da carteira quente. O processamento em si é uma fração disso.
- **PostgreSQL**: 0,6 núcleo em média (máx. 0,7) dos 16 da VM, 281,6 commits/s. 91,8 % das sessões ocupadas estavam bloqueadas num lock de linha: as transações esperam umas pelas outras (serialização da carteira quente), não por CPU ou disco. Não é o gargalo de recursos nesta configuração.
- **Contenção**: 91,8 % das sessões ocupadas esperavam um lock de linha (em média 27,2 sessões por amostra, máx. 29) — o `SELECT ... FOR UPDATE` da carteira, que serializa as operações de cada carteira entre todas as instâncias. Carteiras quentes (80 % do tráfego em 1): p95 de 930,3 ms contra 614,8 ms das frias. As frias também ficam lentas: as sessões presas no lock da carteira quente seguram conexões do pool (DB_POOL_MAX=10 por instância), e as demais requisições esperam por uma. Nenhum lock timeout, deadlock ou conflito de versão: a espera é ordenada e não há retrabalho.
- **Outbox**: 231,8 eventos criados/s; metade publicada em até 195 ms e 99 % em até 510 ms após o commit — o intervalo de polling (250 ms) domina, e lotes cheios disparam um novo ciclo na hora. Backlog máximo de 94 eventos. Medido sozinho antes da execução, o emulador faz 1.480 msg/s a partir de 0 mensagens na fila e 639 msg/s a partir de 7.440 mensagens na fila: a vazão cai conforme a fila FIFO cresce. O consumidor downstream recebeu 7.551 eventos distintos e 0 repetidos: todo evento gravado chegou à fila.
- **Fila de apostas (SQS)**: fim a fim p50 17.733 ms / p99 22.091 ms; cada carteira é um MessageGroupId, então as mensagens de uma carteira são processadas uma de cada vez, em ordem (carteiras quentes p95 21.343 ms contra 661 ms das frias). A fila acumulou até 525 mensagens: a carteira quente concentra 80 % das mensagens num único grupo, processado uma mensagem por vez e disputando o lock da carteira com o HTTP. Ela esvaziou 14,1 s após o fim da carga, sem nenhuma mensagem na DLQ.
- **Erros**: nenhum (5xx, timeout ou falha de envio) na janela; as respostas 422 são rejeições de negócio esperadas pelo mix.

## Perfil `paced`

Comando: `LOAD_PROFILE=paced DURATION_S=30 WARMUP_S=5 TARGET_RPS=120 bun run test:load` · início 2026-11-26 06:34 UTC · veredito **PASS**

### Ambiente

| Item | Valor |
| --- | --- |
| Sistema operacional | Windows_NT Windows 11 Home Single Language (10.0.26200, x64) |
| CPU | 11th Gen Intel(R) Core(TM) i7-11800H @ 2.30GHz — 16 CPUs lógicas |
| Memória | 15,8 GiB |
| Bun | 1.4.5 (a7733435c) |
| PostgreSQL | PostgreSQL 18.7 on x86_64-pc-linux-musl, compiled by gcc (Alpine 15.2.0) 15.2.0, 64-bit (max_connections=300, shared_buffers=128MB, synchronous_commit=on, fsync=on) |
| SQS | MiniStack 1.5.44 (edição light), imagem `ministackorg/ministack:1.5.44` |
| Docker | Docker Desktop (containerized), 16 vCPUs, 7,6 GiB, kernel 6.18.58.1-microsoft-standard-WSL2, engine 29.7.2; PostgreSQL em `postgres:18-alpine` |
| Instâncias | 3 processos `bun run src/main.ts` com todos os papéis (API, consumidor SQS, relé da outbox, worker de referências pendentes), NODE_ENV=production, LOG_LEVEL=info (logs em arquivo) |
| Pool de conexões | DB_POOL_MAX=10 por instância; lock_timeout 3000 ms |
| Consumidor SQS | 8 grupos em paralelo por instância, lotes de 10, long poll 1 s, visibilidade 30 s |
| Outbox | lote 50, intervalo 250 ms (novo lote imediato quando o anterior veio cheio), relé em todas as instâncias |
| Gerador de carga | 1 processo Bun na mesma máquina; instâncias prontas em 1,1 s; 200 carteiras abertas em 0,6 s |

### Metodologia

- **Fases**: setup (abertura de 200 carteiras pela API: 4 quentes, 10 com saldo baixo de 100.00 BRL e as demais com 1000000.00 BRL), aquecimento de 5 s (descartado), carga estável de 30 s (medida), drenagem (até a fila de apostas esvaziar, nada ficar pendente e todo evento da outbox ser publicado e entregue) e verificações.
- **Modelo de carga**: 64 workers em ritmo fixo de 120 req/s no total; a latência é contada a partir do horário agendado de cada envio (atrasos do próprio sistema entram na medida).
- **Carteiras quentes**: 20 % das operações vão para 4 carteira(s), disputando o lock da linha da wallet entre as instâncias; o resto se espalha uniformemente pelas demais.
- **Canais**: 20 % das operações novas vão pela fila SQS FIFO (MessageGroupId = walletId); as demais por HTTP, em round-robin entre as instâncias (como um balanceador). O worker espera a resposta HTTP, mas publica no SQS sem bloquear (no máximo 64 envios em voo), como um produtor assíncrono: assim a lentidão do broker não reduz a concorrência HTTP.
- **Rodadas realistas**: um BET abre a rodada; WIN (0,5x a 4x a aposta), LOSS (0,00), REFUND e ROLLBACK (mesmo valor) liquidam uma rodada aberta da mesma carteira, com a referência e o roundId corretos; 30 % dos ROLLBACKs revertem um WIN. Uma liquidação pode chegar antes do BET que ela referencia (BET ainda na fila SQS): ela é aceita como `PENDING_REFERENCE` (202) e resolvida pelo worker — o caso de entrega fora de ordem do desafio. Quando não há rodada aberta, a liquidação vira um BET (160 vezes nesta execução).
- **Duplicatas**: replays tardios de operações concluídas (mesma chave e payload) por HTTP, por SQS com o mesmo `messageId` (deduplicado pela inbox) e por SQS com `messageId` novo (deduplicado pela chave de idempotência), e pares simultâneos (o mesmo BET enviado ao mesmo tempo para duas instâncias). Replays HTTP de respostas conhecidas são conferidos na hora: mesma transação, `idempotentReplay: true` e, para resultados terminais, mesmo status, `failureCode` e saldo observado.

| Ação | Peso configurado | Sorteado | Requisições na janela |
| --- | ---: | ---: | ---: |
| BET | 55 % | 55,37 % | 2.193 |
| WIN | 20 % | 20,64 % | 693 |
| LOSS | 5 % | 4,75 % | 161 |
| REFUND | 5 % | 4,8 % | 168 |
| ROLLBACK | 5 % | 4,89 % | 169 |
| DUPLICATE | 10 % | 9,55 % | 338 |

- **Como cada número é medido**:
  - latência HTTP: no gerador, do envio até a leitura completa do corpo da resposta;
  - SQS fim a fim: do `SendMessage` até o `created_at` da transação, gravado quando o processamento obtém o lock da carteira (o commit vem alguns milissegundos depois); os dois relógios são o do host, porque as instâncias rodam nele;
  - outbox: `published_at − occurred_at` de cada evento criado na janela (direto no PostgreSQL); backlog e idade do evento mais antigo não publicado amostrados a cada 1 s; gauge `wallet_outbox_lag_seconds` raspado das instâncias;
  - entrega de eventos: um consumidor downstream no gerador drena a fila de eventos e mede recebimento − `occurredAt`;
  - servidor: `/metrics` de cada instância no início e no fim da janela (deltas dos contadores e histogramas);
  - PostgreSQL: `pg_stat_database` (commits, deadlocks) e `pg_stat_activity` a cada 250 ms (estado e espera das sessões das instâncias);
  - recursos: `docker stats` dos contêineres, CPU do host (`os.cpus()`) e CPU do processo gerador.
- **Verificações de correção ao final**: `POST /wallets/:id/reconciliation` de todas as carteiras, `assertLedgerConsistency` (SQL direto: saldo = créditos − débitos = último `balance_after`, cadeia contínua), toda transação `PROCESSED` que move saldo tem exatamente um lançamento e nenhuma outra tem, nenhuma `FAILED` ou pendente, toda operação entregue foi gravada uma única vez e com o mesmo `transactionId` respondido, DLQ vazia.

### Resultados

#### Throughput

|  | Valor |
| --- | ---: |
| Requisições HTTP na janela | 3.014 (100,3 req/s) |
| Respostas HTTP por segundo (mín / média / máx) | 83 / 100,3 / 109 |
| Mensagens SQS enviadas | 708 (23,6 msg/s) |
| Operações originais (sem replays) | 3.384 (112,6 op/s) |
| Novas transações gravadas (contador do servidor) | 110,6 /s |
| Commits no PostgreSQL | 263 /s |

#### Latência HTTP (ms, medida no gerador)

|  | n | p50 | p90 | p95 | p99 | máx |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| **todas** | 3.014 | 20,5 | 31,7 | 40,8 | 59,3 | 89,4 |
| respostas 200/202/422 | 3.014 | 20,5 | 31,7 | 40,8 | 59,3 | 89,4 |
| carteiras quentes | 599 | 20,7 | 33,8 | 44,1 | 67 | 89,4 |
| carteiras frias | 2.415 | 20,5 | 31,5 | 39,8 | 58,8 | 77,9 |
| BET | 1.792 | 20,3 | 31,3 | 38,7 | 56,4 | 89,4 |
| CONCURRENT_DUPLICATE | 118 | 22,6 | 32,3 | 47,6 | 59,5 | 59,6 |
| LOSS | 133 | 19,4 | 31,4 | 42,4 | 55,8 | 55,8 |
| REFUND | 135 | 22,6 | 33,5 | 46,7 | 67,6 | 69 |
| REPLAY | 177 | 8,7 | 14,6 | 20,3 | 32,9 | 47,9 |
| ROLLBACK | 138 | 21,4 | 36,5 | 42,9 | 73,3 | 76,4 |
| WIN | 521 | 21,8 | 34,6 | 42,7 | 60,9 | 74,7 |
| load-31761646-1 | 1.004 | 20,5 | 32 | 40,9 | 59,6 | 76,4 |
| load-31761646-2 | 1.003 | 20,6 | 31,2 | 37,7 | 56 | 89,4 |
| load-31761646-3 | 1.007 | 20,5 | 32,3 | 42 | 57 | 77,9 |

`REPLAY` = reenvio de operação já respondida; `CONCURRENT_DUPLICATE` = a cópia simultânea de um BET (a outra cópia conta como BET).

#### Status HTTP

| Status | Significado | n | % |
| --- | --- | ---: | ---: |
| 200 | PROCESSED (aplicada, ou replay) | 2.991 | 99,24 % |
| 422 | REJECTED (regra de negócio) | 23 | 0,76 % |

Rejeições de negócio (422) por `failureCode` — esperadas: carteiras de saldo baixo ficam sem saldo e liquidações de apostas rejeitadas não têm o que liquidar:

| failureCode | n | % do HTTP |
| --- | ---: | ---: |
| `INSUFFICIENT_FUNDS` | 22 | 0,73 % |
| `REFERENCE_NOT_PROCESSED` | 1 | 0,03 % |

**Erros: nenhum** (taxa de erro 0 %).

#### Capacidade do emulador SQS, medida sozinha antes da execução

3 remetentes no formato do relé da outbox (`SendMessageBatch` de 10 mensagens de ~1 kB, uma chamada após a outra, 200 grupos), numa fila FIFO nova, 5 s por rodada; a segunda rodada parte da profundidade deixada pela primeira:

| Rodada | Profundidade inicial | Mensagens/s | Lote p50 | Lote p95 |
| --- | ---: | ---: | ---: | ---: |
| 1 | 0 | 1.496 | 18,7 ms | 34,5 ms |
| 2 | 7.510 | 672 | 42,2 ms | 64,9 ms |

#### SQS (fila de apostas)

|  | Valor |
| --- | ---: |
| SendMessage no gerador p50 / p95 / p99 | 7,9 / 29,7 / 46,1 ms |
| Fim a fim (envio → processamento) p50 / p95 / p99 | 62 / 111 / 133 ms |
| Fim a fim máximo | 154 ms |
| Fim a fim p95 carteiras quentes / frias | 118 ms / 111 ms |
| Mensagens liquidadas pelos consumidores (na janela) | 23,1 /s |
| Resultado das mensagens (janela + drenagem) | `duplicate`: 6, `ack`: 702 |
| Profundidade máxima da fila (visíveis + em voo) | 5 |
| Mensagens na DLQ ao final | 0 |

#### Outbox, eventos e drenagem

|  | Valor |
| --- | ---: |
| Eventos criados na janela (ainda não publicados ao final) | 6.580 (0) |
| Atraso de publicação (commit → SQS) p50 / p95 / p99 | 165 / 337 / 420 ms |
| Atraso de publicação máximo | 594 ms |
| Backlog máximo (não publicados, amostra de 1 s) | 76 |
| Lag máximo (idade do mais antigo não publicado) | 376 ms |
| Gauge `wallet_outbox_lag_seconds` máximo | 0,35 s |
| Publicados / falhas de publicação (servidor, janela + drenagem) | 6.632 / 0 |
| Eventos com tentativa anterior falha | 0 |
| Consumidor downstream: recebidos / únicos / duplicados | 8.296 / 8.296 / 0 |
| Entrega downstream (evento → recebido) p50 / p95 / p99 | 164 / 296 / 348 ms |
| Drenagem: fila de apostas vazia após | 0 s |
| Drenagem: referências pendentes resolvidas após | 0 s |
| Drenagem: outbox vazia após | 0 s |
| Drenagem: eventos entregues após | 0 s |
| Drenagem total | 0 s |

#### Concorrência e idempotência

|  | Valor |
| --- | ---: |
| Conflitos de concorrência por motivo | nenhum |
| Retries por componente/motivo | `outbox,UNEXPECTED_ERROR`: 2 |
| Conflitos de idempotência (409) | nenhum |
| Deadlocks (`pg_stat_database`) | 0 |
| Sessões esperando lock de linha (média / máx) | 0 / 1 |
| Sessões ativas no banco (média / máx) | 0,4 / 3 |
| Duplicatas enviadas | replays HTTP 210 (181 conferidos), SQS com o mesmo messageId 7, SQS com messageId novo 42, pares simultâneos 143 (143 conferidos) |
| Duplicatas detectadas pelo servidor (camada/canal) | `inbox,sqs`: 6, `idempotency,http`: 295, `idempotency,sqs`: 37 |
| Violações de idempotência encontradas | 0 |

Onde as sessões ocupadas das instâncias estavam (`pg_stat_activity` a cada 250 ms durante a janela). `CPU` = executando; `Lock:*` = esperando lock de linha/transação; `Client:ClientRead` = transação aberta esperando o próximo comando da aplicação; `IO:WALSync`/`IPC:SyncRep`/`LWLock:WALWrite` = commit gravando o WAL:

| Estado | Espera | % das sessões ocupadas | Sessões por amostra |
| --- | --- | ---: | ---: |
| idle in transaction | `Client:ClientRead` | 74,6 % | 2,01 |
| active | `CPU` | 13,9 % | 0,38 |
| idle in transaction | `CPU` | 4,3 % | 0,12 |
| active | `IO:WalSync` | 3,4 % | 0,09 |
| active | `Client:ClientRead` | 1,9 % | 0,05 |
| active | `Lock:transactionid` | 1,2 % | 0,03 |
| idle in transaction | `IO:WalWrite` | 0,3 % | 0,01 |
| active | `IO:WalWrite` | 0,3 % | 0,01 |

#### Tempo de processamento no servidor (estimado pelos buckets do histograma, ms)

| Canal / resultado | n | média | p50 | p95 | p99 |
| --- | ---: | ---: | ---: | ---: | ---: |
| `POST /wagering/transactions` (HTTP) | 3.014 | 17 | 17,8 | 36,8 | 49,2 |
| `http,processed` | 2.698 | 17,2 | 18,2 | 36,2 | 49,2 |
| `sqs,processed` | 662 | 26,2 | 21,6 | 71,8 | 95,1 |
| `http,replay` | 295 | 10,6 | 6 | 27,1 | 46,8 |
| `sqs,replay` | 37 | 11 | 9,4 | 24,2 | 40,8 |
| `http,rejected` | 21 | 13 | 16,7 | 24,2 | 24,8 |
| `sqs,duplicate` | 6 | 10,6 | 10 | 23,5 | 24,7 |
| `sqs,rejected` | 3 | 21,1 | 17,5 | 24,3 | 24,8 |

Buckets de 5, 10, 25, 50, 100, 250, 500 ms...: os percentis são interpolados dentro do bucket, a média é exata.

#### Recursos durante a janela

| Instância | CPU (núcleos) | RSS ao final | Event loop p99 |
| --- | ---: | ---: | ---: |
| load-31761646-1 | 0,44 | 176 MiB | 10 ms |
| load-31761646-2 | 0,41 | 187 MiB | 1,9 ms |
| load-31761646-3 | 0,41 | 185 MiB | 4,9 ms |

| Contêiner | Fase | CPU média | CPU máx | Memória máx | Amostras |
| --- | --- | ---: | ---: | ---: | ---: |
| wagering-postgres-1 (postgres) | carga | 49 % | 61,1 % | 330 MiB | 15 |
| wagering-sqs-1 (sqs) | carga | 39 % | 51,2 % | 104 MiB | 15 |

`docker stats` expressa CPU em % de um núcleo (100 % = 1 núcleo).

CPU do host (visão do Windows, todas as CPUs lógicas): média 42,9 % (6,9 CPUs lógicas ocupadas), máxima 72,5 %. Processo gerador: 0,16 núcleo(s) em média.

CPU dos processos do host na janela, por grupo (os demais programas da máquina aparecem somados):

| Grupo | Núcleos (média) | Processos |
| --- | ---: | ---: |
| bun (instâncias e gerador) | 1,42 | 4 |
| outros processos do host | 0,66 | 55 |
| Docker Desktop / WSL (VM, encaminhamento de portas) | 0,26 | 7 |

#### Consistência ao final

| Verificação | Resultado |
| --- | --- |
| Reconciliação pela API | 200/200 consistentes, 0 divergentes, 0 erros (latência p50/p95 24/31,5 ms) |
| `assertLedgerConsistency` (SQL) | ok |
| Transações `FAILED` | 0 |
| Transações ainda pendentes | 0 |
| Transações sem o lançamento esperado (ou com lançamento indevido) | 0 |
| Operações entregues e não gravadas | 0 |
| Respostas com `transactionId` diferente do gravado | 0 |

Transações gravadas pelo provedor do teste (todas as fases; 0 passaram por `PENDING_REFERENCE`, contadas pelos eventos `WagerTransactionPendingReference`):

| Tipo | Status | failureCode | n |
| --- | --- | --- | ---: |
| BET | PROCESSED | — | 2.611 |
| WIN | PROCESSED | — | 767 |
| ROLLBACK | PROCESSED | — | 186 |
| LOSS | PROCESSED | — | 182 |
| REFUND | PROCESSED | — | 181 |
| BET | REJECTED | `INSUFFICIENT_FUNDS` | 23 |
| WIN | REJECTED | `REFERENCE_NOT_PROCESSED` | 1 |

#### Linha do tempo (blocos de 5 s; médias por segundo e máximos do bloco)

| t (s) | Fase | HTTP/s | Erros | SQS/s | Backlog outbox | Lag outbox (ms) | Fila SQS | Locks esperando | CPU host |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 13,6 | warmup | 102,8 | 0 | 22 | 57 | 261 | 0 | 0 | 62,3 % |
| 18,6 | steady | 101,8 | 0 | 23,4 | 65 | 352 | 1 | 0 | 72,5 % |
| 23,6 | steady | 100,8 | 0 | 24,6 | 64 | 316 | 2 | 1 | 47,4 % |
| 28,6 | steady | 100,8 | 0 | 22,8 | 66 | 340 | 2 | 0 | 52,6 % |
| 33,6 | steady | 101,2 | 0 | 23 | 47 | 315 | 2 | 0 | 65,6 % |
| 38,6 | steady | 100,4 | 0 | 22 | 56 | 212 | 2 | 0 | 44 % |
| 43,6 | steady | 91 | 0 | 24,2 | 76 | 376 | 2 | 0 | 49,2 % |

### Observações desta execução

- **Instâncias**: 0,42 núcleo em média por instância (inclui as threads de JIT e GC do runtime), com ~36,9 transações novas/s cada (~11,4 ms de CPU por transação, somando HTTP, consumidor SQS, relé da outbox e workers). Elas não estão saturadas: a carga é cadenciada abaixo da capacidade.
- **Host**: 6,9 de 16 CPUs lógicas ocupadas em média. Processos Bun (instâncias + gerador): 1,42 núcleos; PostgreSQL e MiniStack dentro da VM (docker stats): 0,88; processos do Docker Desktop/WSL visíveis ao Windows: 0,26; demais programas: 0,66. Os ~3,7 núcleos restantes não aparecem em nenhum processo legível sem privilégio de administrador: provavelmente a VM do Docker Desktop (vmmem) e o kernel do Windows encaminhando o tráfego localhost → VM de cada comando SQL e de cada chamada SQS. 
- **Latência**: p50 de 20,5 ms no gerador contra 17,8 ms medidos pelo servidor (histograma de `POST /wagering/transactions`). Sem saturação, a requisição gasta quase todo o tempo nas ~15 idas e voltas ao PostgreSQL da transação; os ~2,7 ms restantes são transporte local, parsing e o próprio gerador.
- **PostgreSQL**: 0,5 núcleo em média (máx. 0,6) dos 16 da VM, 263 commits/s. 79,2 % das sessões ocupadas estavam "idle in transaction", ou seja, com a transação aberta esperando o próximo comando da aplicação: o banco espera as instâncias, não o contrário. Não é o gargalo de recursos nesta configuração.
- **Contenção**: 1,2 % das sessões ocupadas esperavam um lock de linha (em média 0 sessões por amostra, máx. 1) — o `SELECT ... FOR UPDATE` da carteira, que serializa as operações de cada carteira entre todas as instâncias. Carteiras quentes (20 % do tráfego em 4): p95 de 44,1 ms contra 39,8 ms das frias. Nenhum lock timeout, deadlock ou conflito de versão: a espera é ordenada e não há retrabalho.
- **Outbox**: 219,3 eventos criados/s; metade publicada em até 165 ms e 99 % em até 420 ms após o commit — o intervalo de polling (250 ms) domina, e lotes cheios disparam um novo ciclo na hora. Backlog máximo de 76 eventos. Medido sozinho antes da execução, o emulador faz 1.496 msg/s a partir de 0 mensagens na fila e 672 msg/s a partir de 7.510 mensagens na fila: a vazão cai conforme a fila FIFO cresce. O consumidor downstream recebeu 8.296 eventos distintos e 0 repetidos: todo evento gravado chegou à fila.
- **Fila de apostas (SQS)**: fim a fim p50 62 ms / p99 133 ms; cada carteira é um MessageGroupId, então as mensagens de uma carteira são processadas uma de cada vez, em ordem (carteiras quentes p95 118 ms contra 111 ms das frias).
- **Erros**: nenhum (5xx, timeout ou falha de envio) na janela; as respostas 422 são rejeições de negócio esperadas pelo mix.

## Limitações e leitura honesta

- **Uma única máquina**: o gerador, as instâncias, o PostgreSQL e o MiniStack disputam as mesmas 16 CPUs lógicas (núcleos físicos com hyper-threading). Os números medem este notebook, não um ambiente de produção, e o gerador consome CPU que, em produção, seria dos clientes.
- **Docker Desktop (VM WSL2)**: PostgreSQL e MiniStack rodam numa VM; cada comando SQL e cada chamada SQS cruzam a rede virtual host↔VM, e o `fsync` de cada commit vai para um disco virtual. Uma transação de aposta faz ~15 idas e voltas ao banco (leitura de idempotência, lock da carteira, insert da transação, update do saldo, ledger, outbox, commit).
- **SQS emulado**: o MiniStack (Python, em memória, uma thread) não reproduz latência, limites nem escalabilidade do SQS real (rede de ~10–30 ms por chamada, cotas de throughput FIFO por fila/grupo). A calibração mostra que ele mesmo limita a vazão de mensagens, e que a vazão cai conforme a fila FIFO cresce: as latências e o backlog de eventos daqui medem principalmente o emulador. Em SQS real, o pipeline de eventos seria limitado pelo relé e pelas instâncias.
- **Malha fechada**: com concorrência fixa e sem pausa, o sistema opera saturado; as latências descrevem esse ponto (incluem fila) e não a experiência sob carga moderada. Para isso, use `TARGET_RPS`.
- **Escopo**: sem TLS, sem autenticação (`AUTH_MODE=none`), sem balanceador (round-robin feito pelo gerador), uma só moeda, janela curta (efeitos de longo prazo como autovacuum, inchaço de índices e crescimento do ledger não aparecem). Os logs em nível `info` (duas linhas por requisição, gravação síncrona em arquivo) fazem parte do custo medido.
- **Percentis do servidor** vêm de histogramas com buckets fixos (estimativas); os do gerador são exatos sobre todas as amostras.

## Como reproduzir

```bash
docker compose up -d --wait postgres sqs   # infraestrutura (o teste cria banco e filas próprios)
bun run test:load                          # perfil default: 3 instâncias, 64 workers, 60 s
LOAD_PROFILE=hot-wallet HOT_WALLETS=1 HOT_SHARE=0.8 DURATION_S=20 bun run test:load
TARGET_URLS=http://localhost:3001,http://localhost:3002,http://localhost:3003 bun run test:load   # stack já em execução
```

Neste ambiente a execução padrão leva alguns minutos além dos 70 s de carga: quase todo o resto é a drenagem dos eventos pelo emulador SQS. O processo termina com código 0 quando o veredito é PASS e 1 quando alguma verificação de correção falha (os logs das instâncias ficam em `test/.logs/` nesse caso).

| Variável | Padrão | Efeito |
| --- | --- | --- |
| `DURATION_S` / `WARMUP_S` | 60 / 10 | duração da janela medida e do aquecimento |
| `CONCURRENCY` | 64 | workers em malha fechada |
| `TARGET_RPS` | — | ritmo fixo total (latência a partir do horário agendado) |
| `WALLETS` / `HOT_WALLETS` / `HOT_SHARE` | 200 / 4 / 0.2 | carteiras, carteiras quentes e fração das operações nelas |
| `LOW_BALANCE_SHARE` | 0.05 | fração das carteiras frias abertas com saldo baixo (geram `INSUFFICIENT_FUNDS`) |
| `SQS_SHARE` | 0.2 | fração das operações enviadas pela fila |
| `MIX` | `BET=55,WIN=20,LOSS=5,REFUND=5,ROLLBACK=5,DUPLICATE=10` | pesos das ações |
| `INSTANCES` | 3 | instâncias iniciadas (ignorado com `TARGET_URLS`) |
| `TARGET_URLS` | — | URLs de instâncias já em execução (use as URLs diretas para que `/metrics` seja por instância) |
| `LOAD_DATABASE_URL` | — | banco da stack externa, só leitura (outbox, pendências, ledger) |
| `EVENTS_CONSUMERS` | 4 (0 com `TARGET_URLS`) | consumidores downstream da fila de eventos |
| `CALIBRATE_SQS` | 1 | mede o emulador SQS sozinho antes da execução (`0` desliga) |
| `DRAIN_TIMEOUT_S` | 600 | prazo para a drenagem (fila vazia, nada pendente, outbox publicada e entregue) |
| `INSTANCE_ENV_<VAR>` | — | repassa `<VAR>` às instâncias, ex.: `INSTANCE_ENV_DB_POOL_MAX=20` |
| `SEED` | 20261126 | semente das decisões do gerador |
| `LOAD_PROFILE` | default | nome do cenário no relatório |
| `LOAD_KEEP_LOGS` / `LOAD_REUSE_DATABASE` | — | manter logs das instâncias / reaproveitar `wagering_load` |
