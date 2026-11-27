# Аудит исходников — 27.11.2026

База: `32f72a7`, документы Клода `2a383f7`. `git diff 32f72a7 -- server scripts deploy/nginx`
пуст: продуктовый код в скачанной ветке совпадает с изученным. Production не читался и не изменялся.
Рабочая копия изолирована от `C:/Users/olgak/PROJECTS/telegram-site-mvp` и её трёх незакоммиченных документов.

## Десять находок

Все выводы ниже получены чтением исходников и поиском; реальные SQL/Telegram запросы не выполнялись.

| № | Вердикт | Доказательство |
|---|---|---|
| 1 | Подтверждено | server/routes/telegram.routes.js:23–25: catch отвечает 200/ok:true |
| 2 | Подтверждено | тот же файл:10: проверка только при непустом env.telegramWebhookSecret |
| 3 | Подтверждено | server/services/media.service.js:46–54: catch возвращает error/null; поиск media_status не находит retry worker |
| 4 | Подтверждено с уточнением | server/telegram/telegram-file.service.js:25,44: fetch без заданного приложением timeout/signal; это не означает отсутствие внутренних сетевых таймаутов Node |
| 5 | Подтверждено | server/repositories/posts.repository.js:34–45: DO UPDATE без предиката версии, edited_at=excluded.edited_at |
| 6 | Подтверждено | server/services/post.service.js:25–26, media.service.js:46–54: фото при правке скачивается, preserveExistingMedia=false при наличии photo; ошибка заменяет URL на NULL |
| 7 | Подтверждено | update_id только в логе telegram.routes.js:19; в миграциях/репозитории идентификатор события отсутствует |
| 8 | Подтверждено | server/config/env.js:32 объявляет proxy; createBot только в server/telegram/bot.js:4,12, вызовов/использования proxy нет |
| 9 | Подтверждено для базы | scripts/*.test.js проверяют иные функции, тестов Telegram ingress до этой работы нет |
| 10 | Подтверждено | server/routes/health.routes.js:5–7 всегда status:ok, без обращения к БД и проверок poll |

## Идемпотентность текущего кода

- Повтор: UNIQUE(channel_id,telegram_message_id) из 002_create_posts.sql предотвращает вторую строку поста,
  но повторно запускает скачивание и UPDATE; идемпотентность события не обеспечена.
- Два одинаковых запроса одновременно: конфликт SQL не создаст второй пост, но скачивание пишет в один
  targetPath через writeFile без временного файла, порядок завершения не контролируется.
- Старый channel_post после правки: SQL без условия версии заменит text/caption и edited_at.

Это выводы из SQL/потока управления, не результаты прогона PostgreSQL. DB интеграционные проверки остаются
за заданием 03 на отдельной пустой локальной базе; чужая рабочая .env не читалась.

## Закрытые вопросы черновика

1. Типы подтверждены миграциями: posts.id/channel_id/message_id bigint, даты timestamptz, media_status text.
   Уточнены source_bot_id и отдельная relay_media для доставки файла раньше события.
2. nginx client_max_body_size 10m достаточно для сырого файла 10 МиБ; express.json 2mb не должен получать фото.
   Нужны отдельные обработчики raw JSON и потока медиа до глобального JSON parser.
3. Heartbeat — отдельная таблица relay_heartbeats; внешний путь под /telegram/, а не /health/telegram:
   deploy/nginx/tg4you.ru.conf:7 проксирует только точный /health; остальное без префикса уходит на 3101.
4. my_chat_member включается в основной приёмник как служебное событие (публичный пост не создаёт).
5. Старые посты используют coalesce(edited_at,published_at,created_at); NULL source_update_id не обходит timestamp.
6. Полный протокол подписи и эталонный вектор вынесены в CONTRACT.md и signature-vector.json.

Дополнительно: полная транзакция требует передавать один pg client в операции канала/поста,
нынешние repository.query используют pool.query и не разделяют транзакцию с вызывающим кодом.
Свежий heartbeat при мёртвом poll не должен давать зелёный статус. Токены двух ботов нельзя смешивать
в одном poll_offset; числовую сортировку update_id заменяем локальным seq после записи.

## Карта заданий

- 02: relay/**, кроме тестов/модулей медиа задания 04; собственные package.json/lock, без правок backend.
- 03: server/** по списку промпта + server/repositories/channels.repository.js и server/db/index.js для
  передачи транзакционного клиента; scripts/telegram-*.js, scripts/fixtures/telegram/**, .env.example,
  package.json scripts, docs/api.md. Создаёт таблицу relay_media, приём байтов оставляет заданию 04.
- 04: после 02/03, обе стороны по списку промпта; контракт/миграцию не меняет.
- 05: изолированный стенд tests/relay-e2e/** + отчёт, не продуктовый код.
- 06: docs/relay/{RELEASE,RUNBOOK}.md, relay/deploy/**, дополнение docs/deploy.md.

Общая рабочая копия не используется двумя агентами одновременно: отдельные ветки/копии,
слияние координатором после проверки. Текущий этап выполняет один агент.

## Что пока не доказано

Фактический коммит production, свежая сеть Telegram↔приёмник↔РФ, реальные фото,
идемпотентность/rollback на PostgreSQL, восстановление резервной копии, доставка почтовой тревоги.
Пробник проверяется локально поддельным API; это не заменяет перечисленные проверки.
