# Arquitetura e decisões

Aqui explico como o serviço foi montado e por que fiz cada escolha, incluindo o que deixei de fora. Para rodar o projeto, veja o [README.md](README.md).

## 1. Invariantes

O enunciado lista o que não pode acontecer: débito ou crédito duplicado, evento perdido depois do commit e saldo negativo. Não deixei isso só por conta da aplicação. Ela evita chegar num estado inválido e, se algum bug deixar passar, o banco recusa a transação.

| Invariante | Na aplicação | No banco |
|---|---|---|
| Não duplicar débito ou crédito | chave de idempotência persistida, inbox por `(consumer, messageId)`, lock por wallet | `uq_wager_tx_provider_idempotency`, `uq_wager_tx_provider_external`, `uq_ledger_transaction`, `pk_inbox_messages`, `uq_wager_tx_single_reversal` |
| Saldo nunca negativo | `Wallet.debit` confere o saldo; reversões sem saldo são rejeitadas | `ck_wallets_balance_non_negative` e os checks de saldo do ledger |
| Saldo igual ao ledger | `debit` e `credit` sempre devolvem o lançamento junto com a mudança de saldo | triggers `wallet_ledger_consistency`, `ledger_chain_integrity` e `ledger_direction_integrity` (verificados no commit), `uq_ledger_wallet_version`, `ck_ledger_balanced` |
| Ledger imutável | `WalletLedgerEntry` não tem setters e a instância é congelada | trigger que recusa UPDATE, DELETE e TRUNCATE |
| Sem lost update | `SELECT ... FOR UPDATE` na wallet e `UPDATE ... WHERE version = :esperada` | uma versão por wallet no ledger |
| Evento só depois do commit, e nenhum perdido | eventos gravados na outbox, na mesma transação SQL | `outbox_immutable` (o payload não muda e a publicação não é desfeita) |
| Transições de estado válidas | métodos de transição da `WagerTransaction` | `wager_tx_state_guard` (estado terminal e colunas de negócio imutáveis) |

Nos testes com Postgres, todo fluxo que movimenta dinheiro termina chamando o helper `assertLedgerConsistency`, que compara o saldo da wallet com o saldo recalculado a partir do ledger.

## 2. Visão geral

```
        HTTP (NestJS/Express)                       SQS wager-transactions.fifo
                 |                                             |
     controllers + validação (zod)             consumidor (inbox, ack depois do commit,
                 |                              retry com backoff, DLQ)
                 +----------------------+----------------------+
                                        |
                        SubmitWagerTransactionUseCase (o mesmo nos dois canais)
                                        |
                    TransactionProcessor + WageringPolicy (regras de negócio puras)
                                        |
                  uma transação SQL: inbox, lock da wallet, transação, saldo, ledger, outbox
                                        |
                                   PostgreSQL 18
                                        |
          +-----------------------------+-----------------------------+
   relay da outbox            worker de referências pendentes     amostrador de métricas
          |
   SQS wallet-events.fifo (eventos de integração)
```

O código segue a separação de sempre entre domínio, aplicação e infraestrutura, com as dependências apontando para dentro:

- `src/domain`: `Money`, `Wallet`, `WagerTransaction`, `WalletLedgerEntry`, inbox, outbox, eventos e a política de regras. É TypeScript puro, sem import de Nest, MikroORM, AWS SDK ou zod.
- `src/application`: os casos de uso e as portas que eles precisam (`UnitOfWork`, repositórios, publisher de eventos, métricas, logger, identidade do provedor). Também não usei decorators do Nest aqui: os casos de uso são criados por factories em `src/modules/application.module.ts`.
- `src/infrastructure`: os adaptadores (MikroORM/Postgres, SQS, pino, Prometheus, OIDC).
- `src/interfaces`: o que recebe trabalho de fora (controllers HTTP, consumidor SQS e workers agendados) e o contrato de entrada que os dois canais usam.
- `src/modules`, `src/bootstrap.ts` e `src/main.ts`: o wiring do Nest e o ciclo de vida do processo.

A mesma imagem roda qualquer combinação de papéis (`APP_ROLES=api,consumer,outbox-relay,pending-worker`). No compose as três instâncias rodam tudo, mas em produção daria para escalar cada papel separadamente.

O desligamento é o mesmo para SIGTERM, SIGINT ou uma mensagem IPC `{type:'shutdown'}`:

1. o readiness passa a responder 503 e as respostas saem com `Connection: close`, para o balanceador parar de mandar tráfego;
2. o consumidor para de buscar mensagens, termina as que já começou e devolve a visibilidade das que recebeu e não começou;
3. ao mesmo tempo, o relay e o worker terminam o lote atual;
4. o servidor HTTP fecha e depois o pool do banco.

Testei com `docker compose stop`, que manda SIGTERM real no Linux, e o processo sai com código 0 em alguns milissegundos.

## 3. Stack e por que MikroORM

Bun, TypeScript estrito, NestJS, Postgres e SQS eram obrigatórios. O Nest (12, com Express) eu uso como camada de entrega e para injeção de dependência; o núcleo não depende dele. Sobre o resto:

- MikroORM 7, a opção preferida do enunciado. Explico abaixo como usei.
- MiniStack 1.5.44 como SQS. Desde 23/03/2026 a imagem do LocalStack exige `LOCALSTACK_AUTH_TOKEN`, ou seja, quem fosse avaliar teria que criar conta. O MiniStack é MIT, não pede conta e implementa FIFO, deduplicação, grupos, visibilidade e redrive para DLQ. Validei esse comportamento com o AWS SDK v3 antes de adotar.
- pino para logs em JSON e `@prometheus-io/client` para métricas (é o sucessor oficial do `prom-client`, com quase a mesma API).
- zod para validar a entrada, com um contrato só (`src/interfaces/contracts`) para HTTP e SQS.

### Como usei o MikroORM

As classes de domínio não têm decorators de ORM. Criei classes de persistência separadas (`src/infrastructure/persistence/records`), mapeadas com `EntitySchema` tipado, e mappers que convertem entre registro e domínio. Na volta do banco, os objetos são montados com as factories `rehydrate`, que não revalidam regras.

