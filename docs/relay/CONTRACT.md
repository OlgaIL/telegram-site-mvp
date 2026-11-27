# Приёмник → backend: контракт v1

Дата: 27.11.2026. Основа согласована Ольгой; уточнения по коду приведены в AUDIT.md.
Полный контракт для заданий 02–06; черновик v0 больше не используется для реализации.

## 1. Транспорт, идентичность, лимиты

Только HTTPS с проверкой сертификата; HTTP допускается лишь для loopback в тестах.
Пути `/telegram/ingest/*` уже проксируются на API. nginx и Word2you не меняются.
До разбора тела проверяются подпись и размер. Максимум JSON — 1 МиБ, фото — 10 МиБ (10 * 1024 * 1024 байт).
Фото принимается отдельным потоковым обработчиком, не через глобальный express.json.
2xx означает завершённую фиксацию, а не постановку в память.

На приёмнике обязательны BOT_TOKEN и EXPECTED_BOT_ID. getMe выполняется перед открытием опроса;
ошибка идентичности запрещает getUpdates. Один процесс-опросчик на один bot_id.
RELAY_DATA_DIR должен принадлежать одному bot_id, зафиксированному в SQLite meta; несовпадение — отказ старта.
При переходе с тестового на основной бот создаются новый каталог и отдельная SQLite. Старые данные не удаляются.

Backend требует RELAY_INGEST_KEYS и RELAY_ALLOWED_BOT_IDS (явный список идентификаторов разрешённых ботов).
Неизвестный bot_id не принимается. Перед переключением сначала разрешить основной bot_id, затем после
завершения теста убрать тестовый. Оставшиеся тестовые события не отправлять на production.

## 2. Подпись каждого изменяющего запроса

Заголовки: X-Relay-Key-Id, X-Relay-Bot-Id (десятичная запись положительного safe integer),
X-Relay-Timestamp (Unix секунды), X-Relay-Signature (64 lowercase hex).
Медиа дополнительно: Content-Type=image/jpeg и X-Relay-File-Ext=.jpg.
JSON: Content-Type=application/json, расширение в канонической строке пустое.
Произвольные параметры Content-Type, query string и сжатый Content-Encoding не допускаются.

Ключ: 32 случайных байта в виде 64 hex. `RELAY_INGEST_KEYS=k1:<hex>,k2:<hex>` — максимум два ключа.
Приёмник: RELAY_INGEST_KEY_ID и RELAY_INGEST_SECRET. HMAC использует **декодированные hex-байты** ключа.

Каноническая строка UTF-8 (ровно семь строк, без завершающего перевода):

```text
timestamp
METHOD
/telegram/ingest/полный-путь
bot_id
content-type
расширение-или-пустая-строка
sha256_hex(сырые байты тела)
```

Подпись: HMAC-SHA256(key_bytes, canonical), hex; сверка constant-time после проверки длины.
Окно времени ±300 секунд; новая попытка получает новую подпись и время.
JSON не пересериализуется для проверки. В теле events/heartbeat bot_id обязан совпасть с подписанным заголовком.
Ключи отсутствуют → 503. Неизвестный ключ/неверная подпись/время → 401; запрещённый bot_id → 403.
Ключи и подпись, Telegram URL с токеном и сырые тексты не попадают в логи.
Эталонный вектор хранится в `signature-vector.json`; обе стороны обязаны прогнать его.

## 3. События

POST /telegram/ingest/events, Content-Type=application/json:

```json
{
  "bot_id": 123,
  "update_id": 456,
  "received_at": "2026-11-27T12:00:00.000Z",
  "update": {"update_id":456,"channel_post":{"message_id":7,"date":1795780800,"chat":{"id":-100123,"type":"channel","title":"Test"},"text":"Example"}},
  "media": []
}
```

