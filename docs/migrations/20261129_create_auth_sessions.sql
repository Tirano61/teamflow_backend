-- TeamFlow — Prompt 38 — Crea auth_sessions (sesiones persistidas).
--
-- NO EJECUTAR SOBRE LA BASE PRINCIPAL DE NEON: auth_sessions ya existe ahi con este mismo esquema
-- (verificado en solo lectura el 30/11/2026; segun lo informado, la creo TypeORM con
-- `synchronize: true`). Queda como referencia del DDL. Ver docs/workspace-endpoints.md,
-- "Estado del esquema en Neon (auth_sessions)".
--
-- Es el DDL exacto que genera TypeORM para src/auth/entities/auth-session.entity.ts (mismos nombres de
-- tipos, constraints e indices): despues de ejecutarlo, `synchronize: true` no genera cambios ni con la
-- rama nueva ni con main. Solo agrega objetos nuevos: no modifica tablas, columnas ni datos existentes.
--
-- Atomico: todo o nada. Falla sin cambiar nada si auth_sessions ya existe, si falta users o si falta
-- uuid_generate_v4() (extension uuid-ossp, que TypeORM ya usa en las demas tablas).
--
-- Locks: CREATE TABLE no bloquea tablas existentes. La FK toma un lock SHARE ROW EXCLUSIVE sobre users
-- hasta el COMMIT (bloquea escrituras en users durante milisegundos; las lecturas siguen). lock_timeout
-- evita quedar esperando detras de una transaccion larga: si vence, todo se revierte y se reintenta.

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $$
BEGIN
	IF to_regclass('public.auth_sessions') IS NOT NULL THEN
		RAISE EXCEPTION 'auth_sessions already exists: nothing to do';
	END IF;
	IF to_regclass('public.users') IS NULL THEN
		RAISE EXCEPTION 'table users not found';
	END IF;
	IF to_regprocedure('uuid_generate_v4()') IS NULL THEN
		RAISE EXCEPTION 'function uuid_generate_v4() not found (extension uuid-ossp)';
	END IF;
	IF to_regtype('public.auth_session_revoked_reason_enum') IS NOT NULL
		OR to_regtype('public.auth_session_platform_enum') IS NOT NULL THEN
		RAISE EXCEPTION 'auth_session_* enum types already exist';
	END IF;
END $$;

CREATE TYPE "public"."auth_session_revoked_reason_enum" AS ENUM('LOGOUT', 'LOGOUT_ALL', 'USER_REVOKED', 'PASSWORD_CHANGED');
CREATE TYPE "public"."auth_session_platform_enum" AS ENUM('ANDROID', 'IOS', 'WEB', 'UNKNOWN');

CREATE TABLE "auth_sessions" (
	"id" uuid NOT NULL DEFAULT uuid_generate_v4(),
	"user_id" uuid NOT NULL,
	"refresh_token_hash" character(64) NOT NULL,
	"previous_refresh_token_hash" character(64),
	"created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
	"last_used_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
	"expires_at" TIMESTAMP WITH TIME ZONE NOT NULL,
	"absolute_expires_at" TIMESTAMP WITH TIME ZONE NOT NULL,
	"revoked_at" TIMESTAMP WITH TIME ZONE,
	"revoked_reason" "public"."auth_session_revoked_reason_enum",
	"platform" "public"."auth_session_platform_enum" NOT NULL DEFAULT 'UNKNOWN',
	"device_label" character varying(100),
	CONSTRAINT "CHK_auth_sessions_revocation_pair" CHECK (("revoked_at" IS NULL) = ("revoked_reason" IS NULL)),
	CONSTRAINT "CHK_auth_sessions_expiration_order" CHECK ("expires_at" <= "absolute_expires_at"),
	CONSTRAINT "PK_641507381f32580e8479efc36cd" PRIMARY KEY ("id")
);

CREATE INDEX "IDX_auth_sessions_user_id" ON "auth_sessions" ("user_id");
CREATE UNIQUE INDEX "UQ_auth_sessions_refresh_token_hash" ON "auth_sessions" ("refresh_token_hash");
CREATE INDEX "IDX_auth_sessions_previous_refresh_token_hash" ON "auth_sessions" ("previous_refresh_token_hash") WHERE "previous_refresh_token_hash" IS NOT NULL;

ALTER TABLE "auth_sessions" ADD CONSTRAINT "FK_50ccaa6440288a06f0ba693ccc6" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE NO ACTION;

COMMIT;

-- Verificacion (solo lectura), despues del COMMIT:
--   SELECT count(*) FROM auth_sessions;                                  -- 0
--   SELECT indexname FROM pg_indexes WHERE tablename = 'auth_sessions';  -- PK + 3 indices
--   SELECT conname, contype FROM pg_constraint
--   WHERE conrelid = 'auth_sessions'::regclass ORDER BY conname;         -- 2 CHECK, FK, PK
--
-- Rollback (solo si todavia ningun cliente usa POST /auth/session/login; borra todas las sesiones):
--   BEGIN;
--   SET LOCAL lock_timeout = '5s';
--   DROP TABLE "auth_sessions";
--   DROP TYPE "public"."auth_session_platform_enum";
--   DROP TYPE "public"."auth_session_revoked_reason_enum";
--   COMMIT;