A unidade de trabalho é um fork do `EntityManager` com uma transação SQL. `MikroOrmUnitOfWork.run()` chama `orm.em.fork().transactional(...)` em READ COMMITTED (a reconciliação usa REPEATABLE READ) e configura `statement_timeout` e `lock_timeout` com escopo de transação (`set_config(..., true)`). Isso evita que a configuração vaze para a próxima transação que pegar a mesma conexão do pool. Todo erro passa por um tradutor só, até os que aparecem no próprio COMMIT, como os dos triggers diferidos e as falhas de serialização. É ele que transforma o erro do driver em algo que o caso de uso entende: transitório, permanente ou violação de unicidade.

Para os locks uso `LockMode.PESSIMISTIC_WRITE`, que gera `FOR UPDATE` na wallet e na transação. Os claims em lote eu escrevi em SQL, porque o `LockMode` não cobre o que eles precisam. Na outbox é um advisory lock por wallet mais `FOR UPDATE ... SKIP LOCKED` (seção 10). Nas referências pendentes é um `UPDATE ... RETURNING` com `SKIP LOCKED` (seção 8).

Os repositórios não esperam o flush: escrevem na hora, na ordem em que são chamados (`em.insert`, `insertMany`, `nativeUpdate` e SQL nativo nos casos especiais), e as leituras usam `disableIdentityMap`. A ordem das instruções importa por causa das FKs e dos triggers, e desse jeito uma violação aparece na chamada que a causou. O `UPDATE` condicional por versão também não deixa cópia desatualizada no identity map, e o SQL das partes críticas roda do jeito que eu escrevi. Abri mão do batching automático do flush, o que aqui não fez diferença.

O dinheiro fica em `numeric(20,2)`, com a moeda numa coluna `char(3)` separada. O MikroORM devolve `numeric` como string exata (`runtimeType: 'string'`), e essa string vai direto para `Money.from`. O valor nunca passa por `number`.

As migrations são SQL escrito à mão e todas têm `down()`. A lista é explícita, sem varrer diretório. O `migrate.ts` (`up`, `down [--all]`, `status`) usa um advisory lock para que duas execuções simultâneas não se atropelem, e o CLI do MikroORM também funciona.

## 4. Modelo de domínio

### Money

`Money` é imutável e guarda o valor em centavos num `bigint`, com escala fixa de 2. As contas são exatas e nada é arredondado; uma entrada com 3 casas é recusada.

`Money.from` é o parser da entrada e só aceita `^(0|[1-9]\d{0,17})\.\d{2}$`. Fica de fora tudo que não tenha exatamente duas casas, inclusive `"10.5"` e `"10"`, além de sinal, espaços, zeros à esquerda, notação científica, `NaN`, `Infinity` e string vazia. Interpretei a "escala fixa de 2 casas" do enunciado como regra do contrato de entrada. Isso evita normalizar valores sem avisar e deixa o `payloadHash` canônico. O limite de 18 dígitos inteiros existe para caber em `numeric(20,2)`.

Valor negativo só aparece como resultado de conta, por exemplo na diferença da reconciliação, que sai como `"-5.00"`. O modelo é multi-moeda: somar ou comparar moedas diferentes lança `CurrencyMismatchError`. O desafio usa só BRL, e uma wallet em outra moeda é uma wallet separada.

### Wallet

`Wallet.open` cria a wallet com `version = 1`. Se o saldo inicial for positivo, devolve também o lançamento de abertura (crédito de zero até o saldo inicial, na versão 1), que é gravado junto com uma transação interna `OPENING`.

`debit` e `credit` alteram o saldo, incrementam a versão e devolvem o lançamento correspondente. Não existe outro jeito de mudar o saldo. Com isso o ledger forma uma sequência sem buracos por wallet (versões 1, 2, 3...; numa wallet aberta com saldo zero não há lançamento na versão 1, e a sequência começa na 2), e o saldo após o último lançamento é sempre o saldo da wallet. O banco confere isso no commit.

### WagerTransaction

| Estado atual | PROCESSED | PENDING_REFERENCE | REJECTED | FAILED |
|---|---|---|---|---|
| `PENDING` (só em memória, nunca é gravado) | `markProcessed` | `markPendingReference` | `reject` | `fail` |
| `PENDING_REFERENCE` | `markProcessed` | `registerReferenceAttempt` (nova tentativa) | `reject` | `fail` |
| `PROCESSED`, `REJECTED`, `FAILED` | terminais: qualquer transição lança `InvalidTransactionStateError` | | | |

`create` valida a referência de acordo com o tipo: REFUND e ROLLBACK exigem referência, BET não aceita, e nenhuma transação referencia a si mesma. Também valida o valor, que precisa ser maior que zero, exceto em LOSS, que aceita `0.00`. A transação guarda o saldo observado no momento da decisão (`resultBalance`), que é o que o replay devolve.

A `OPENING` é interna. Tem factory própria e usa o provider reservado `__internal__`, que não passa na validação de `providerId` da API, então não dá para enviá-la nem por HTTP nem pela fila.

### Ledger, inbox, outbox e eventos

`WalletLedgerEntry` não tem campo mutável nem método de transição, e a instância é congelada. A factory `create` confere a conta (`saldo antes ± valor = saldo depois`), a moeda e a versão, e recusa saldo negativo.

`InboxMessage` é o registro de deduplicação por `(consumerName, messageId)`, gravado na mesma transação dos efeitos da mensagem. `OutboxMessage` é o evento esperando publicação, com tentativas, próximo horário (backoff de 0,5 s até 60 s) e data de publicação; o id é o próprio `eventId`.

`IntegrationEvent<T>` é uma classe abstrata, e cada evento é uma subclasse com o seu `eventType` e `version`. No `data`, dinheiro vai como `MoneyProps` (strings) e datas vão como strings ISO.

| Evento | Quando é emitido |
|---|---|
| `WalletOpened` | wallet criada |
| `WalletBalanceChanged` | só quando o saldo muda (o crédito de abertura também conta) |
| `WagerTransactionProcessed` | qualquer transação aplicada, inclusive LOSS e OPENING |
| `WagerTransactionRejected` | rejeição por regra de negócio, também quando a referência nunca chega |
| `WagerTransactionPendingReference` | a referência ainda não existe, ou ainda não foi liquidada, quando a transação chega |
| `WagerTransactionFailed` | falha permanente de infraestrutura (estado FAILED) |

Todos usam a wallet como `MessageGroupId` na fila de eventos.

## 5. Regras de negócio e como interpretei o enunciado

