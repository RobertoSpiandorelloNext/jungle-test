# Wagering processor (desafio backend Jungle Gaming)

Esta é a minha solução para o desafio técnico da Jungle Gaming. O serviço recebe transações de aposta dos provedores (BET, WIN, LOSS, REFUND e ROLLBACK), por HTTP ou pela fila SQS, e mantém o saldo de cada wallet junto com um ledger imutável. O que deu mais trabalho foi manter saldo e ledger certos quando a mesma mensagem chega duas vezes ou quando um REFUND aparece antes da aposta que ele cancela. E tudo isso com três instâncias mexendo na mesma wallet ao mesmo tempo.

Aqui ficam as instruções para rodar e testar. Decisões de projeto, trade-offs e o que ficou de fora estão no [ARCHITECTURE.md](ARCHITECTURE.md).

## Stack

Bun 1.4 (runtime, pacotes e testes), TypeScript em modo estrito, NestJS 12, PostgreSQL 18, MikroORM 7 e SQS emulado com MiniStack, tudo rodando no Docker Compose.

Usei o MiniStack no lugar do LocalStack porque, desde março de 2026, a imagem do LocalStack só sobe com token de conta, e quem fosse rodar o projeto teria que se cadastrar. Ele é open source e cobre o que o projeto usa do SQS; os detalhes estão na seção 3 do ARCHITECTURE.md.

## Requisitos

- Docker Engine 25+ e Docker Compose 2.20.2+ (o compose usa `depends_on.required` e `start_interval` nos healthchecks).
- Bun 1.4.5+, só para rodar fora do Docker e para os testes.

Portas usadas: 3000 (nginx), 3001 a 3003 (instâncias), 5432 (Postgres) e 4566 (MiniStack). Se alguma estiver ocupada, troque pelas variáveis `HTTP_PORT`, `APP1_PORT`, `APP2_PORT`, `APP3_PORT`, `POSTGRES_PORT` e `SQS_PORT`. Rodando com Bun, troque `PORT`.

## Subindo com Docker Compose

```bash
docker compose up -d --build --wait
curl http://localhost:3000/health/ready
```

Esse comando sobe:

- o Postgres e o MiniStack (as filas são criadas pelo script em `infra/ministack`);
- um container que aplica as migrations e termina;
- três instâncias da aplicação;
- um nginx na porta 3000, que distribui as requisições entre as instâncias.

Cada instância faz tudo: atende a API, consome a fila, publica os eventos da outbox e resolve as referências pendentes. O header `X-Instance-Id` da resposta diz qual delas atendeu.

Para parar: `docker compose down` (com `-v` os dados também vão embora).

## Rodando com Bun

```bash
bun install
bun run infra:up        # só Postgres e MiniStack
bun run migration:up
bun run start           # http://localhost:3000
```

Para ter mais de uma instância no host, troque a porta e o id: `PORT=3001 INSTANCE_ID=a bun run start`. Com `APP_ROLES` dá para escolher o que cada uma executa (`api`, `consumer`, `outbox-relay`, `pending-worker`).

Rode o Bun sempre a partir da raiz do projeto. Ele só lê o `tsconfig.json` da pasta atual, e sem esse arquivo os decorators do Nest não funcionam.

## Exemplos

```bash
# cria uma wallet; saldo inicial maior que zero gera uma transação interna OPENING com o crédito no ledger
curl -s -X POST localhost:3000/wallets -H 'content-type: application/json' \
  -d '{"playerId":"0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1","initialBalance":{"amount":"1000.00","currency":"BRL"}}'
# 201 {"id":"<walletId>","playerId":"...","balance":{"amount":"1000.00","currency":"BRL"},"version":1}

# aposta; repetindo o mesmo comando a resposta é a mesma, com "idempotentReplay": true
curl -s -X POST localhost:3000/wagering/transactions -H 'content-type: application/json' \
  -H 'Idempotency-Key: provider-a:transaction-123' \
  -d '{"providerId":"provider-a","externalTransactionId":"transaction-123","playerId":"0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1",
       "walletId":"<walletId>","roundId":"round-987","gameId":"fortune-chimp","kind":"BET","money":{"amount":"25.00","currency":"BRL"}}'
# 200 {"transactionId":"...","status":"PROCESSED","balance":{"amount":"975.00","currency":"BRL"},"idempotentReplay":false}

# reembolso da aposta (REFUND e ROLLBACK precisam de referenceExternalTransactionId)
curl -s -X POST localhost:3000/wagering/transactions -H 'content-type: application/json' \
  -H 'Idempotency-Key: provider-a:refund-1' \
  -d '{"providerId":"provider-a","externalTransactionId":"refund-1","playerId":"0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1",
       "walletId":"<walletId>","roundId":"round-987","gameId":"fortune-chimp","kind":"REFUND",
       "money":{"amount":"25.00","currency":"BRL"},"referenceExternalTransactionId":"transaction-123"}'

# consultas
curl -s localhost:3000/wallets/<walletId>
curl -s "localhost:3000/wallets/<walletId>/ledger?limit=50"      # use o nextCursor da resposta para a próxima página
curl -s localhost:3000/providers/provider-a/wagering/transactions/transaction-123
curl -s -X POST localhost:3000/wallets/<walletId>/reconciliation

# a mesma operação pela fila (o consumidor chama o mesmo caso de uso da API)
docker compose exec sqs awslocal sqs send-message \
  --queue-url http://localhost:4566/000000000000/wager-transactions.fifo \
  --message-group-id <walletId> --message-deduplication-id msg-123 \
  --message-body '{"messageId":"msg-123","type":"WagerTransactionRequested","occurredAt":"2026-07-29T15:00:00.000Z",
    "data":{"providerId":"provider-a","externalTransactionId":"transaction-456","idempotencyKey":"provider-a:transaction-456",
    "playerId":"0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1","walletId":"<walletId>","roundId":"round-987",
    "gameId":"fortune-chimp","kind":"BET","money":{"amount":"10.00","currency":"BRL"}}}'

# eventos publicados pela outbox
docker compose exec sqs awslocal sqs receive-message --max-number-of-messages 10 \
  --queue-url http://localhost:4566/000000000000/wallet-events.fifo

# métricas e health
curl -s localhost:3000/metrics | grep '^wallet_'
curl -s localhost:3001/health/live
```

