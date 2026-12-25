-- TeamFlow - Prompt 60 - Crea discussion_message_idempotency_keys (idempotencia del envio de mensajes).
--
-- APLICADO EN NEON (branch production) el 2026-12-25 22:15 UTC, Prompt 60A. No volver a ejecutarlo ahi:
-- fallaria, sin cambiar nada, porque la tabla ya existe. Ver "Esquema" en docs/workspace-endpoints.md.
--
-- Es el DDL exacto que genera TypeORM para
-- src/workspace/entities/discussion-message-idempotency-key.entity.ts (mismos nombres de constraints e
-- indices): despues de ejecutarlo, `synchronize: true` no genera cambios, ni con esta version ni con la
-- anterior. Solo agrega una tabla: no modifica tablas, columnas ni datos existentes y no hay backfill.
--
-- ATENCION: con `synchronize: true`, arrancar el backend con esta version contra una base que no tenga la
-- tabla la crea sola.
--
-- Atomico: todo o nada. Falla sin cambiar nada si la tabla ya existe.
--
-- Locks: las FKs toman SHARE ROW EXCLUSIVE sobre users y discussions hasta el COMMIT (bloquea sus
-- escrituras durante milisegundos; las lecturas siguen). Si lock_timeout vence, todo se revierte.

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE TABLE "discussion_message_idempotency_keys" (
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"idempotency_key" uuid NOT NULL,
	"discussion_id" uuid NOT NULL,
	"message_id" uuid NOT NULL,
	"request_fingerprint" character(64) NOT NULL,
	"created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
	CONSTRAINT "PK_b4e8f97a3563d47fdc042166125" PRIMARY KEY ("organization_id", "user_id", "idempotency_key")
);

CREATE INDEX "IDX_discussion_message_idempotency_keys_discussion_id" ON "discussion_message_idempotency_keys" ("discussion_id");

ALTER TABLE "discussion_message_idempotency_keys" ADD CONSTRAINT "FK_d4d0edebbf823f4ea24f45b6045" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE NO ACTION;
ALTER TABLE "discussion_message_idempotency_keys" ADD CONSTRAINT "FK_928da08cba55b57b67cfb5543eb" FOREIGN KEY ("discussion_id") REFERENCES "discussions"("id") ON DELETE CASCADE ON UPDATE NO ACTION;

COMMIT;

-- Rollback: primero desplegar la version anterior del backend (ignora la tabla) y despues, si se quiere:
--   DROP TABLE "discussion_message_idempotency_keys";
-- No afecta a los mensajes. Se pierde la proteccion de las claves ya usadas: un reintento posterior de un
-- envio anterior crearia un duplicado.