| Operação | Saldo | Ledger | Referência |
|---|---|---|---|
| BET | débito | um DEBIT | não aceita |
| WIN | crédito | um CREDIT | opcional, precisa ser uma BET |
| LOSS | não muda | nenhum lançamento | opcional, precisa ser uma BET |
| REFUND | crédito | um CREDIT | obrigatória, precisa ser uma BET |
| ROLLBACK | o inverso da referência | um lançamento invertido | obrigatória: BET, WIN ou REFUND |

A decisão fica numa função pura, `evaluateWagerTransaction` (`src/domain/wagering/wagering-policy.ts`), que tem testes para cada caso. A ordem é: primeiro a titularidade (o player é dono da wallet? a moeda é a mesma?), depois a referência (existe, é de um tipo permitido, é da mesma wallet, player, moeda e rodada, já foi liquidada, tem o mesmo valor, ainda não foi revertida) e por fim o movimento do saldo.

Onde o enunciado deixava espaço para interpretação, decidi assim:

1. Uma transação só pode ser revertida uma vez no total, seja por REFUND ou por ROLLBACK. O enunciado proíbe reverter duas vezes "pelo mesmo tipo de operação", mas aplicar a regra ao pé da letra deixaria uma BET ser reembolsada e também revertida, e a aposta seria devolvida em dobro. O índice único parcial `uq_wager_tx_single_reversal` reforça isso no banco.
2. O ROLLBACK inverte a direção do lançamento original: de uma BET vira crédito; de um WIN ou REFUND vira débito. Se esse débito deixar o saldo negativo, a transação é rejeitada com `REVERSAL_INSUFFICIENT_FUNDS`, um código diferente do `INSUFFICIENT_FUNDS` da aposta sem saldo. A rejeição fica gravada e gera evento.
3. A reversão precisa ter o mesmo valor da referência. Reversão parcial ficou fora do escopo (`REFERENCE_AMOUNT_MISMATCH`).
4. Se a referência existe mas ainda não foi liquidada (por exemplo, um ROLLBACK de um REFUND que ainda espera a sua BET), a dependente também espera. Se a janela acabar, o código é `REFERENCE_NOT_PROCESSED`. Se a referência já foi rejeitada ou falhou, a rejeição é imediata, com o mesmo código.
5. Wallet inexistente não vira transação gravada, porque não haveria wallet para a FK nem para o ledger. Pela API a resposta é 404 (`WALLET_NOT_FOUND`). Pela fila, a mensagem vai para a DLQ com esse motivo e pode ser reprocessada depois.
6. Rejeições de negócio ficam gravadas (`REJECTED`, com `failureCode` e saldo observado), então repetir a operação devolve o mesmo resultado. Payload inválido (400) não é gravado.
7. A chave de idempotência vale por provedor (`UNIQUE (provider_id, idempotency_key)`). Se a mesma `(providerId, externalTransactionId)` chegar com outra chave, a resposta é conflito (409 `EXTERNAL_TRANSACTION_CONFLICT`) e nada é processado de novo.
8. Quando o provedor reenvia uma transação que está em `PENDING_REFERENCE`, o serviço tenta resolver a referência na hora, sem gastar uma das tentativas agendadas, e responde com `idempotentReplay: true`.
9. UUIDs são aceitos em maiúsculas ou minúsculas e convertidos para minúsculas, que é como o Postgres devolve. Sem isso, um `playerId` em maiúsculas seria rejeitado como se fosse de outro jogador.
10. Uma BET já revertida está cancelada, e um WIN ou LOSS que aponte para ela é rejeitado (`REFERENCE_ALREADY_REVERSED`), senão a aposta devolvida ainda renderia prêmio. O caminho inverso é aceito: o provedor pode reembolsar ou reverter uma BET que já teve resultado. O enunciado não proíbe, e na prática o provedor pode anular uma rodada depois do resultado. A reversão continua sendo única, e para desfazer um prêmio o provedor manda o ROLLBACK do WIN.

## 6. Concorrência

A unidade de concorrência é a wallet. Toda operação que pode mexer no saldo começa com `SELECT ... FOR UPDATE` na linha da wallet. Operações na mesma wallet entram numa fila no Postgres, não importa de qual instância venham, e wallets diferentes andam em paralelo, sem lock global.

Depois do lock, o saldo é gravado com `UPDATE wallets SET balance, version WHERE id = :id AND version = :esperada`. Com o lock isso nunca deveria falhar, mas, se nenhuma linha for atualizada, o erro é tratado como conflito transitório e a operação é repetida. Fica como redundância; se algo escapar dos dois, as constraints e triggers da seção 11 recusam a transação.

Escolhi lock pessimista em vez de só otimista por causa das wallets "quentes". Quando o mesmo jogador manda muitas apostas ao mesmo tempo, ou no cenário de 50 apostas iguais, o lock otimista gera uma avalanche de retries e uma latência difícil de prever, enquanto o lock de linha forma uma fila justa. `SERIALIZABLE` teria o mesmo problema de abortar e repetir. Um advisory lock funcionaria, mas teria que ser liberado à mão; o lock de linha é liberado sozinho no commit, no rollback ou quando a conexão cai.

Não há deadlock porque toda transação trava no máximo uma wallet (a referência tem que ser da mesma), sempre na mesma ordem: primeiro a chave da inbox, depois a wallet, depois as linhas de transação. O `lock_timeout` (3 s por padrão) limita a espera. Se estourar, a API responde 503 `LOCK_TIMEOUT` com `Retry-After`, e o consumidor tenta de novo mais tarde.

Em READ COMMITTED cada instrução enxerga o último commit. Por isso, depois de pegar o lock, o caso de uso lê a chave de idempotência de novo: uma requisição duplicada que estava esperando na fila encontra a transação já confirmada e responde como replay.

No cenário obrigatório (saldo de 100,00 e duas apostas de 80,00 ao mesmo tempo), a primeira pega o lock, debita e confirma, deixando 20,00. A segunda pega o lock em seguida, vê 20,00 e é rejeitada com `INSUFFICIENT_FUNDS`. Fica um único DEBIT no ledger, e reenviar qualquer uma das duas é replay.

Com várias instâncias nada muda, porque toda a coordenação acontece no Postgres (lock de linha, unicidade e `SKIP LOCKED` nos workers). A ordenação e a deduplicação do SQS FIFO (`MessageGroupId` = wallet) ajudam, mas são só otimização.