Cada tipo de resultado tem um status HTTP próprio, igual em todos os endpoints, para o provedor saber se pode reenviar sem ter que interpretar a mensagem de erro. Os erros vêm em `application/problem+json` (RFC 9457), com um `code` estável e o campo `retryable`.

| Situação | Status |
|---|---|
| transação processada (nova ou replay) | 200 |
| aceita, esperando a transação referenciada | 202 |
| rejeitada por regra de negócio (vem com `failureCode`) | 422 |
| payload, header ou cursor inválido | 400 |
| corpo com `Content-Type` que não é JSON / maior que 16 KiB | 415 / 413 |
| recurso inexistente | 404 |
| conflito de idempotência | 409 |
| falha temporária (banco fora, lock demorando) | 503 com `Retry-After` |

A lista completa, com os códigos de cada caso, está na [seção 12 do ARCHITECTURE.md](ARCHITECTURE.md#12-api-e-códigos-de-status).

## Testes

Antes de rodar, suba a infraestrutura com `bun run infra:up`. Os testes criam e migram o próprio banco (`wagering_test`) e usam filas com nome único, então não interferem nos dados de desenvolvimento.

| Comando | O que cobre | Testes | Tempo |
|---|---|---|---|
| `bun run test:unit` | domínio e casos de uso, sem banco nem fila | 625 | menos de 1 s |
| `bun run test:integration` | migrations, constraints e triggers, repositórios, consumidor e publisher SQS, API HTTP e os testes e2e (`test:e2e`) | 343 | ~90 s |
| `bun run test:concurrency` | os cenários de concorrência do enunciado, com 3 ou mais processos reais da aplicação | 18 | ~70 s |
| `bun run test:chaos` | opcional: pausa o Postgres e o SQS no meio da carga | 2 | ~20 s |
| `bun run test:load` | teste de carga; o relatório vai para [load/results/latest.md](load/results/latest.md) | | ~5 min |
| `bun run test:all` | unitários, integração e concorrência, um depois do outro | 986 | ~3 min |
| `bun run typecheck` | `tsc --noEmit` | | |

Os testes de integração, de concorrência e de carga usam Postgres e MiniStack de verdade. As exceções são `test/integration/http`, que testa a camada HTTP real (controllers, validação, guard e formato dos erros) com os casos de uso trocados por stubs, e `test/integration/messaging`, que usa o MiniStack real mas também põe um stub no lugar do caso de uso. O fluxo completo está coberto em `test/integration/e2e` e em `test/concurrency`. Nos testes com Postgres, todo fluxo que movimenta dinheiro termina conferindo se o saldo da wallet bate com o saldo recalculado a partir do ledger.

Algumas observações:

- Não rode duas suítes ao mesmo tempo no mesmo banco. As instâncias que os testes sobem rodam o relay da outbox e o worker de pendentes sobre o banco inteiro e acabam pegando dados da outra suíte. O `test:all` já roda tudo em sequência. Se precisar isolar, aponte `TEST_DATABASE_URL` para outro banco; ele é criado e migrado na hora.
- O teste de caos pausa os containers `postgres` e `sqs` do compose, então não rode nada junto com ele. O script já define `RUN_CHAOS=1`.
- As instâncias criadas pelos testes gravam a saída em `test/.logs/`. Na suíte e2e, `E2E_LOG_LEVEL=info` mostra os logs das instâncias que rodam no próprio processo.
- O teste de carga ocupa praticamente a CPU toda, então rode ele sozinho. Também há os perfis `test:load:hot-wallet` e `test:load:paced`, e dá para apontar para uma stack já rodando com `TARGET_URLS=http://localhost:3001,http://localhost:3002,http://localhost:3003 bun run test:load`.

## Migrations

```bash
bun run migration:up              # aplica as pendentes; execuções simultâneas são serializadas por um advisory lock
bun run migration:down            # desfaz a última
bun run migration:down -- --all   # desfaz todas
bun run migration:status
bunx --bun mikro-orm migration:list
```

Os arquivos ficam em `src/infrastructure/persistence/migrations`. Escrevi o SQL de cada um à mão, e todos têm `down()`. Uma migration nova precisa ser registrada em `schema-migrations.ts`.

## Configuração

Nenhuma variável é obrigatória (a exceção é `OIDC_ISSUER`, quando `AUTH_MODE=oidc`); os padrões servem para desenvolvimento local. A lista completa está no [.env.example](.env.example), e a validação, em `src/config/app-config.ts`. As mais importantes:

| Variável | Padrão | Para que serve |
|---|---|---|
| `PORT`, `HOST` | `3000`, `0.0.0.0` | HTTP |
| `APP_ROLES` | todos | `api`, `consumer`, `outbox-relay`, `pending-worker` |
| `DATABASE_URL` | `postgresql://wagering:wagering@localhost:5432/wagering` | Postgres |
| `DB_POOL_MAX`, `DB_LOCK_TIMEOUT_MS` | `10`, `3000` | tamanho do pool e espera máxima pelo lock da wallet |
| `DB_STATEMENT_TIMEOUT_MS` | `5000` | limite por instrução (o cliente desiste 2 s depois) |
| `SQS_ENDPOINT`, `AWS_REGION` | `http://localhost:4566`, `us-east-1` | SQS / MiniStack |
| `SQS_MAX_RECEIVE_COUNT` | `5` | tentativas antes da DLQ (igual ao `maxReceiveCount` da fila) |
| `SQS_VISIBILITY_TIMEOUT_SECONDS`, `SQS_RETRY_BASE_SECONDS`, `SQS_RETRY_MAX_SECONDS` | `30`, `2`, `300` | visibilidade e backoff dos retries |
| `PENDING_REFERENCE_MAX_ATTEMPTS`, `PENDING_REFERENCE_BASE_DELAY_MS`, `PENDING_REFERENCE_MAX_DELAY_MS` | `10`, `1000`, `60000` | quanto tempo esperar por uma referência (cerca de 5 min) |
| `SHUTDOWN_GRACE_MS` | `15000` | prazo do graceful shutdown |
| `AUTH_MODE` | `none` | `none` ou `oidc` |
| `LOG_LEVEL` | `info` | nível dos logs |

## Autenticação (opcional)

Por padrão a autenticação fica desligada (`AUTH_MODE=none`); o motivo está na [seção 15 do ARCHITECTURE.md](ARCHITECTURE.md#15-autenticação). Mesmo assim deixei pronta a integração com um Identity Provider externo, usando um Keycloak num perfil separado do compose:

```bash
AUTH_MODE=oidc docker compose --profile auth up -d --build --wait     # o Keycloak fica na porta 8081

TOKEN=$(curl -s -d grant_type=client_credentials -d client_id=provider-a -d client_secret=provider-a-secret \
  http://localhost:8081/realms/wagering/protocol/openid-connect/token | sed -E 's/.*"access_token":"([^"]+)".*/\1/')

curl -s -X POST localhost:3000/wallets -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"playerId":"0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1","initialBalance":{"amount":"100.00","currency":"BRL"}}'
```

Sem token, ou com token inválido, dá 401. Se o `providerId` do body ou da URL for diferente do que está no token, dá 403 (`PROVIDER_MISMATCH`). Health e métricas continuam abertos. O realm vem de `infra/keycloak/wagering-realm.json`, com os clients `provider-a` e `provider-b`; os segredos ali são só para demonstração.

## Estrutura

```
src/
  domain/          Money, Wallet, WagerTransaction, ledger, inbox/outbox, eventos e regras (TypeScript puro)
  application/     casos de uso e portas (UnitOfWork, repositórios, publisher, métricas, identidade)
  infrastructure/  adaptadores: persistence (MikroORM + migrations), messaging (SQS), observability, auth
  interfaces/      http, consumidor SQS, workers e o contrato de entrada comum
  modules/         wiring do Nest
  bootstrap.ts     papéis da instância e graceful shutdown
test/              unit, integration, concurrency e helpers (banco, filas, instâncias reais)
load/              teste de carga e relatórios
infra/             filas do MiniStack, nginx e realm do Keycloak
```

## Problemas comuns

- `bun install` falha dentro do `docker build` com erro de certificado: é proxy ou antivírus inspecionando HTTPS. Configure a CA do proxy no build ou desligue essa inspeção enquanto o build roda.
- No Windows, um sinal enviado por outro processo derruba o Bun sem passar pelos handlers. Para ter graceful shutdown, use Ctrl+C no próprio terminal ou rode em Docker. Os testes disparam o desligamento por IPC, que funciona em qualquer sistema.
- Para investigar, use os logs, que saem em JSON no stdout (`docker compose logs -f app-1`) com `correlationId`, `messageId`, `transactionId`, `walletId` e `providerId`.
