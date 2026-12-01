# TeamFlow Backend

<p align="center">
  <a href="http://nestjs.com/" target="blank"><img src="https://nestjs.com/img/logo-small.svg" width="120" alt="Nest Logo" /></a>
</p>

Backend de TeamFlow, una plataforma multi-organizacion de gestion colaborativa del trabajo. NestJS 11, TypeScript, TypeORM y PostgreSQL (Neon), con Firebase Admin (push FCM), Brevo (email transaccional) y Cloudinary (adjuntos).

- Contrato de la API: [docs/workspace-endpoints.md](docs/workspace-endpoints.md).
- Coleccion Postman: [docs/workspace.postman_collection.json](docs/workspace.postman_collection.json).
- Reglas para trabajar en el repositorio: [CLAUDE.md](CLAUDE.md).

## Proyecto independiente

TeamFlow se extrajo de una aplicacion anterior (`message_backend`, una API de conversaciones y mensajeria) que sigue funcionando en su propio servidor de DigitalOcean. Esa infraestructura pertenece a la aplicacion anterior, no a TeamFlow:

- TeamFlow no se despliega en DigitalOcean ni usa el servidor, los dominios o las direcciones de la aplicacion anterior.
- El workflow heredado `.github/workflows/deploy.yaml` (SSH al servidor anterior, `git pull` y `docker compose up` en `/root/repos/message_backend`) se elimino en el Prompt 43. Estaba completamente comentado, asi que nunca desplego TeamFlow.
- El repositorio no tiene workflows de GitHub Actions, `Dockerfile` ni `docker-compose.yml`. Queda `.dockerignore` del proyecto original, que no tiene efecto sin `Dockerfile`.
- Los cambios en TeamFlow no deben tocar el servidor, los workflows ni los secrets de la aplicacion anterior.

## Desarrollo local

1. `npm install`
2. Copiar `.env.template` a `.env` y completar los valores. `.env` no se commitea; el JSON de la cuenta de servicio de Firebase va fuera de cualquier repositorio y `GOOGLE_APPLICATION_CREDENTIALS` apunta a su ruta absoluta.
3. `npm run start:dev` (modo watch). La API queda en `http://localhost:3000/api/v1` (`PORT` cambia el puerto).

Base de datos:

- Con `DATABASE_URL` el backend se conecta a esa URL con SSL (Neon). Sin `DATABASE_URL` usa `DB_HOST`, `DB_PORT` (default `5433`), `POSTGRES_DB_NAME`, `POSTGRES_USER` y `POSTGRES_PASSWORD`, sin SSL.
- Durante el desarrollo TypeORM corre con `synchronize: true`: al arrancar aplica los cambios de las entidades al esquema de la base configurada. Arrancar el backend con una rama que cambia entidades contra Neon modifica el esquema de Neon.

Clientes:

- Flutter elige el backend con `--dart-define=API_BASE_URL=<origen>/api/v1` (ver el README del frontend). Para dispositivos fisicos se usa un dev tunnel HTTPS del puerto 3000.
- CORS solo afecta a Flutter Web: los origenes permitidos estan en [src/config/cors.config.ts](src/config/cors.config.ts).

## Despliegue (Render, pendiente)

El backend se desplegara en Render. Todavia no existe el servicio ni una URL publica definitiva, y el repositorio no tiene un workflow de despliegue.

Lo que ya esta preparado en el codigo:

- `npm run build` compila a `dist/` y `npm run start:prod` ejecuta `node dist/main`.
- El puerto sale de `PORT`, que Render define automaticamente.
- El JSON de Firebase se puede cargar como Secret File de Render (`/etc/secrets/<archivo>`) y referenciar desde `GOOGLE_APPLICATION_CREDENTIALS` (ver `.env.template`).
- Detras del proxy de Render hay que definir `TRUST_PROXY` para que el rate limiting vea la IP real del cliente (ver "Auth rate limiting" en [docs/workspace-endpoints.md](docs/workspace-endpoints.md)).
- Las variables de entorno necesarias son las de `.env.template`. Ningun valor real va en el repositorio.

Cuando exista la URL de Render, las builds de Flutter distribuibles se compilan con `--dart-define=API_BASE_URL=https://<servicio>/api/v1`.

## Zona horaria del backend

El proceso Node corre siempre en UTC, en cualquier sistema operativo. `enforceBackendTimeZone()` ([src/config/timezone.config.ts](src/config/timezone.config.ts)) lo fija desde `main.ts` antes de conectar a PostgreSQL, sin scripts ni variables adicionales.

- Las columnas `timestamp without time zone` (`createdAt`, `updatedAt`) guardan UTC y el driver `pg` las interpreta con la zona del proceso. En otra zona, la API devolveria instantes desplazados.
- Un `TZ` distinto de `UTC`, en el entorno o en `.env`, se reemplaza y se registra un warning que indica el valor encontrado.
- Quien arranque la conexion sin pasar por `main.ts` (`src/data-source.ts`, tests e2e con `AppModule`) debe correr tambien con `TZ=UTC`.
- No convertir esas columnas a `timestamptz` cambiando solo las entidades: con `synchronize: true`, TypeORM borra y recrea una columna cuando cambia su tipo y se pierden las fechas historicas.

## Conexiones a PostgreSQL / Neon

TypeORM usa el pool de `pg` (`pg-pool`). Sus opciones salen de `buildDatabasePoolOptions()` ([src/config/database-pool.config.ts](src/config/database-pool.config.ts)) y se pasan en `extra`. SSL y `DATABASE_URL` se manejan igual que antes, en `app.module.ts`.

| Variable | Default | Uso |
|---|---|---|
| `DB_POOL_IDLE_TIMEOUT_MS` | `240000` (4 min) | Tiempo que una conexion ociosa queda abierta en el pool antes de cerrarse. |
| `DB_POOL_MAX` | `10` | Conexiones maximas por instancia del backend (el mismo valor que usaba TypeORM por defecto). |

Ademas el pool activa TCP keepalive (primera sonda a los 10 s sin trafico) para descartar sockets muertos antes de reutilizarlos. Un valor no entero o menor o igual a 0 se ignora con un warning y se usa el default.

Por que:

- Abrir una conexion nueva contra Neon cuesta unos 6 viajes de red: TCP, SSLRequest, TLS, startup y autenticacion SCRAM (dos viajes). Medido desde Argentina hacia `us-east-2` (RTT ~190 ms): ~1,15 s por conexion. Un `SELECT 1` sobre una conexion abierta tarda un viaje (~190 ms).
- El default de `pg-pool` cierra las conexiones ociosas a los 10 s, asi que cualquier pausa del usuario mayor a 10 s hacia que la siguiente peticion pagara esos ~1,15 s.
- Neon suspende el computo tras 5 min de inactividad (fijo en el plan Free). Mantener `DB_POOL_IDLE_TIMEOUT_MS` por debajo de 300000 asegura que una conexion ociosa del pool nunca sea la que lo mantiene encendido.

Notas:

- `DATABASE_URL` apunta al pooler de Neon (host `-pooler`, PgBouncer en modo transaccion): no usar `SET` de sesion, `LISTEN/NOTIFY` ni advisory locks de sesion sobre estas conexiones.
- No usar `min` en el pool ni `DB_POOL_IDLE_TIMEOUT_MS` muy alto: dejaria conexiones abiertas indefinidamente y podria impedir que Neon escale a cero.
- Con varias instancias (por ejemplo, escalado horizontal en Render), el maximo total es `instancias x DB_POOL_MAX`. Con el pooler de Neon (hasta 10.000 clientes) no es un limite practico.