### Banco lento ou fora do ar

Cada transação tem `statement_timeout` de 5 s, aplicado pelo servidor. Se o servidor travar, ou a rede cair no meio, ele não consegue aplicar esse limite. Para cobrir isso, o driver também tem `query_timeout` (o statement timeout mais 2 s). Nos dois casos a resposta é 503 `SERVICE_UNAVAILABLE`, e a requisição nunca fica pendurada.

Se a resposta de um COMMIT se perder, não há duplicidade: pelo HTTP, o retry com a mesma chave vira replay; pela fila, a mensagem que não recebeu ack volta e é reconhecida pela inbox. O teste de caos (`bun run test:chaos`) pausa o Postgres e o SQS no meio da carga e confirma o 503 com `Retry-After`, os retries do consumidor e o exactly-once quando tudo volta.

## 7. Idempotência

A fonte da verdade é o header `Idempotency-Key` (ou `data.idempotencyKey`, pela fila), gravado com unicidade `(provider_id, idempotency_key)`. Não há cache em memória.

O `payloadHash` é o SHA-256 (hex minúsculo) de um JSON canônico só com os campos de negócio: `providerId`, `externalTransactionId`, `playerId`, `walletId`, `roundId`, `gameId`, `kind`, `money {amount, currency}` e `referenceExternalTransactionId` (omitido quando não existe). O próprio header, `messageId`, `occurredAt`, `type` e os ids de correlação ficam de fora, e é por isso que a mesma operação enviada por HTTP e pela fila gera o mesmo hash.

A canonicalização segue a ideia da RFC 8785: chaves em ordem (por unidade UTF-16), sem espaços, membros `undefined` omitidos e `null` mantido. O valor entra como a string de duas casas. Com o payload de exemplo do enunciado:

```
{"externalTransactionId":"transaction-123","gameId":"fortune-chimp","kind":"BET","money":{"amount":"25.00","currency":"BRL"},"playerId":"0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1","providerId":"provider-a","roundId":"round-987","walletId":"0192f291-27dd-7d3f-8071-5f8685deef37"}
sha256: 629836932b79106b99523d06a1e7fa80689b0ea1e1c47aa3f0a5a2c87d0c4344
```

O fluxo do `SubmitWagerTransactionUseCase` é este:

1. As regras de domínio do pedido são validadas antes de qualquer acesso ao banco.
2. Se a chave já existe, o hash é comparado na hora, em qualquer estado. O `payload_hash` nunca muda, então não precisa de lock. Hash diferente é conflito (409 `IDEMPOTENCY_KEY_CONFLICT`), mesmo que o payload novo aponte para uma wallet que não existe. Se a original já está num estado final, a resposta é o replay, também sem lock.
3. Caso contrário, dentro de uma transação, ele registra a inbox (quando vem da fila), trava a wallet, relê a chave, confere o id externo, cria a transação e processa.
4. Se duas instâncias gravarem a mesma chave ao mesmo tempo (o que só acontece se o payload apontar para wallets diferentes), a unique constraint dispara, e o caso de uso relê e responde com replay ou conflito, em até 3 tentativas.

O replay devolve o resultado original (status, `failureCode` e o saldo daquele momento) com `idempotentReplay: true` e o mesmo status HTTP.

Para mensagens da fila, a inbox é uma linha `(consumer_name, message_id)` inserida com `ON CONFLICT DO NOTHING` na mesma transação dos efeitos. Se a mesma mensagem for entregue duas vezes ao mesmo tempo, a segunda espera o commit da primeira e então é reconhecida como duplicada. O mesmo `messageId` com outro corpo é conflito e vai para a DLQ.

## 8. Referências fora de ordem

Quando a transação chega antes da referência, ela é gravada como `PENDING_REFERENCE`, com um horário para a próxima tentativa, e emite `WagerTransactionPendingReference`. Pela API a resposta é 202.

Um worker, que roda em todas as instâncias, pega as vencidas com uma única instrução `UPDATE ... WHERE id IN (SELECT ... FOR UPDATE SKIP LOCKED) RETURNING`, que já adia o próximo horário. Com isso duas instâncias não ficam com a mesma transação. Cada uma é processada com o lock da wallet, e o estado é conferido de novo antes de agir.

O backoff é `min(1 s × 2^n, 60 s)` com 10 tentativas, o que dá 303 s (uns 5 minutos) até a rejeição. Escolhi essa janela porque a referência é da mesma rodada e normalmente chega em segundos. Cabem aí alguns redeliveries do SQS (visibilidade de 30 s) e os retries do provedor, e a espera continua curta o bastante para o provedor ter uma resposta definitiva e para a fila de pendentes não crescer sem limite. Dá para mudar os valores pelas variáveis `PENDING_REFERENCE_*`.

Para não depender só do backoff, quando uma BET, WIN ou REFUND chega a um estado final, as transações que estavam esperando por ela têm a próxima tentativa antecipada para agora, na mesma transação. Na prática a dependente é resolvida na passada seguinte do worker, que por padrão roda a cada 500 ms.

Se as tentativas acabarem, a transação é rejeitada com `REFERENCE_NOT_FOUND` (ou `REFERENCE_NOT_PROCESSED`, se a referência existe mas nunca foi liquidada) e o `WagerTransactionRejected` é publicado. Se uma tentativa falhar por erro permanente, a transação vai para `FAILED` (`PROCESSING_FAILED`) e emite `WagerTransactionFailed`, em vez de ficar sendo tentada para sempre.

## 9. Consumidor SQS

As filas são criadas por `infra/ministack/ready.d/01-create-queues.sh`. A `wager-transactions.fifo` tem RedrivePolicy para a `wager-transactions-dlq.fifo`, com `maxReceiveCount = 5`, e a `wallet-events.fifo` recebe os eventos de integração.

O consumidor faz long polling (cancelável no desligamento) e recebe lotes de até 10 mensagens. Mensagens do mesmo `MessageGroupId` são processadas em sequência, e grupos diferentes em paralelo (`SQS_CONSUMER_CONCURRENCY`). Se uma mensagem do grupo falha, as seguintes do mesmo lote têm a visibilidade devolvida, para não furar a ordem da FIFO. Cada mensagem chama o mesmo caso de uso da API, com o contexto da inbox, e o `DeleteMessage` só acontece depois do commit.

