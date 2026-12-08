# Поток решения

1. При `team_tasks_add` Lead получает начальную оценку первых `maxAgents` задач. Остальные оцениваются по запросу или при spawn. Lead получает инструкции через `session.hook("context")`. Изменения требований сообщаются вызовом `jev_route_task` с `trigger:"phase"`.
2. Обёртка executor `team_spawn` через `tool.transform` проверяет допуск до обращения к Jev, в том числе в Code Mode. Локальная классификация строит компактный `state`. Jev оценивает tier, сложность, планирование, изоляцию, параллелизм и review одной пачкой независимых вопросов. ID моделей не являются вариантами Jev.
3. Строгий парсер проверяет тип каждого запрошенного ответа, известность выбранной категории, диапазоны score и вероятностей. Используется provider confidence, а не придуманное объяснение. Повтор допустим только для transport/429/5xx в пределах общего дедлайна. Одинаковые наборы признаков и стадия в одной сессии разделяют promise с TTL 60 секунд; это относится и к сбоям.
4. Список кандидатов — пересечение пользовательского списка и `ctx.model.list().data`. Поиск идёт по порядку внутри tier, затем к менее мощным доступным tier, затем к более мощным до потолка бюджета. При `modelRotation:"round-robin"` курсор выбора хранится отдельно для сессии и tier; preflight курсор не двигает. Модель пользователя проходит те же ограничения, но не ротируется. Для критичных изменений локальный минимум review — deep, если дополнительная проверка включена.
5. Обёртка публичного executor повторно проверяет модель, запрашивает `EnsembleRpc.teamContext`, проверяет лимит и передаёт исходному executor `model`, `worktree`, `plan_approval`. Если каталог изменился после решения, модель роутера перевыбирается; явный пользовательский ref по-прежнему строгий. Слот защищён от одновременных вызовов одного Lead. `parallel` — рекомендация о декомпозиции; `maxAgents` — ограничение запуска. Никакого доступа к хранилищу Ensemble.
6. При переходе в дочерний checkout в metadata сессии сохраняются только производные признаки задачи. Компактное runtime-состояние модели хранится отдельно в OpenCode plugin storage: это единый канал между экземплярами плагина в worktree, который не создаёт гонок с параллельной записью lifecycle metadata. HTTP `404/408/410/429/5xx` переключают router-selected сессию на ещё не испробованную модель того же tier через retry-hook; transport/timeout допускается только до первого HTTP-ответа. Повторный `team_spawn` не выполняется. Последующий prompt восстанавливает фактическую модель после reassert старого member model в Ensemble, а обёртка `team_message.model` отдельно выполняет model-only обновление Ensemble, очищает member/state records и лишь затем доставляет сообщение: поздняя ошибка `approve` или доставки не восстанавливает управление. Change-markers имеют владельца и срок действия. Pending, state и release связаны generation ID, поэтому отложенный retry или `persist` не может пережить explicit release независимо от времени завершения операций; новый spawn с тем же именем получает новый generation. Ошибки сравниваются по локальному хешу инструмента и аргументов, без передачи аргументов. Тактическая рекомендация действует на следующем шаге; повторная сигнатура и cooldown подавляют повтор. Watchdog Ensemble сам определяет stalled; маршрутизатор распознаёт его нотификацию при prompt admission. Этот конкретный путь зависит от формата сообщения Ensemble.
7. Успешный `team_tasks_complete` или структурированный отчёт `<status>completed</status>` через `team_message` инициирует дополнительный review. Уровень записывается в контекст Lead по ключу задачи. Это событие означает отчёт исполнителя, не подтверждение тестов. `team_results`, `team_shutdown` и `team_merge` исполняются Ensemble.

## Карта репозитория

```text
src/
  index.ts                 V2 entrypoint, каталог моделей, четыре инструмента
  config.ts                схема Zod, defaults, overlay
  jev/client.ts            OpenRouter transport, схемы, deadline/retry
  routing/policy.ts        локальные признаки, вопросы, минимумы review
  routing/model.ts         разрешённые модели, приоритет и потолок
  routing/strategic.ts     бюджет, кеш, стратегическое решение
  routing/tactical.ts      lease, сигнатуры ошибок, cooldown, эскалация
  ensemble.ts              admission, аудит результата, привязка checkout
  lifecycle.ts             задачи, ошибки, границы этапов, review → Lead
  runtime.ts               catalog/runtime failover, состояние между worktree
  review-outbox.ts         очередь доставки review в OpenCode storage, повтор после перезагрузки
  telemetry.ts             JSONL, буфер и счётчики
tests/
  router.test.ts           клиент, политики, конфиг, ротация, гонки, аудит
  runtime.test.ts          failover, worktree storage, variant и retry limits
  live/run.ts              сквозной тест изолированного OpenCode CLI
  live/probe/index.ts      проверка мутации аргументов Code Mode
  live/decisions/index.ts  тестовая инъекция transport
  live/broken-worktree/    тестовая стратегия отказа
  live/openrouter.ts       ручной сетевой smoke
examples/                  opencode.json и ensemble-jev.json
docs/                      архитектура и протокол совместимости
.github/workflows/ci.yml   типы, unit, real-host и упаковка
```

`src/index.ts` экспортируется непосредственно как server part; runtime не зависит от Bun API. Тестовая подмена transport не настраивается через JSON. Политики не анализируют свободный текст ответа Jev. Все причины в журнале формируются кодом.