Проверить соответствие внешнего update_id внутреннему, безопасные целые числа и тип channel.
Обрабатываются channel_post, edited_channel_post; my_chat_member записывается как служебное событие,
не создаёт публичный пост. Остальные корректные события — ignored, ошибочная структура — 422.
media содержит выбранное самое большое фото: file_unique_id, state=pending|ready|failed;
ready дополнительно sha256, size, ext=.jpg. Источник file_unique_id сверяется с исходным update.
Без фото — пустой массив. Текст передаётся сразу с pending; скачивание его не блокирует.

Один выделенный pg client: BEGIN → INSERT telegram_events ON CONFLICT DO NOTHING → канал → пост →
UPDATE статуса события → COMMIT. При дубле — duplicate без применения; при ошибке ROLLBACK и 500.
Прямой webhook использует тот же механизм с bot_id из конфигурации, не из недоверенного тела;
его секрет обязателен, пустой → 503, неверный → 401. Неинициализированный bot_id → 503.
Backend не обращается к Telegram за файлами или определением bot_id.

Пост определяется существующим `(channel_id, telegram_message_id)`.
version_ts = edit_date для правки и date для публикации. Не выдумывать дату текущим временем при отсутствии даты.
Более старый timestamp → stale; более новый → применить. При равном timestamp:
- тот же source_bot_id: больший source_update_id побеждает;
- другой бот: идентичное содержимое — no-op stale; различающееся — 409 и ручной разбор, без перезаписи.
Так update_id двух независимых ботов не сравниваются как общая шкала версий.
edited_at не обнуляется поздним channel_post. Служебные данные канала также не регрессируют от stale-события.

Статусы 200: applied, duplicate, stale, ignored. Только эти статусы означают принятие события.
Неизвестный ответ 2xx/HTML/редирект — доставка не подтверждена, тревога.

## 4. Фото

PUT /telegram/ingest/media/<file_unique_id>, Content-Type=image/jpeg, X-Relay-File-Ext=.jpg.
Идентификатор только `[A-Za-z0-9_-]{1,256}`. SHA-256 считается по полному телу,
подпись проверяется перед окончательной фиксацией. Недоверенные байты остаются во временном файле
с лимитом и удаляются при отказе. Проверяется JPEG magic; расширения/имена из Telegram URL не используются.

Атомарная запись и fsync файла, rename в `telegram_<file_unique_id>.jpg`, fsync каталога на Linux.
После этого обновить записи media и связанные посты в SQL-транзакции. HTTP 200 — только после успеха обоих этапов.
Сбой БД после rename: повторная загрузка завершает привязку, а не просто возвращает exists.
Хэш уже существующего файла должен совпасть; несоответствие → 409, не перезаписывать.
Ответ 200: stored или exists. Проверка диска выполняется также при событии, пришедшем после файла.

Неизменный file_unique_id сохраняет уже готовое фото при правке подписи.
Замена фото сохраняет старый media_url до загрузки нового, но telegram_file_unique_id указывает на новое;
поздняя доставка старого файла не прикрепляется заново. Явное удаление фото в новой версии очищает поля.
Статусы БД: none, pending, downloaded, error. Отдельная очередь медиа не тормозит события других постов.
getFile и загрузка имеют таймауты; временные ошибки повторяются до 24 часов, после — failed и тревога,
оператор может перезапустить скачивание. Успешно отправленные фото на приёмнике хранятся 7 дней.

## 5. Повторы и восстановление

События отправляются в порядке **локального seq приёма**, не глобальной сортировкой update_id:
Telegram после долгой тишины может выбрать новый случайный update_id. Опрос всё равно использует
offset последней принятой пачки, записанный вместе с пачкой одной транзакцией SQLite.
Следующий getUpdates отправляется только после COMMIT. Polling, события, фото и heartbeat независимы.

- сеть, 429, 5xx: бесконечные повторы, backoff 1 с → 300 с + jitter, уважать Retry-After;
- 401/403: остановить отправку, повтор раз в 5 минут и немедленная тревога;
- 400/404/405/413/415/422: после 5 попыток dead-letter и тревога, остальные события идут дальше;
- 409 ingest: конфликт версии/файла, изолировать в dead-letter и тревога без перезаписи;
- 409 Telegram getUpdates: конфликт опросчиков/webhook, тревога, пауза 30 с; не снимать webhook автоматически.