O que acontece com cada mensagem depende do resultado (`src/interfaces/messaging/consumer-failure.ts`):

| Resultado | O que o consumidor faz |
|---|---|
| processada, rejeitada por regra de negócio, pendente de referência ou duplicada | ack |
| erro transitório: lock timeout, deadlock, banco ou SQS fora, erro inesperado | sem ack; devolve a visibilidade com backoff `min(2 s × 2^(n-1), 300 s)` |
| erro permanente: JSON ou contrato inválido, regra de domínio violada, conflito de idempotência, de id externo ou de inbox, wallet inexistente, falha permanente de infraestrutura | copia para a DLQ com os motivos em atributos (`failureReason`, `failureCode`, `originalMessageId`, `receiveCount`, `failedAt`) e apaga da fila |
| erro transitório na última tentativa (`SQS_MAX_RECEIVE_COUNT`) | DLQ com `failureReason = RETRIES_EXHAUSTED` |

O limite de tentativas da aplicação é igual ao `maxReceiveCount` da fila. A RedrivePolicy continua lá para o caso de uma mensagem derrubar o processo antes de qualquer tratamento.

Se o processo morrer depois do commit e antes do ack, a mensagem volta depois do visibility timeout e é reconhecida pela inbox (e pela chave de idempotência). O `DeleteMessage` com recibo vencido é ignorado. No SIGTERM vale o que está na seção 2, com até `SHUTDOWN_GRACE_MS` para terminar o que já começou.

A fila é tratada como canal interno confiável, mas a identidade do provedor que vem na mensagem passa pelas mesmas validações da API, porque o contrato e o caso de uso são os mesmos.

## 10. Outbox e eventos

A transação, o saldo, o ledger, a inbox e os eventos são gravados na mesma transação SQL, então ou tudo é confirmado ou nada é.

O relay roda em todas as instâncias e funciona assim, dentro de uma transação:

1. Pega um lote de eventos vencidos que ainda não foram publicados. Cada relay só pega eventos das wallets em que conseguiu o advisory lock transacional (`pg_try_advisory_xact_lock`, que não espera) e trava as linhas com `FOR UPDATE SKIP LOCKED`.
2. Publica com `SendMessageBatch` (`MessageGroupId` = wallet, `MessageDeduplicationId` = `eventId`), um lote depois do outro, parando na primeira falha de requisição.
3. Marca os eventos como publicados ou agenda uma nova tentativa, com backoff de 0,5 s até 60 s. Nada é marcado como publicado antes de o SQS aceitar.

Os eventos de uma wallet saem na ordem em que foram gravados, mesmo com vários relays rodando. Dois relays nunca publicam a mesma wallet ao mesmo tempo, e cada um segue a coluna `seq`, uma identity que o Postgres preenche no INSERT. Como todo evento de uma wallet é inserido com o lock da wallet, `seq` segue a ordem dos commits daquela wallet e não depende do relógio de nenhuma instância. Outros detalhes do claim:

- ele só lê uma faixa limitada do índice `(next_attempt_at, seq)`, então continua barato mesmo com muita coisa pendente;
- o relay tenta completar o lote com o menor número de wallets possível, deixando as outras para os demais relays;
- a condição "não publicado e vencido" é repetida na linha travada, para descartar uma linha que outro relay tenha publicado depois do snapshot da consulta.

Os testes e2e conferem a ordem de chegada com três relays simultâneos. A ordem só não vale para um evento cuja publicação falhou e foi reagendado: os mais novos da mesma wallet não esperam por ele. Fiz assim de propósito, para que um evento problemático nunca trave a wallet inteira, e quem consome pode reordenar os `WalletBalanceChanged` pelo `walletVersion`.

No cenário de crash do enunciado, o Postgres confirma e o processo morre antes de publicar, ou depois de publicar e antes de marcar. As linhas continuam como não publicadas, o lock some junto com a conexão e outra instância publica. Se isso gerar publicação duplicada, ela sai com o mesmo `eventId`. A deduplicação de 5 minutos da FIFO absorve a maior parte das duplicatas, mas o consumidor ainda deve deduplicar pelo `eventId` (com uma inbox, por exemplo).

O relay segura a transação enquanto chama o SQS, o que costuma levar milissegundos e é limitado pelos timeouts do cliente SQS e pelo `idle_in_transaction_session_timeout`. A alternativa seria um lease com coluna de dono, que não segura a transação mas depende do relógio das instâncias. Preferi a versão mais simples.

O envelope publicado é `{eventId, eventType, aggregateId, correlationId, causationId?, occurredAt, version, data}`. O SQS recusa caracteres fora do XML 1.0, então os atributos são limpos e o corpo é escapado de um jeito que mantém o JSON idêntico ao que foi gravado. Sem isso, um `correlationId` estranho travaria aquele evento na outbox para sempre.

## 11. Banco de dados

São seis tabelas (`wallets`, `wager_transactions`, `wallet_ledger_entries`, `inbox_messages`, `outbox_messages`, `wallet_reconciliations`) e seis migrations, todas reversíveis:

| Migration | O que faz |
|---|---|
| `0100_core_schema` | tabelas financeiras, checks, unicidades, FKs compostas e índices |
| `0200_integrity_triggers` | imutabilidade, guarda da máquina de estados, consistência entre saldo e ledger |
| `0300_messaging` | inbox e outbox |
| `0400_reconciliation` | relatórios de reconciliação (só inserção) |
| `0500_ledger_direction` | direção do lançamento coerente com o tipo da transação |
| `0600_outbox_sequence` | coluna `seq` e índice `(next_attempt_at, seq)` usados pelo relay |

As constraints principais:

- Só pode existir uma wallet por `(player_id, currency)`, uma transação por `(provider_id, external_transaction_id)` e por `(provider_id, idempotency_key)`, um lançamento por transação, uma versão por wallet no ledger, uma OPENING por wallet, uma reversão processada por referência e uma linha de inbox por `(consumer_name, message_id)`.
- Os checks de valor impedem saldo negativo e exigem que o lançamento tenha valor maior que zero e respeite `balance_after = balance_before ± amount`. O valor da transação tem que ser maior ou igual a zero em LOSS e maior que zero nos outros tipos.
- As FKs compostas prendem o lançamento à wallet e à transação: `(wallet_id, currency)` aponta para a wallet, o que obriga o lançamento a ter a moeda dela, e `(transaction_id, wallet_id, amount, currency)` aponta para a transação, então o lançamento sempre bate com ela em wallet, valor e moeda.
- Os checks de estado só deixam `failure_code` existir em REJECTED ou FAILED, `processed_at` em PROCESSED e o horário da próxima tentativa em PENDING_REFERENCE. Uma reversão processada sempre tem a referência resolvida.

E os triggers, que levantam erros com SQLSTATE e nome de constraint explícitos para a aplicação conseguir traduzi-los. Na tabela vai o nome que aparece no erro, que nem sempre é o nome do trigger no catálogo (o `ledger_chain_integrity`, por exemplo, é levantado pelo `trg_ledger_entry_integrity`):

| Trigger | O que impede | Quando roda |
|---|---|---|
| `ledger_append_only` | UPDATE, DELETE ou TRUNCATE no ledger | na hora |
| `wager_tx_state_guard` | mudar transação em estado final ou alterar colunas de negócio; voltar para PENDING; apagar | na hora |
| `wallets_identity_guard`, `wallets_no_delete` | trocar dono ou moeda da wallet, diminuir a versão, apagar | na hora |
| `outbox_immutable` | alterar o evento ou desfazer a publicação | na hora |
| `ledger_chain_integrity` | lançamento de transação não processada, ou que não continua o saldo da versão anterior ou não bate com a wallet | no commit |
| `wallet_ledger_consistency` | mudança de saldo ou versão da wallet sem o lançamento correspondente | no commit |
| `ledger_direction_integrity` | BET creditando, WIN/REFUND/OPENING debitando, ROLLBACK na mesma direção do original, LOSS com lançamento | no commit |

Os três últimos são `CONSTRAINT TRIGGER ... DEFERRABLE INITIALLY DEFERRED`. Por isso a ordem das escritas dentro da transação não importa para eles; se saldo e ledger não baterem, o COMMIT falha.

Em produção eu separaria o usuário das migrations do usuário da aplicação, e o da aplicação não teria permissão de UPDATE nem de DELETE no ledger. No compose local usei um usuário só, para simplificar.

## 12. API e códigos de status

| Método | Rota | O que faz |
|---|---|---|
| POST | `/wallets` | cria a wallet (201 com `Location`); duplicada dá 409 |
| GET | `/wallets/:walletId` | wallet e saldo |
| GET | `/wallets/:walletId/ledger?cursor&limit` | extrato do mais recente para o mais antigo, com cursor opaco |
| POST | `/wallets/:walletId/reconciliation` | compara o saldo com o ledger |
| POST | `/wagering/transactions` | envia uma transação (`Idempotency-Key` obrigatório) |
| GET | `/wagering/transactions/:transactionId` | consulta pelo id interno |
| GET | `/providers/:providerId/wagering/transactions/:externalTransactionId` | consulta pelo id do provedor |
| GET | `/health/live`, `/health/ready` | liveness e readiness, sem autenticação |
| GET | `/metrics` | métricas Prometheus, sem autenticação |

O mapeamento de status é o mesmo em todos os endpoints. O enunciado pede que o provedor consiga decidir se reenvia sem ler a mensagem de erro, então cada situação tem o seu código, e o campo `retryable` diz se dá para repetir aquela mesma requisição.

| Situação | Status | Corpo |
|---|---|---|
| transação aplicada (nova ou replay) | 200 | resultado com `status: PROCESSED` |
| aceita, esperando a referência | 202 | resultado com `status: PENDING_REFERENCE` |
| rejeitada por regra de negócio | 422 | resultado com `status: REJECTED` e `failureCode` |
| falha permanente registrada | 500 | resultado com `status: FAILED` e `failureCode` |
| payload, header ou cursor inválido | 400 | `VALIDATION_ERROR`, `IDEMPOTENCY_KEY_REQUIRED`, `INVALID_CURSOR`, `MALFORMED_JSON`, ou uma regra de domínio do pedido (`REFERENCE_REQUIRED`, `REFERENCE_NOT_ALLOWED`, `SELF_REFERENCE`, `INVALID_AMOUNT`) |
| corpo com `Content-Type` que não é JSON, ou maior que 16 KiB | 415 / 413 | `UNSUPPORTED_MEDIA_TYPE`, `PAYLOAD_TOO_LARGE` |
| recurso inexistente | 404 | `WALLET_NOT_FOUND`, `TRANSACTION_NOT_FOUND`, `ROUTE_NOT_FOUND` |
| conflito de idempotência ou de identidade | 409 | `IDEMPOTENCY_KEY_CONFLICT`, `EXTERNAL_TRANSACTION_CONFLICT`, `WALLET_ALREADY_EXISTS` |
| autenticação, quando ligada | 401 / 403 | `UNAUTHENTICATED`, `PROVIDER_MISMATCH` |
| falha temporária de infraestrutura | 503 com `Retry-After` | `SERVICE_UNAVAILABLE`, `LOCK_TIMEOUT` (`retryable: true`) |
| erro inesperado | 500 | `INTERNAL_ERROR`, sem detalhes internos |

O resultado de uma transação tem o formato `{transactionId, status, balance: {amount, currency}, idempotentReplay, failureCode?}`, e em FAILED vem também `retryable: false`. Os erros seguem a RFC 9457 (`application/problem+json`): `{type, title, status, code, detail, retryable, correlationId, errors?}`. Toda resposta traz `X-Correlation-Id` (o que veio na requisição, ou um gerado) e `X-Instance-Id`.

O cursor do extrato é a versão do último lançamento devolvido, codificada em base64url. Como as versões de uma wallet não mudam e não têm buracos, a paginação continua estável mesmo com lançamentos novos chegando.

A reconciliação lê a wallet e as somas do ledger no mesmo snapshot (REPEATABLE READ, somente leitura), para que movimentos concorrentes não gerem falso alarme. Ela confere a diferença de saldo, quebras na sequência, versões faltando e a versão e o saldo do último lançamento. Depois grava um relatório, sem corrigir nada. Uma divergência vai para o log como erro, incrementa `wallet_reconciliation_mismatches_total` e aparece na resposta (`consistent: false` e a lista de `issues`).

## 13. Códigos de falha