relay replay --bot-id … --from … --to … повторяет обычную доставку и не обходит duplicate.
Backend reprocess требует bot_id и явный --apply; без него dry-run. Оно читает сохранённые payload локально,
обходит лишь ветку duplicate в отдельной транзакции с аудитом операции, оставляет версионную защиту.
Публичный ingest не позволяет принудительную переобработку. Повтор не возвращает старый текст поверх нового.
Очистка: принятые события backend 90 дней, доставленные на приёмнике 30 дней; pending/dead не удаляются.

## 6. Схема данных (миграция 010, только добавление)

posts: telegram_file_unique_id text, version_ts timestamptz, source_update_id bigint, source_bot_id bigint.
Старым постам version_ts=coalesce(edited_at,published_at,created_at); source_* NULL.
Первая версия сравнивается с этим timestamp, не обходит его из-за NULL.

telegram_events: bot_id bigint, update_id bigint, received_at/applied_at timestamptz,
status text, payload jsonb, PRIMARY KEY(bot_id,update_id).
relay_media: bot_id bigint, file_unique_id text, sha256 text, size bigint, media_url text,
stored_at timestamptz, PRIMARY KEY(bot_id,file_unique_id).
relay_heartbeats: bot_id bigint PRIMARY KEY, received_at timestamptz (время backend), payload jsonb.
Проверки типов/статусов, индексы и заполнение существующих строк — в миграции. Миграция повторяема.

SQLite: updates(seq INTEGER PRIMARY KEY AUTOINCREMENT, bot_id, update_id, raw_json, received_at,
state, attempts, next_attempt_at, delivered_at, last_error, UNIQUE(bot_id,update_id));
media(bot_id,file_unique_id,file_id,local_path,sha256,size,state,attempts,next_attempt_at,last_error,uploaded_at,
PRIMARY KEY(bot_id,file_unique_id)); meta(key PRIMARY KEY,value): bot_id,poll_offset.
journal_mode=WAL, synchronous=FULL. Один writer. Ошибка записи/полный диск — не двигать offset.
Резервная копия SQLite штатным backup API (не копированием одного .sqlite при живом WAL) на независимый носитель;
на основном боте обязательны ежедневная копия, контроль её свежести и доказанный restore. RPO до 24 ч.

## 7. Наблюдаемость

POST /telegram/ingest/heartbeat раз в 60 с: bot_id, sent_at, queue_depth, oldest_undelivered_age_sec,
last_poll_ok_at, last_update_at, media_pending, oldest_media_age_sec, dead_letters, last_backup_ok_at, relay_version.
Числа неотрицательные, даты валидные, будущее за пределами 60 с отвергается. Отправляется независимо от очереди.
GET /telegram/ingest/health публично возвращает только `{status:"ok"}` (200) или `{status:"degraded"}` (503).
Для всех RELAY_ALLOWED_BOT_IDS нужны heartbeat моложе 180 с, успешный poll моложе 180 с,
старейшее событие моложе 600 с, нет dead-letter, ожидающее фото моложе 600 с,
последняя успешная копия моложе 26 ч. На стенде тоже создаётся пробная копия; отдельного
публичного параметра отключения этой проверки нет.
Пустая очередь и отсутствие новых постов сами по себе не являются ошибкой.
Независимый healthchecks ping отправляется только при свежем успешном poll; иначе молчание/сигнал fail.
Мониторинг проверяется остановкой стенда, никогда production API. Почтовые тревоги обязательны до переключения.

## 8. Обязательные тесты перед релизом

Отключение БД, kill между COMMIT и ack, потеря ответа после COMMIT, параллельные дубли,
старые версии, две правки в одну секунду, новый бот с меньшим update_id, другой bot_id в старом каталоге,
сбой фото и замена фото, неверные подписи/размеры/пути, восстановление копии с WAL,
живой heartbeat при мёртвом poll. Все разрушающие проверки — на изолированном стенде.