Os códigos ficam em `src/domain/wagering/failure-code.ts`. Todos são finais para a chave usada, e cada um tem no catálogo uma indicação do que o provedor deve fazer (a resposta da API traz só o `failureCode`): `ABANDON` (não reenviar), `FIX_AND_RESUBMIT` (corrigir e mandar como uma transação nova, com outro id externo e outra chave) ou `MANUAL_REVIEW` (precisa de alguém olhando).

| Código | Estado | Ação | Quando acontece |
|---|---|---|---|
| `INSUFFICIENT_FUNDS` | REJECTED | ABANDON | o saldo é menor que a aposta |
| `REVERSAL_INSUFFICIENT_FUNDS` | REJECTED | MANUAL_REVIEW | reverter o crédito deixaria o saldo negativo (o dinheiro já foi gasto) |
| `CURRENCY_MISMATCH` | REJECTED | FIX_AND_RESUBMIT | a moeda da operação não é a da wallet |
| `PLAYER_WALLET_MISMATCH` | REJECTED | FIX_AND_RESUBMIT | a wallet não é do player informado |
| `BALANCE_LIMIT_EXCEEDED` | REJECTED | MANUAL_REVIEW | o crédito passaria do máximo suportado |
| `REFERENCE_NOT_FOUND` | REJECTED | FIX_AND_RESUBMIT | a referência não chegou dentro da janela |
| `REFERENCE_KIND_NOT_ALLOWED` | REJECTED | FIX_AND_RESUBMIT | a operação não pode referenciar esse tipo |
| `REFERENCE_NOT_PROCESSED` | REJECTED | ABANDON | a referência foi rejeitada, falhou ou nunca foi liquidada |
| `REFERENCE_WALLET_MISMATCH`, `REFERENCE_PLAYER_MISMATCH`, `REFERENCE_ROUND_MISMATCH`, `REFERENCE_CURRENCY_MISMATCH` | REJECTED | FIX_AND_RESUBMIT | a referência é de outra wallet, player, rodada ou moeda |
| `REFERENCE_AMOUNT_MISMATCH` | REJECTED | FIX_AND_RESUBMIT | a reversão tem valor diferente da referência |
| `REFERENCE_ALREADY_REVERSED` | REJECTED | ABANDON | a referência já foi revertida |
| `PROCESSING_FAILED` | FAILED | MANUAL_REVIEW | erro permanente quando o worker tenta resolver uma transação pendente |

## 14. Observabilidade

Os logs saem em JSON no stdout (pino), sempre com `service`, `instanceId`, `level` e `time`. Os campos de contexto (`correlationId`, `messageId`, `transactionId`, `walletId`, `providerId`) entram automaticamente por `AsyncLocalStorage`. Não logo corpo de requisição, corpo de mensagem nem valores, e headers sensíveis são mascarados. Cada requisição gera uma linha de access log com método, rota, status e duração (as de health e métricas saem em nível debug).

As métricas ficam em `GET /metrics`, todas com o rótulo `instance`:

| O que o enunciado pede | Métricas |
|---|---|
| transações por status | `wallet_wager_transactions_total{kind,status,channel,replay}`. As decisões tomadas pelo worker de pendentes aparecem com `channel="worker"` |
| duplicatas detectadas | `wallet_duplicates_detected_total{layer,channel}` e `wallet_idempotency_conflicts_total{type,channel}` |
| retries | `wallet_retries_total{component,reason}` |
| mensagens em DLQ | `wallet_sqs_dlq_messages{queue}` (profundidade da DLQ) e `wallet_sqs_messages_total{result}` |
| conflitos de lock | `wallet_lock_conflicts_total{reason}` (lock timeout, deadlock, serialização, versão) |
| outbox lag | `wallet_outbox_lag_seconds` (idade do evento pendente mais antigo), `wallet_outbox_pending_messages`, `wallet_outbox_published_total`, `wallet_outbox_publish_failures_total` |
| latência | `wallet_processing_duration_seconds{channel,outcome}` e `wallet_http_request_duration_seconds` |

Além dessas, há `wallet_pending_reference_transactions`, `wallet_pending_reference_resolutions_total`, `wallet_reconciliations_total`, `wallet_reconciliation_mismatches_total` e as métricas de runtime.

`/health/live` só diz que o processo está de pé. `/health/ready` confere o Postgres (`SELECT 1`) e o SQS (`GetQueueAttributes`) com timeout curto e sem retry, e responde 503 durante o desligamento.

## 15. Autenticação

O enunciado não pontua autenticação, e eu não quis tirar tempo da parte financeira para isso. Ainda assim, não queria só um guard que deixa tudo passar. Ficou assim:

- Existe uma porta `ProviderIdentityPort` e um `ProviderAuthGuard` nos controllers de wallet, wagering e provider. Health e métricas ficam de fora.
- Com `AUTH_MODE=none` (o padrão), o guard deixa passar e a aplicação avisa no log ao subir. O `providerId` do payload continua passando por todas as validações de domínio.
- Com `AUTH_MODE=oidc`, o guard valida o JWT de um Identity Provider externo. Faz a descoberta OIDC, mantém o JWKS em cache com rotação de chave, aceita RS256 e ES256 e confere `iss`, `aud` (quando `OIDC_AUDIENCE` está definido), `exp` e `nbf`. Não usei biblioteca para isso, só WebCrypto. O provedor vem da claim `OIDC_PROVIDER_CLAIM` (`provider_id` por padrão; se ela não vier, uso o `azp`). Se o `providerId` do body ou da URL não for o mesmo do token, a resposta é 403 `PROVIDER_MISMATCH`.

Para testar com um IdP de verdade, o perfil `auth` do compose sobe um Keycloak 26 com o realm `wagering`. Cada provedor é um client confidencial (client credentials), e os tokens trazem a claim `provider_id` e a audience `wagering-api`. Fixei o `KC_HOSTNAME` para que o `iss` do token seja o endereço que as instâncias enxergam dentro da rede do compose. Testei os casos principais: 401 sem token ou com token inválido, 200/201 com o token certo, 403 com o token de outro provedor, e health e métricas abertos.

Não existe tabela de usuários nem senha no serviço. Em produção os segredos dos clients ficariam num cofre, e a autenticação entre provedor e IdP poderia ser mTLS ou private key JWT; a API continuaria só validando o JWT.

## 16. Testes

| Suíte | Comando | Infraestrutura | O que cobre |
|---|---|---|---|
| unidade | `bun run test:unit` | nenhuma | `Money` (escala, arredondamento, entradas inválidas), invariantes da `Wallet`, regras de BET, WIN, LOSS, REFUND e ROLLBACK, conflito de moeda, chave com payload diferente, máquina de estados, eventos e casos de uso com fakes em memória |
| integração | `bun run test:integration` | Postgres e MiniStack reais | migrations (up e down), cada constraint e trigger testado com SQL direto, unit of work e locks, consumidor e publisher SQS, API HTTP e os testes e2e (atomicidade, inbox e redelivery, relays concorrentes, retry e DLQ, recuperação depois de reiniciar) |
| concorrência | `bun run test:concurrency` | idem, com 3 ou mais processos da aplicação | 50 apostas iguais em paralelo, duas de 80,00 com saldo de 100,00, wallets diferentes em paralelo, carga mista em 4 instâncias, worker morto entre o commit e o ack, dois publishers na mesma outbox, REFUND/ROLLBACK antes da referência, reinício com conferência final |
| caos (opcional) | `bun run test:chaos` | idem | pausa do Postgres e do SQS durante a carga |
| carga | `bun run test:load` | idem | vazão, p50/p95/p99, erros, conflitos e atraso da outbox |

Hoje são 625 testes de unidade, 343 de integração e 18 de concorrência, além dos 2 de caos. Rodei as suítes de integração e de concorrência várias vezes seguidas e não apareceu nenhum teste flaky.

Os testes de persistência, os e2e e os de concorrência usam Postgres e MiniStack de verdade, sem mock. Duas suítes de integração isolam uma camada: `test/integration/messaging` usa o MiniStack real com um stub no lugar do caso de uso, e `test/integration/http` testa a camada HTTP real com os casos de uso em stub. O caminho inteiro, de HTTP ou SQS até o Postgres, a outbox e a fila de eventos, é coberto em `test/integration/e2e` e `test/concurrency`.

Nos testes de concorrência as requisições saem ao mesmo tempo e vão para vários processos. Em vez de `sleep` fixo, os testes esperam por uma condição com prazo, e cada um usa filas e wallets novas. As falhas são injetadas só em processos filhos, pela variável `FAULT_INJECTION`, que só vale com `NODE_ENV=test`. Com ela o processo se mata com SIGKILL exatamente no ponto escolhido, por exemplo entre o commit e o ack.

### Teste de carga

O relatório completo, com ambiente e metodologia, está em [load/results/latest.md](load/results/latest.md). Rodei tudo na mesma máquina (Windows 11, i7-11800H com 16 threads), com 3 instâncias Bun, Postgres 18 e MiniStack no Docker Desktop, e o gerador de carga dividindo a CPU com eles. A mistura simula rodadas reais (BET seguida de WIN, LOSS, REFUND ou ROLLBACK), com 10% de duplicatas e 20% das operações pela fila.

| Perfil | Vazão HTTP | p50 / p95 / p99 | Erros | Conflitos de lock | Reconciliação |
|---|---:|---|---:|---:|---|
| saturação (64 workers) | 240 req/s | 269 / 428 / 551 ms | 0% | 0 | 200/200 |
| wallet quente (80% do tráfego numa wallet) | 125 req/s | 539 / 915 / 1.043 ms | 0% | 0 | 200/200 |
| ritmo fixo (120 req/s) | 100 req/s | 21 / 41 / 59 ms | 0% | 0 | 200/200 |

Nas três rodadas não houve violação de idempotência, nenhuma operação se perdeu ou duplicou, e a DLQ terminou vazia. Na saturação a outbox acumula eventos: a carga gera uns 485 por segundo e, com o emulador no limite, os relays só publicaram uns 93 por segundo (sozinho, ele faz entre 670 e 1.420 mensagens por segundo). A fila é drenada depois. Com ritmo fixo, o atraso de publicação fica em 420 ms no p99.

## 17. Limitações e o que eu faria depois

- O lock por wallet coloca em fila as operações do mesmo jogador, então a vazão de uma wallet quente fica limitada pelas idas ao banco. É o preço do lock pessimista que escolhi na seção 6. No teste com 80% do tráfego numa wallet não houve erro nem conflito, mas a latência subiu, e as requisições esperando o lock ocupam conexões do pool (10 por instância), o que deixa as outras wallets mais lentas também. Se precisasse melhorar, eu colocaria uma fila por wallet em memória antes de pegar a conexão, usaria um pool separado ou baixaria o `lock_timeout`.
- Cada instância é um event loop só e usa cerca de um núcleo de CPU. Boa parte do custo por transação vem do Nest, do MikroORM e dos logs. A saída é escalar horizontalmente; no teste, o Postgres usou pouco da máquina.
- Com carga máxima, quem limitou a publicação da outbox foi o emulador (MiniStack, um processo Python só), não o relay. Os eventos atrasam, mas no teste nenhum se perdeu nem chegou duplicado ao consumidor.
- O relay segura a transação durante o `SendMessageBatch`. É simples e não depende de relógio, mas, em escala maior, eu usaria lease por linha ou CDC com logical replication.
- Eventos são at-least-once: quem consome precisa deduplicar pelo `eventId`, e um evento reagendado pode sair depois dos mais novos da mesma wallet (seção 10).
- O ledger não usa partidas dobradas, que eram opcionais. A estrutura de lançamentos e as FKs compostas permitem adicionar a contrapartida (contas da casa) depois.
- Reversão parcial e fechamento de wallet ficaram de fora.
- Transação para wallet inexistente não é gravada no banco. Pela API ela só aparece no log (404); pela fila, no log e na DLQ.
- O MiniStack guarda tudo em memória: se o container reiniciar, as mensagens em voo se perdem, o que não acontece no SQS real. Ele também não reproduz as cotas da AWS, como o limite de throughput das filas FIFO.
- No Windows, um sinal enviado por outro processo encerra o Bun sem passar pelos handlers. Por isso os testes disparam o desligamento por IPC, e o SIGTERM real foi testado no container Linux.
- As linhas publicadas da outbox e os registros da inbox crescem sem limite. O próximo passo seria um job de limpeza, guardando o que ainda está dentro da janela de redelivery.
- As métricas são por instância, então o Prometheus precisa coletar as três. Dashboards e OpenTelemetry ficaram de fora.
