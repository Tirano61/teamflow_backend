# TeamFlow Backend Endpoints

Base URL:
- Local: http://localhost:3000/api/v1
- Produccion: el backend se desplegara en Render y todavia no tiene URL publica definitiva. TeamFlow no usa el servidor de DigitalOcean ni los dominios de la aplicacion anterior de la que se extrajo (ver README, "Proyecto independiente").

Autenticacion:
- Usuario autenticado: requiere un Access Token de sesion valido en `Authorization: Bearer` (`POST /auth/session/login` / `POST /auth/refresh`, 15 minutos, revocable). Es el unico formato aceptado: los JWT antiguos de `POST /auth/login` (`{ id, iat }`, sin expiracion) se retiraron en el Prompt 41 y responden 401. Ver "Sesiones (Access Token + Refresh Token)" y "Retiro del formato antiguo".
- Membership ACTIVE: ademas del JWT, requiere Membership `ACTIVE` del usuario autenticado en el `:organizationId` de la ruta.
- Membership ACTIVE + OWNER/ADMIN: ademas de lo anterior, el role de esa Membership debe ser `OWNER` o `ADMIN`.
- Membership ACTIVE + OWNER: el role de esa Membership debe ser `OWNER` (por ejemplo, verificacion de seguridad `DELETE_ORGANIZATION`, `DELETE /organizations/:organizationId` y `PATCH /organizations/:organizationId`). Ver "Security Verifications".
- Membership ACTIVE + OWNER/ADMIN/DEVELOPER: role de gestion de Discussions (status, asignaciones y relaciones de contexto). Ver "Workspace: Discussions (reglas comunes)".

Autorizacion tenant:
- Los permisos sobre recursos de una organization se resuelven con la Membership del usuario en el `:organizationId` de la ruta.
- Ningun endpoint de Workspace depende del rol global `developer` del `User` (`roles`, usado solo por los endpoints de administracion de `/auth`).
- El backend no persiste una organization activa: la organization siempre llega por la ruta.
- Una Membership `SUSPENDED` no tiene acceso tenant aunque conserve role `OWNER` o `ADMIN`.
- Una Membership `LEFT` (el usuario abandono la organization con `POST /organizations/:organizationId/leave`) tampoco tiene acceso tenant: recibe 403 igual que si nunca hubiera pertenecido.

Fechas:
- Todas las fechas de las respuestas son instantes ISO-8601 en UTC (`2026-10-31T16:04:38.835Z`). El cliente las convierte a su zona local para mostrarlas.

Formato de errores:
- Todas las respuestas de error (lo arma `GlobalHttpExceptionFilter`) tienen la misma forma:
```json
{
  "statusCode": 404,
  "error": "NOT_FOUND",
  "message": "Discussion not found",
  "timestamp": "2026-11-28T15:44:25.203Z",
  "path": "/api/v1/organizations/<organizationId>/workspace/discussions/<id>"
}
```
- `message` es un string o, en errores de validacion (400), un array de strings.
- 400, 401, 403, 404, 409, 410, 413, 429 y 503 conservan el mensaje escrito para el cliente.
- **500 siempre responde `"message": "Internal server error"`**, tanto en errores no controlados (PostgreSQL/TypeORM, sistema de archivos, librerias) como en `InternalServerErrorException`. Nunca se devuelven mensajes del driver, `error.detail`, SQL, rutas del servidor, stack traces ni detalles de configuracion. La causa real queda en el log del servidor.
- Logs del servidor: cada 5xx se registra una vez con metodo, patron de ruta (por ejemplo `/api/v1/organization-invitations/:token/accept`, nunca la URL con tokens), tipo y mensaje del error, `code`/`table`/`constraint` de PostgreSQL, SQL con placeholders y stack. No se registran `parameters` ni `detail` de TypeORM/pg (pueden contener hashes o valores de columnas) y se redactan JWT, valores `Bearer`, hashes bcrypt y pares `password=`/`token=`/`secret=`. Ningun log imprime headers `Authorization`, cookies ni contraseñas.

## Auth

Reglas comunes de `/auth/register`, `/auth/session/login` y `/auth/password-recovery/*`:
- **Normalizacion del email**: se recortan los espacios exteriores y se pasa a minusculas (`toLocaleLowerCase().trim()`, igual que la entidad `User` al guardar). `"  Usuario@Ejemplo.com "` se registra y se busca como `usuario@ejemplo.com`. Los emails ya guardados no se modifican: todos estaban normalizados por la entidad.
- **Rate limiting**: limitadas por IP (y el login y la recuperacion de contraseña ademas por email). Al superar el limite responden 429. Ver "Rate limiting de autenticacion".
- **Contraseña olvidada**: ver "Recuperacion de contraseña (/auth/password-recovery)".
- **Unico formato de credenciales**: Access Token de sesion + Refresh Token (ver "Sesiones"). Ningun endpoint emite ni acepta los JWT antiguos (ver "Retiro del formato antiguo").

### POST /auth/register
- Auth: Publico. Rate limiting `signup`.
- Descripcion: Crea un usuario. **No emite credenciales** (desde el Prompt 41): para usar la API el usuario inicia sesion despues con `POST /auth/session/login`.
- Body:
```json
{
  "email": "usuario@ejemplo.com",
  "password": "Passw0rd",
  "fullName": "Usuario Ejemplo"
}
```
- Validacion:
  - `email`: email valido (despues de normalizar).
  - `password`: politica de creacion: 6 a 50 caracteres, con mayuscula, minuscula y numero (o simbolo).
  - `fullName`: string no vacio.
  - Propiedades extra responden 400.
- Respuesta 201: el usuario creado, armado campo a campo (nunca incluye `password`, su hash ni columnas que se agreguen a `users` mas adelante):
```json
{
  "id": "UUID",
  "email": "usuario@ejemplo.com",
  "fullName": "Usuario Ejemplo",
  "isActive": true,
  "roles": ["user"],
  "created_at": "2026-12-01T13:00:00.000Z",
  "updated_at": "2026-12-01T13:00:00.000Z"
}
```
  - **Cambio de contrato (Prompt 41)**: ya no incluye `token`. No crea sesion ni devuelve Access Token ni Refresh Token.
- Errores:
  - 400 validacion (`message` es un array).
  - 400 `Email is already registered` (el email normalizado ya existe). No se devuelve el `detail` de PostgreSQL.
  - 429 `Too many attempts, please try again later` (limite `signup`).
  - 500 `Internal server error`.

### POST /auth/users (publico, eliminado)
- **Eliminado en el Prompt 41**. Era un alias publico de `POST /auth/register`. Ahora la ruta no existe: responde 404 (el 404 generico de ruta inexistente) y no crea nada. Usar `POST /auth/register`.
- No afecta las rutas administrativas bajo `/auth/users`, que siguen igual: `GET /auth/users`, `PATCH /auth/users/:id/roles` y `PATCH /auth/users/:id/password` (rol global `admin`).

### POST /auth/login (retirado: 410)
- Auth: Publico. Sin rate limiting.
- **Retirado en el Prompt 41**. Emitia JWT sin expiracion ni sesion. La ruta se mantiene temporalmente solo para que un cliente antiguo reciba una respuesta explicita:
- Respuesta **410 Gone**, siempre, sin leer el body (con o sin credenciales, validas o no, con o sin `Authorization`):
```json
{
  "statusCode": 410,
  "error": "GONE",
  "message": "This login endpoint is no longer available. Use POST /auth/session/login",
  "timestamp": "2026-12-01T13:00:00.000Z",
  "path": "/api/v1/auth/login"
}
```
- No consulta la base, no compara contraseñas y no emite ningun token. Por eso no tiene rate limiting (no hay nada que adivinar) y no consume el cupo `login` de `POST /auth/session/login`.
- No es un alias de `POST /auth/session/login`: un cliente antiguo recibiria un Access Token de 15 minutos sin saber renovarlo.

### GET /auth/validate
- Auth: Usuario autenticado (Access Token de sesion).
- Descripcion: Valida el Access Token y retorna los datos del usuario autenticado:
```json
{ "id": "UUID", "email": "usuario@ejemplo.com", "fullName": "Usuario", "roles": ["user"] }
```
  - **Cambio de contrato (Prompt 41)**: ya no devuelve `token` (antes repetia el token recibido). Flutter no usaba ese campo.
- 401 si falta el token, es un JWT antiguo, la firma es invalida, vencio, su sesion fue revocada o vencio, el usuario no existe o esta inactivo (`JwtStrategy`). Sin rate limiting.

### POST /auth/logout
- Auth: Access Token de sesion valido **y/o** `refreshToken` en el body. Rate limiting `refresh` (cupo compartido con `POST /auth/refresh`).
- Body opcional:
```json
{
  "refreshToken": "tfrt_<43 caracteres base64url>"
}
```
- Comportamiento: revoca **como maximo una sesion**, siempre la que las credenciales identifican sin ambiguedad (`revoked_reason = LOGOUT`). Desde la siguiente request su Access Token responde 401 y su Refresh Token deja de renovar.
  - Access Token valido: revoca solo su sesion (`sid`). Un `refreshToken` en el body **se ignora**, aunque sea de otra sesion propia o de otro usuario.
  - Sin Access Token valido (ausente, vencido, revocado, mal firmado o un JWT antiguo) + `refreshToken`: revoca la sesion de ese token, sea el vigente o el inmediatamente anterior (asi un logout que corre a la par de un refresh de otra pestaña igual cierra la sesion). El Access Token invalido no cuenta para nada. Es el modo que usa Flutter (solo `refreshToken`).
  - La respuesta no cambia segun se haya revocado algo o no.
- **Dispositivos FCM**: en la misma transaccion que revoca la sesion se borran los registros de `user_devices` asociados a ella, asi el dispositivo deja de recibir push aunque la app no haya podido llamar `DELETE /workspace/devices`. No se tocan dispositivos de otras sesiones, de otros usuarios ni los registros historicos sin sesion (`session_id NULL`). Si no se revoco nada (logout repetido, `refreshToken` desconocido) no se borra nada. Ver "Sesiones y FCM".
- Respuesta 201 con Access Token valido:
```json
{ "ok": true, "message": "Logout successful", "userId": "UUID" }
```
- Respuesta 201 solo con `refreshToken` (sin Access Token valido): `{ "ok": true, "message": "Logout successful" }`. Es la misma si el token existia, ya estaba revocado o no existe: el logout es idempotente y no revela el estado de la sesion.
- Errores:
  - 400 `refreshToken is malformed` (o no es string) o propiedades extra en el body. El mensaje nunca incluye el valor recibido.
  - 401 sin Access Token valido y sin `refreshToken` (incluye un JWT antiguo sin body).
  - 429 `Too many attempts, please try again later` (limite `refresh`).
- Revocar sesiones ajenas no es posible: con Access Token solo se revoca la de su `sid` (que pertenece al `sub` firmado); con Refresh Token solo, la sesion de ese token, cuya posesion prueba que es del cliente.
- **Cambio (Prompt 41)**: se elimino el caso "JWT antiguo valido": un JWT antiguo ya no autentica, asi que se trata como cualquier Access Token invalido.

### PATCH /auth/users/:id/password
- Auth: Usuario autenticado con rol global `admin` (sin cambios).
- Body: `{ "password": "NuevaClave1" }` (6 a 50 caracteres, mayuscula, minuscula y numero o simbolo; mismas reglas que `POST /auth/register` y `POST /me/password`, sin cambios).
- Respuesta 200 (sin cambios): `{ "ok": true, "message": "Password updated successfully" }`.
- En la misma transaccion que guarda la contraseña revoca todas las sesiones activas del usuario `:id` (`revoked_reason = PASSWORD_CHANGED`) y borra los dispositivos FCM de esas sesiones. No afecta las sesiones ni los dispositivos de otros usuarios (incluido el admin que hace el cambio). Si la transaccion falla no cambia ni la contraseña, ni las sesiones, ni los dispositivos.
- Desde el Prompt 41 ninguna credencial previa del usuario sobrevive al cambio: no hay JWT antiguos validos. Los registros FCM historicos sin sesion del usuario no se borran, pero no reciben push.
- Un login con la contraseña anterior que corre a la par del cambio no deja una sesion activa (Prompt 47; ver `POST /auth/session/login`).
- Para que un usuario cambie **su propia** contraseña se usa `POST /me/password` (verifica la contraseña actual); esta ruta es solo de administracion.
- Errores: 400 validacion o `User with id <id> not found`; 401 (incluido un JWT antiguo, aunque sea de un admin); 403 sin rol `admin`.

### Otras rutas administrativas de `/auth`
- `GET /auth/users`, `PATCH /auth/users/:id/roles` y `GET /auth/private3`: sin cambios de contrato. Requieren Access Token de sesion de un usuario con rol global `admin` (403 para el resto, 401 sin token valido o con un JWT antiguo). `GET /auth/users` no incluye contraseñas (`password` tiene `select: false`).

## Sesiones (Access Token + Refresh Token)

**Unico mecanismo de autenticacion** desde el Prompt 41 (el login antiguo `POST /auth/login`, con JWT sin expiracion, se retiro; ver "Retiro del formato antiguo"). Flutter lo usa desde el Prompt 42. Los valores de esta seccion estan centralizados en `src/config/auth-session.config.ts`.

Resumen:
- `POST /auth/session/login` crea una sesion persistida (`auth_sessions`) y devuelve un **Access Token** (JWT de 15 minutos) y un **Refresh Token** (opaco, rotativo, de un solo uso).
- El Access Token se envia como siempre (`Authorization: Bearer <accessToken>`) a cualquier ruta autenticada, incluidas las tenant y `/me/context`. Los permisos (Membership, roles) se siguen evaluando en cada request contra la base: el JWT no contiene roles ni organizaciones.
- Antes de que venza, el cliente llama `POST /auth/refresh` con el Refresh Token y recibe un par nuevo. El Refresh Token anterior deja de servir.

**Access Token de sesion**:
- JWT HS256 firmado con una clave **derivada** de `JWT_SECRET_KEY` (HKDF-SHA256 con un contexto propio). `JWT_SECRET_KEY` no cambia y no hay variables de entorno nuevas.
- Header: `{ "alg": "HS256", "typ": "at+jwt", "kid": "tf-session-v1" }`.
- Claims: `sub` (id del usuario), `sid` (id de la sesion), `iat`, `exp` (`iat` + 900 s), `iss` = `teamflow-backend`, `aud` = `teamflow-api`. Nada mas.
- Validacion en cada request: el header debe tener `kid: tf-session-v1` (si no, 401 sin verificar la firma: asi se rechazan los JWT antiguos, que no tienen `kid`); solo se acepta HS256; firma y `exp`; claims exactos (`sub`/`sid` UUID, `iss`, `aud`, sin `id`); la sesion `sid` debe existir, pertenecer a `sub`, no estar revocada ni vencida; el usuario debe estar activo. Es una sola consulta (sesion + usuario). **La revocacion rige desde la siguiente request**.
- Mensajes de 401: un token sin `kid` de sesion (JWT antiguo, `kid` desconocido), mal firmado, vencido o ausente responde `Unauthorized`; un Access Token bien firmado cuya sesion no es valida (revocada, vencida, de otro usuario) o con claims invalidos responde `Token not valid`; un usuario inactivo, `User is inactive, talk with an admin `.
- Un Access Token ya emitido no se invalida al renovar: vale hasta su `exp` (maximo 15 minutos) mientras su sesion siga activa.

**Refresh Token**:
- Formato `tfrt_` + 32 bytes de `crypto.randomBytes` en base64url (256 bits, 48 caracteres en total, regex `^tfrt_[A-Za-z0-9_-]{43}$`).
- En la base solo se guarda su SHA-256. Viaja solo en el body (nunca en la URL ni en query string), no aparece en respuestas de error ni en logs (los logs redactan cualquier `tfrt_...`).
- Vence por **inactividad a los 30 dias** (cada refresh valido lo extiende) y en forma **absoluta a los 90 dias** del login (ningun refresh lo extiende: el vencimiento por inactividad nunca supera al absoluto). Los vencimientos se calculan con el reloj de PostgreSQL.

**Rotacion (un solo uso)** — garantias:
- Cada refresh es una unica sentencia `UPDATE ... WHERE refresh_token_hash = <hash recibido> AND revoked_at IS NULL AND <no vencida> AND <usuario activo> RETURNING`, que reemplaza el hash, guarda el anterior en `previous_refresh_token_hash` y extiende el vencimiento. No hay ventana entre leer y escribir.
- **Refresh simultaneos con el mismo token**: PostgreSQL bloquea la fila; el segundo espera, re-evalua la condicion sobre la fila ya rotada y no coincide. **Exactamente uno** recibe credenciales; los demas reciben 401. La sesion **no** se revoca.
- **Logout o revocacion concurrente con un refresh**: el resultado final es siempre la sesion revocada. Si el refresh confirmo primero, sus credenciales nuevas ya no sirven en la siguiente request.
- **Token anterior** (ya rotado): nunca vuelve a emitir credenciales (no hay ventana de gracia). Se reconoce internamente como reutilizacion y se registra en el log del backend (`Refresh token reuse ... The session was not revoked`, con ids de sesion y usuario, nunca el token).
- **No hay revocacion automatica por reutilizacion**: un reintento legitimo (respuesta perdida), dos pestañas y un robo producen la misma señal, y revocar en ese caso cerraria sesiones validas por una carrera. Contrapartida: si un tercero roba un Refresh Token y lo usa primero, el cliente legitimo pierde la sesion (su token queda viejo) pero la del tercero sigue hasta que el usuario la revoque (`DELETE /auth/sessions/:id`, `POST /auth/logout-all`) o cambie la contraseña.
- **Respuesta perdida**: si el servidor roto pero el cliente no recibio la respuesta, el token que conserva ya no sirve. El cliente debe volver a iniciar sesion; la sesion huerfana queda activa hasta vencer por inactividad o hasta que se revoque desde el listado.
- Recomendacion para el cliente (implementada por Flutter en el Prompt 42): renovacion compartida (*single-flight*) por dispositivo/navegador; en Web, ante un 401 del refresh, releer el almacenamiento compartido por si otra pestaña ya roto antes de cerrar la sesion.
- Reloj: todas las decisiones de la sesion usan `now()` de PostgreSQL, que en una sentencia es la hora de inicio de esa sentencia. Si un refresh espera un lock (otro refresh o un logout de la misma fila), evalua el vencimiento con la hora en que empezo: la diferencia es la espera del lock (milisegundos). El `iat`/`exp` del Access Token usan el reloj del proceso Node.
- Usuario desactivado durante un refresh concurrente: si el refresh ya estaba en curso, puede emitir credenciales; la siguiente request con ellas ya responde 401 porque cada request verifica `isActive`.

**Motivos de rechazo** (internos, para logs y pruebas; el cliente siempre recibe el mismo 401 `Refresh token is not valid`): token inexistente (`INVALID`), token ya usado (`REUSED`), sesion revocada (`REVOKED`), sesion vencida por inactividad o limite absoluto (`EXPIRED`), usuario inactivo (`USER_INACTIVE`).

**Modelo `auth_sessions`**:

| Columna | Tipo | Notas |
| --- | --- | --- |
| `id` | uuid PK | Es el `sid` del Access Token. |
| `user_id` | uuid FK `users(id)` `ON DELETE CASCADE` | Indice `IDX_auth_sessions_user_id`. |
| `refresh_token_hash` | char(64) | SHA-256 del Refresh Token vigente. Indice unico. `select: false`. |
| `previous_refresh_token_hash` | char(64) null | SHA-256 del token anterior. Indice parcial (`IS NOT NULL`). `select: false`. |
| `created_at` | timestamptz | Login. |
| `last_used_at` | timestamptz | Login o ultimo refresh valido (no cada request). |
| `expires_at` | timestamptz | Vencimiento por inactividad. `CHECK expires_at <= absolute_expires_at`. |
| `absolute_expires_at` | timestamptz | Login + 90 dias. |
| `revoked_at` / `revoked_reason` | timestamptz / enum null | `LOGOUT`, `LOGOUT_ALL`, `USER_REVOKED`, `PASSWORD_CHANGED`. `CHECK` de que ambos son nulos o ambos no. |
| `platform` | enum | `ANDROID`, `IOS`, `WEB`, `UNKNOWN` (declarado por el cliente, informativo). |
| `device_label` | varchar(100) null | Etiqueta libre del cliente. |

- No se guardan Refresh Tokens ni JWT en claro, contraseñas, IP, User-Agent ni identificadores de hardware. La entidad omite los hashes al serializarse (`toJSON`) y las respuestas se arman campo a campo.
- Indices parciales evaluados: se usa uno para `previous_refresh_token_hash` (la mayoria de las filas lo tienen nulo). Para `user_id` se usa un indice comun y no uno parcial de sesiones activas, porque tambien lo necesitan la limpieza, el borrado en cascada y el logout global, y la cantidad de sesiones por usuario es chica.
- Esquema: 2 tipos enum (`auth_session_revoked_reason_enum`, `auth_session_platform_enum`), la tabla `auth_sessions`, sus 3 indices y la FK a `users`. Ya existe en Neon (ver "Estado del esquema en Neon (auth_sessions)").
- Borrado: eliminar un usuario elimina sus sesiones (`ON DELETE CASCADE`). `user_devices.session_id` referencia `auth_sessions(id)` con `ON DELETE CASCADE`: borrar una sesion borra los dispositivos que todavia apunten a ella (ver "Sesiones y FCM").

**Limpieza**: al crear una sesion (`POST /auth/session/login`), la misma sentencia elimina hasta 100 sesiones **de ese usuario** revocadas o vencidas hace mas de 30 dias (`src/config/auth-session.config.ts`).
- Una sesion activa (no revocada y no vencida) nunca cumple la condicion; no se tocan sesiones de otros usuarios. Los `user_devices` que todavia apunten a una sesion eliminada (solo puede pasar con sesiones vencidas: las revocadas ya no tienen dispositivos) se borran por la FK en cascada; esos dispositivos ya no recibian push.
- Usa `FOR UPDATE SKIP LOCKED`: el login nunca espera por filas que otra transaccion tenga bloqueadas (por ejemplo, dos logins simultaneos del mismo usuario); esas filas quedan para el proximo login. Por eso no puede bloquear ni generar deadlocks.
- Los 30 dias conservan la informacion necesaria para reconocer una reutilizacion reciente y para auditoria.
- Limitaciones: la limpieza solo ocurre cuando ese usuario vuelve a iniciar sesion con el flujo nuevo, asi que las sesiones muertas de usuarios que no vuelven quedan en la tabla (ocupan poco: una fila por sesion). Si hiciera falta, se puede borrar a mano con la misma condicion (`revoked_at < now() - interval '30 days' OR expires_at < now() - interval '30 days'`), con autorizacion. La reutilizacion solo se reconoce para el token inmediatamente anterior; uno mas viejo, o el de una sesion ya eliminada, se registra como inexistente (`INVALID`).
- No hay limite automatico de sesiones por usuario: la gestion es explicita (`GET /auth/sessions`, `DELETE /auth/sessions/:id`, `POST /auth/logout-all`).

### Estado del esquema en Neon (auth_sessions)

**`auth_sessions` existe en Neon y las sesiones estan en uso.** Segun lo informado por el equipo, la creo TypeORM (`synchronize: true`) el 30/11/2026 al arrancar el backend de desarrollo con la version que incluye el Prompt 38, sin usar la migracion. **La migracion `docs/migrations/20261129_create_auth_sessions.sql` no debe ejecutarse sobre la base principal**: queda solo como referencia del DDL (y para crear la tabla en una base nueva sin `synchronize`). Si se ejecutara igual, su validacion inicial (`to_regclass('public.auth_sessions') IS NOT NULL` -> `RAISE EXCEPTION`) aborta la transaccion sin cambiar nada.

Verificado en solo lectura el 30/11/2026 (Prompt 39): coincide con el esquema de la migracion, con los mismos nombres generados por TypeORM.
- 12 columnas con los tipos, nulabilidad y defaults de la migracion.
- PK `PK_641507381f32580e8479efc36cd`, FK `FK_50ccaa6440288a06f0ba693ccc6` (`user_id` -> `users(id)` `ON DELETE CASCADE`) y los `CHECK` `CHK_auth_sessions_expiration_order` y `CHK_auth_sessions_revocation_pair`.
- Indices `IDX_auth_sessions_user_id`, `UQ_auth_sessions_refresh_token_hash` (unico) e `IDX_auth_sessions_previous_refresh_token_hash` (parcial, `IS NOT NULL`).
- Enums `auth_session_platform_enum` (`ANDROID`, `IOS`, `WEB`, `UNKNOWN`) y `auth_session_revoked_reason_enum` (`LOGOUT`, `LOGOUT_ALL`, `USER_REVOKED`, `PASSWORD_CHANGED`).

Verificado en solo lectura el 01/12/2026 (Prompt 41): 18 filas en `auth_sessions` creadas por `POST /auth/session/login` (10 `ANDROID`, 6 `WEB`, 2 `UNKNOWN`; ultimo login el 30/11/2026), 2 de ellas activas (`ANDROID`). Es decir, Flutter ya usa el flujo de sesiones contra esta base. Ver tambien "Esquema de `user_devices.session_id`".

El repositorio no tiene infraestructura de migraciones de TypeORM funcionando (`package.json` define `migrate` pero `scripts/run-migrations.ts` y `src/migrations/` no existen, y `src/data-source.ts` no soporta `DATABASE_URL` ni SSL). Mientras la app use `synchronize: true`, los cambios aditivos de esquema los aplica TypeORM al arrancar. El Prompt 41 no cambia entidades, FK ni indices.

### POST /auth/session/login
- Auth: Publico. Rate limiting `login` (por IP y por email). Es el unico endpoint de login.
- Body:
```json
{
  "email": "usuario@ejemplo.com",
  "password": "Passw0rd",
  "device": {
    "platform": "ANDROID",
    "label": "Tablet"
  }
}
```
- Validacion:
  - `email`: email valido (despues de normalizar).
  - `password`: string no vacio de hasta 128 caracteres. **No** se aplica la politica de complejidad de creacion: una contraseña existente que no la cumpla puede autenticarse. La complejidad solo se valida al crear o cambiar la contraseña.
  - `device` opcional. `device.platform` obligatorio si se envia `device`: `ANDROID`, `IOS`, `WEB` o `UNKNOWN`. Sin `device` la sesion queda `UNKNOWN`.
  - `device.label` opcional: string de hasta 100 caracteres, sin caracteres de control; se recorta y si queda vacio se guarda `null`.
  - Propiedades extra (en el body o en `device`) responden 400.
- Respuesta 201:
```json
{
  "id": "UUID",
  "email": "usuario@ejemplo.com",
  "fullName": "Usuario",
  "roles": ["user"],
  "accessToken": "<jwt>",
  "accessTokenExpiresAt": "2026-11-28T18:15:00.000Z",
  "refreshToken": "tfrt_<43 caracteres>",
  "refreshTokenExpiresAt": "2026-12-28T18:00:00.000Z",
  "sessionId": "UUID"
}
```
  - `accessTokenExpiresAt` = `exp` del Access Token. `refreshTokenExpiresAt` = vencimiento por inactividad de la sesion (el absoluto se ve en `GET /auth/sessions`).
- Errores:
  - 400 validacion (`message` es un array).
  - 401 `Credentials are not valid`: mismo cuerpo para email inexistente, contraseña incorrecta y usuario con `isActive = false`. No se crea ninguna sesion.
  - Tambien 401 `Credentials are not valid` (Prompt 47) si la contraseña cambia (`POST /me/password` o `PATCH /auth/users/:id/password`) o el usuario se desactiva mientras el login la verificaba: la sesion se inserta solo si, en ese momento, el usuario sigue activo y su hash es el que se verifico (lee la fila `FOR SHARE`). Asi una contraseña reemplazada nunca deja una sesion activa. Ver "Concurrencia" en `POST /me/password`.
- Proteccion contra enumeracion: si el email no existe, igual se ejecuta una comparacion bcrypt contra un hash ficticio del mismo costo (10), calculado una vez al arrancar a partir de un secreto aleatorio descartado. Asi el tiempo de respuesta no depende significativamente de si la cuenta existe (no es tiempo constante en sentido estricto: queda la variacion normal de la consulta y la red). El estado `isActive` se evalua despues de comparar la contraseña.
- Un JWT en `Authorization` (antiguo o de sesion) no reemplaza la contraseña: no hay forma de convertir un JWT antiguo en una sesion sin volver a autenticarse.
  - 429 `Too many attempts, please try again later` con `Retry-After`.

### POST /auth/refresh
- Auth: Publico: **no** requiere Access Token (puede estar vencido); la credencial es el Refresh Token. Rate limiting `refresh`.
- Body:
```json
{
  "refreshToken": "tfrt_<43 caracteres>"
}
```
- Respuesta 200:
```json
{
  "accessToken": "<jwt nuevo>",
  "accessTokenExpiresAt": "2026-11-28T18:30:00.000Z",
  "refreshToken": "tfrt_<nuevo>",
  "refreshTokenExpiresAt": "2026-12-28T18:15:00.000Z",
  "sessionId": "UUID"
}
```
  - El `refreshToken` recibido queda inutilizado; guardar siempre el nuevo. `sessionId` no cambia.
- Errores:
  - 400 `refreshToken is malformed` (ausente, no string o fuera de formato) o propiedades extra. Un token enviado por query string no se lee (el body vacio responde 400).
  - 401 `Refresh token is not valid`: mismo cuerpo para token inexistente, ya usado, sesion revocada, sesion vencida (inactividad o absoluto) y usuario inactivo.
  - 429 `Too many attempts, please try again later` con `Retry-After`.

### POST /auth/logout-all
- Auth: Usuario autenticado (Access Token de sesion).
- Revoca todas las sesiones activas del usuario, **incluida la actual** (`revoked_reason = LOGOUT_ALL`). No afecta a otros usuarios.
- En la misma transaccion borra los dispositivos FCM de las sesiones revocadas. No toca dispositivos ni sesiones de otros usuarios.
- Respuesta 200: `{ "ok": true, "revokedSessions": 2 }` (cantidad de sesiones activas revocadas; 0 si no tenia). Sin cambios.
- Despues del logout global no queda ninguna credencial del usuario que funcione. Sus registros FCM historicos sin sesion (`session_id NULL`) no se borran, pero ya no reciben push (ver "Sesiones y FCM").
- Errores: 401.

### GET /auth/sessions
- Auth: Usuario autenticado.
- Devuelve solo las sesiones **activas** (no revocadas ni vencidas) del usuario autenticado, de la usada mas recientemente a la mas antigua.
- Respuesta 200:
```json
[
  {
    "id": "UUID",
    "platform": "WEB",
    "label": "Chrome",
    "createdAt": "2026-11-28T18:00:00.000Z",
    "lastUsedAt": "2026-11-28T18:15:00.000Z",
    "expiresAt": "2026-12-28T18:15:00.000Z",
    "absoluteExpiresAt": "2027-02-26T18:00:00.000Z",
    "current": true
  }
]
```
  - `current` es `true` para la sesion del Access Token usado.
  - Nunca incluye tokens ni hashes.
- Errores: 401.

### DELETE /auth/sessions/:sessionId
- Auth: Usuario autenticado.
- Revoca una sesion **propia** (`revoked_reason = USER_REVOKED`), por ejemplo la de otro dispositivo. Tambien puede ser la actual (equivale a un logout).
- Si la revoca, en la misma transaccion borra los dispositivos FCM de esa sesion. No toca la sesion actual (salvo que sea la misma) ni sus dispositivos, ni sesiones o dispositivos ajenos.
- Respuesta 204 sin cuerpo. Tambien 204 si la sesion es propia pero ya estaba revocada o vencida (idempotente).
- Errores:
  - 400 `:sessionId` no es UUID.
  - 401.
  - 404 `Session not found`: la sesion no existe o es de otro usuario. Ambos casos responden igual y la sesion ajena no se modifica, asi que no se pueden enumerar sesiones ajenas.

### Retiro del formato antiguo (Prompt 41)

Hasta el Prompt 40 convivieron dos formatos de JWT. **Desde el Prompt 41 solo existe el Access Token de sesion**: el backend ya no emite ni acepta JWT antiguos, sin degradacion ni compatibilidad.

| | JWT antiguo (retirado) | Access Token de sesion |
| --- | --- | --- |
| Emitido por | nadie (antes `POST /auth/login`, `POST /auth/register`, `POST /auth/users`) | `POST /auth/session/login`, `POST /auth/refresh` |
| Header | `{ "alg": "HS256", "typ": "JWT" }` (sin `kid`) | `{ "alg": "HS256", "typ": "at+jwt", "kid": "tf-session-v1" }` |
| Clave | `JWT_SECRET_KEY` | derivada de `JWT_SECRET_KEY` (HKDF) |
| Claims | `id`, `iat` | `sub`, `sid`, `iat`, `exp`, `iss`, `aud` |
| Expiracion | ninguna | 15 minutos |
| Aceptado | **no**: 401 en toda ruta autenticada | si, mientras su sesion este vigente |

Que cambio:
- `POST /auth/login` responde **410 Gone** sin emitir nada. `POST /auth/register` devuelve el usuario **sin `token`**. El `POST /auth/users` publico **se elimino** (404). `GET /auth/validate` ya no devuelve el token recibido.
- `JwtStrategy` solo verifica tokens con `kid: tf-session-v1`. Un token sin `kid` (todos los JWT antiguos, aunque esten bien firmados con `JWT_SECRET_KEY`) se rechaza antes de verificar la firma, con el mismo 401 `Unauthorized` que un token ausente o mal firmado. Como el header esta firmado y cada formato usaba una clave distinta, quitar o cambiar el `kid`, quitar `sid` o reescribir el payload de un token de sesion invalida su firma: no hay degradacion posible.
- `JwtModule` no tiene clave por defecto: `jwtService.sign(payload)` sin una clave explicita falla, asi que el codigo no puede volver a emitir por error un JWT permanente.
- `JWT_SECRET_KEY` **no cambio** (tambien firma los cursores de Discussions). Rotarla invalidaria ademas todos los Access Tokens vigentes (se renuevan con el Refresh Token) y los cursores en uso.
- `POST /auth/logout` ya no tiene el caso "JWT antiguo": se trata como cualquier Access Token invalido.
- Dispositivos FCM: el registro exige sesion y los envios excluyen los registros historicos sin sesion (ver "Sesiones y FCM").

**Clientes**:
- Flutter (Prompt 42, version `2.0.0+2`) usa `POST /auth/session/login`, `POST /auth/refresh` y `POST /auth/logout` (solo con `refreshToken`); no usa `/auth/login`, `/auth/register`, `/auth/users` ni el `token` de `/auth/validate`. Al arrancar descarta la sesion antigua guardada (`auth_session_json`) y pide login.
- T10A y SKY: tienen instalada la `2.0.0` (versionCode 2, actualizada el 30/11/2026, verificado por ADB el 01/12/2026) y en Neon hay sesiones `ANDROID` activas con dispositivo FCM asociado: ya usan el flujo nuevo y no se ven afectados.
- Web: no hay una Web desplegada configurada en los repositorios (sin hosting ni workflow de despliegue); las pruebas Web se hicieron con builds locales que ya usan sesiones.
- **Debe actualizarse o volver a iniciar sesion** cualquier cliente que todavia tenga un JWT antiguo: una build de Flutter anterior al Prompt 42, scripts o colecciones Postman propias que usen `POST /auth/login`, o herramientas que guarden un JWT sin `kid`. Desde el despliegue de este cambio reciben 401 en toda ruta y 410 en `POST /auth/login`; la unica salida es `POST /auth/session/login` con email y contraseña.

### Limitaciones conocidas
- Un usuario inactivo (`isActive = false`) no puede usar un Access Token, ni renovar, ni iniciar sesion: se verifica contra el estado actual en cada request. Sus sesiones no se revocan al desactivarlo: si se reactiva, las sesiones no vencidas vuelven a funcionar. Hoy no hay un endpoint de desactivacion; uno futuro deberia revocar las sesiones.
- Un Access Token de sesion sigue valido hasta su `exp` despues de un refresh (no hay lista negra); deja de valer apenas se revoca su sesion.
- El rate limiting es en memoria por proceso (ver "Rate limiting de autenticacion").
- Los registros FCM historicos sin sesion siguen en `user_devices` hasta una limpieza autorizada (ver "Sesiones y FCM").

### Sesiones y FCM

Cada registro de `user_devices` guarda la sesion con la que se registro el token por ultima vez (Prompt 39). Al revocar una sesion se borran sus dispositivos, asi ningun push sale hacia ese dispositivo despues del logout aunque la app no haya podido llamar `DELETE /workspace/devices` (sin red, app desinstalada, sesion revocada desde otro dispositivo).

**Relacion**:
- `user_devices.session_id`: uuid **nullable**, FK a `auth_sessions(id)` `ON DELETE CASCADE`, indice `IDX_user_devices_session_id`. Existe en Neon (ver "Esquema de `user_devices.session_id`").
- `POST /workspace/devices` **exige un Access Token de sesion** y guarda su `sid` (del token verificado; el cliente no envia `sessionId` y un campo extra en el body responde 400). Desde el Prompt 41 no se crean registros sin sesion.
- Un token tiene un unico registro y queda asociado a la ultima sesion que lo registro: otra sesion del mismo usuario u otro usuario lo reasignan (usuario y sesion) en la misma sentencia.
- `ON DELETE CASCADE` y no `SET NULL`: borrar una sesion (la limpieza de sesiones vencidas al iniciar sesion, o un borrado manual) borra sus dispositivos en lugar de convertirlos en registros sin sesion.

**Limpieza al revocar** (misma transaccion que la revocacion; solo los dispositivos de las sesiones que esa operacion revoca):

| Operacion | Dispositivos borrados |
| --- | --- |
| `POST /auth/logout` | los de la sesion revocada (la del Access Token, o la del `refreshToken` cuando corresponde; ver ese endpoint) |
| `POST /auth/logout-all` | los de todas las sesiones revocadas del usuario |
| `DELETE /auth/sessions/:sessionId` | los de esa sesion |
| `PATCH /auth/users/:id/password` | los de todas las sesiones revocadas del usuario `:id`, en la transaccion del cambio de contraseña |
| `POST /me/password` | los de todas las sesiones revocadas del usuario autenticado (incluida la actual), en la transaccion del cambio de contraseña |

- Nunca se borran dispositivos de otras sesiones, de otros usuarios ni registros historicos sin sesion (`session_id NULL`). Si la operacion no revoca nada (repetida, credenciales que no identifican una sesion propia), no borra nada.
- Las sesiones **vencidas** no se revocan: sus dispositivos quedan en la tabla sin recibir push (ver "Envio") y se borran cuando la sesion se elimina en la limpieza del login (`ON DELETE CASCADE`), cuando el dispositivo se vuelve a registrar con otra sesion o con `DELETE /workspace/devices`.

**Registro y revocacion concurrentes**: un dispositivo nunca queda asociado a una sesion revocada despues de que la revocacion termina.
- `POST /workspace/devices` bloquea la fila de la sesion (`SELECT ... FOR SHARE`, solo si sigue vigente y es del usuario) en la misma sentencia que el `INSERT ... ON CONFLICT`. La revocacion hace `UPDATE auth_sessions` (lock incompatible con `FOR SHARE`) y despues, en **otra sentencia** de la misma transaccion, `DELETE FROM user_devices WHERE session_id = ANY(<revocadas>)`.
- Si el registro llega primero, la revocacion espera a que confirme; su `DELETE` toma un snapshot nuevo (READ COMMITTED) y ve el registro, asi que lo borra. Por eso son dos sentencias: un `DELETE` en la misma sentencia que el `UPDATE` (un CTE) usaria el snapshot anterior a la espera y dejaria el registro vivo.
- Si la revocacion llega primero, el registro espera a que confirme, re-evalua la sesion, la encuentra revocada y no escribe nada: responde **401 `Token not valid`** (mismo cuerpo que un Access Token de una sesion revocada). Esto cubre el caso en que la sesion se revoca despues de que `JwtStrategy` valido la request; no depende de una comprobacion previa de `revoked_at`.
- Reasignacion de un token mientras se revoca la sesion anterior: el `DELETE` filtra por `session_id`; si el registro ya paso a otra sesion, no se borra.
- Orden de locks: primero la fila de la sesion y despues filas de `user_devices`, igual en registro y revocacion, por lo que no hay ciclos (deadlocks) entre ellos. El registro solo retiene `FOR SHARE` sobre una fila durante su propia sentencia; los registros concurrentes de la misma sesion no se bloquean entre si.

**Envio**: solo se usan dispositivos **asociados a una sesion vigente** (no revocada, ni vencida por inactividad o limite absoluto). Se resuelve en la misma consulta de destinatarios (`INNER JOIN auth_sessions` por clave primaria), sin consultas por token. Quedan fuera los registros historicos sin sesion (`session_id NULL`) y los de sesiones revocadas o vencidas, aunque sigan en la tabla. Aplica a las push automaticas de Discussions y a `POST /workspace/notifications/test`. El actor sigue excluido y la Membership `ACTIVE` sigue siendo obligatoria. El payload FCM y el texto visible no cambiaron.

**Registros historicos sin sesion (`session_id NULL`)**:
- Son los registrados con JWT antiguos antes del Prompt 41. En Neon queda **uno** (al 01/12/2026, verificado en solo lectura): el registro `9c38236b…` de la cuenta `acc94418…`, `ANDROID`, ultimo registro el 06/09/2026. Los otros dos registros de Neon ya estan asociados a sesiones `ANDROID` activas.
- **No reciben push** (ni automaticas ni de prueba) y no se crean registros nuevos sin sesion.
- **No se borran automaticamente**: ni al revocar sesiones, ni al cambiar la contraseña, ni al desplegar este cambio. El registro `9c38236b…` **no fue modificado ni eliminado**.
- El dueño puede desregistrarlo con `DELETE /workspace/devices` usando un Access Token de sesion. Si la app vuelve a registrar ese mismo token FCM con una sesion, el mismo registro pasa a esa sesion (mismo `id`).
- Su limpieza fisica queda pendiente de una operacion controlada y autorizada (por ejemplo `DELETE FROM user_devices WHERE session_id IS NULL`, revisando antes las filas). No se ejecuto.

### Esquema de `user_devices.session_id`

**Aplicado en Neon** (verificado en solo lectura el 01/12/2026, Prompt 41): columna `session_id uuid NULL`, FK `FK_259e90b536c46460cdee0986119` (`session_id` -> `auth_sessions(id)` `ON DELETE CASCADE`) e indice `IDX_user_devices_session_id`. Lo aplico `synchronize: true` al arrancar el backend de desarrollo con la version del Prompt 39. DDL equivalente:

```sql
ALTER TABLE "user_devices" ADD "session_id" uuid;
CREATE INDEX "IDX_user_devices_session_id" ON "user_devices" ("session_id");
ALTER TABLE "user_devices" ADD CONSTRAINT "FK_259e90b536c46460cdee0986119" FOREIGN KEY ("session_id") REFERENCES "auth_sessions"("id") ON DELETE CASCADE ON UPDATE NO ACTION;
```

- El Prompt 41 **no cambia el esquema**: sincronizar una base aislada con las entidades de `main` y luego con las de la rama no genera sentencias en ninguna direccion.
- **Vuelta atras**: si arranca contra la misma base una version anterior al Prompt 39, `synchronize` **elimina** la FK, el indice y la columna `session_id`. Una version anterior al Prompt 41 (pero con el Prompt 39) no cambia el esquema, pero vuelve a aceptar JWT antiguos y a enviar push a los registros sin sesion.

### Rate limiting de autenticacion

Implementado con `@nestjs/throttler`, solo en las rutas publicas de autenticacion (incluida la recuperacion de contraseña) y en `POST /me/password` (no hay limite global). Los valores estan centralizados en `src/config/auth-rate-limit.config.ts`.

| Scope | Rutas | Por IP (rafaga) | Por IP (sostenido) | Por identidad (email normalizado o usuario) |
| --- | --- | --- | --- | --- |
| `login` | `POST /auth/session/login` | 20 / 1 min | 100 / 15 min | 10 / 15 min |
| `signup` | `POST /auth/register` | 10 / 1 min | 30 / 1 h | no aplica |
| `refresh` | `POST /auth/refresh`, `POST /auth/logout` (cupo compartido) | 60 / 1 min | 600 / 15 min | no aplica |
| `password-change` | `POST /me/password` | 10 / 1 min | 30 / 15 min | 5 / 15 min por usuario autenticado |
| `password-recovery-request` | `POST /auth/password-recovery/request` | 5 / 1 min | 20 / 1 h | 5 / 1 h por email normalizado |
| `password-recovery-reset` | `POST /auth/password-recovery/reset` | 10 / 1 min | 50 / 15 min | 10 / 15 min por email normalizado |

- `POST /auth/login` (retirado, 410) no tiene rate limiting: no autentica ni consulta la base. Los valores de los limites no cambiaron en el Prompt 41; solo se quitaron las rutas retiradas.
- Se cuentan todas las requests a esas rutas: exitosas, fallidas y con body invalido (el limite se evalua antes de validar el body).
- Al superar un limite la ruta queda bloqueada para esa IP o email durante la ventana del limite superado (1 min, 15 min o 1 h) y responde 429 en el formato comun, con `message: "Too many attempts, please try again later"` y header `Retry-After` (segundos). Las respuestas exitosas no cambian ni agregan headers.
- CORS (Prompt 55): `Retry-After` se incluye en `Access-Control-Expose-Headers` para los origenes permitidos (`ALLOWED_CORS_ORIGINS` en `src/config/cors.config.ts`), asi que un cliente Web (Flutter Web) puede leerlo; antes el navegador lo ocultaba aunque el backend lo enviara. La lista expuesta es `Content-Type, Authorization, Accept, Retry-After` (se agrego solo `Retry-After`). No cambiaron los origenes permitidos, los metodos, los headers permitidos, las credenciales (`Access-Control-Allow-Credentials: true`), el preflight (204), los limites ni los codigos HTTP. Las apps moviles no usan CORS: ya podian leerlo.
  - Un origen que no esta en la lista no recibe ningun header CORS (el navegador bloquea la respuesta) y la request responde 500 `Internal server error` sin llegar al endpoint ni consumir el rate limiting. Ese comportamiento es anterior y no cambio.
- Por IP: cambiar el email no evade el limite. IPv6 se agrupa por /64; IPv4 mapeado (`::ffff:a.b.c.d`) cuenta como IPv4.
- `refresh`: solo por IP. El Refresh Token tiene 256 bits y no se puede adivinar; el limite frena el abuso de carga. Un cliente renueva una vez cada 15 minutos, asi que el cupo deja margen para muchas pestañas o dispositivos detras de una misma IP. Detras de un proxy sin `TRUST_PROXY` todos los clientes comparten el cupo: configurarlo antes de activar el flujo nuevo.
- `password-change` (Prompt 47): la ruta es autenticada, asi que el limite se evalua **despues** de validar el Access Token: sin token valido responde 401 y no consume cupo. La identidad es el usuario del Access Token (no un email del body), de modo que cambiar de IP o de sesion no da mas intentos sobre la misma cuenta, y solo quien ya tiene una sesion de esa cuenta puede consumir su cupo. Se cuentan todas las requests autenticadas a la ruta (exitosas, con contraseña actual incorrecta y con body invalido). Un cambio exitoso revoca la sesion, asi que 5 intentos cada 15 minutos sobran para el uso legitimo. Los valores de `login`, `signup` y `refresh` no cambiaron.
- `password-recovery-request` y `password-recovery-reset` (Prompt 49): por IP frenan el envio masivo de emails (Brevo) y la prueba de codigos contra muchas cuentas; por email (exista o no la cuenta, con la misma respuesta) frenan el acoso o la fuerza bruta distribuida contra una. Estos limites estan en memoria; los que deben sobrevivir a un reinicio estan en la base: cupos de codigos por cuenta (60 s entre codigos, 5 por hora, 10 por 24 h, que se aplican en silencio) y 5 intentos por codigo emitido. Ver "Recuperacion de contraseña". Los valores de los demas scopes no cambiaron.
- Por email (login y recuperacion de contraseña): frena ataques distribuidos contra una misma cuenta. Si el body no trae un email utilizable se cuenta por IP. Contrapartida conocida: quien conozca un email puede agotar el cupo de esa cuenta y demorar su login legitimo hasta 15 minutos (no hay bloqueo permanente).
- Los contadores se guardan hasheados (sin emails ni IPs en claro) en la memoria del proceso.

**IP del cliente y proxies (`TRUST_PROXY`)**:
- Por defecto no se confia en ningun proxy: `req.ip` es la direccion del socket y `X-Forwarded-For` se ignora, asi que no se puede falsificar.
- Detras de un proxy (Render, dev tunnel) sin `TRUST_PROXY`, todos los clientes llegan con la IP del proxy y **comparten el cupo por IP**. El backend lo advierte una vez en el log (`TRUST_PROXY is not set`) cuando recibe requests con `X-Forwarded-For`.
- `TRUST_PROXY=<N>` (1 a 10): se confia en los `N` proxies mas cercanos; Express toma la direccion `N` posiciones desde la derecha de `X-Forwarded-For`, de modo que lo que el cliente agregue a la izquierda no cambia su IP. Segun reportes de la comunidad de Render, su proxy agrega su IP al final del header sin limpiar lo que manda el cliente, y Render no documenta cuantos saltos hay: probar con `1` y verificarlo con el procedimiento de abajo antes de darlo por bueno. El backend no se configura solo para Render ni registra la IP resuelta de cada request.
- `TRUST_PROXY=loopback` (o una lista de `loopback`, `linklocal`, `uniquelocal`, IPs o CIDRs): se confia solo en proxies con esas direcciones; por ejemplo el dev tunnel local, que se conecta desde `::1`.
- `TRUST_PROXY=true` se rechaza (con advertencia en el log): haria que Express use la entrada mas a la izquierda, que controla el cliente.
- Al arrancar con un valor valido el log muestra `trust proxy = <valor>`; un valor invalido se ignora con advertencia y el backend sigue sin confiar en proxies.

**Como verificar `TRUST_PROXY` en un entorno con proxy** (sin endpoints nuevos ni pruebas de carga; usar dos redes distintas, por ejemplo Wi-Fi y datos moviles, y emails inexistentes):
1. Sin `TRUST_PROXY`: si despues del primer login o registro el log muestra `TRUST_PROXY is not set`, hay un proxy delante y todos los clientes comparten el cupo por IP.
2. Con el valor a probar (por ejemplo `TRUST_PROXY=1`): desde la red A enviar 21 `POST /auth/session/login` con emails inexistentes **distintos** en menos de 1 minuto. El 21.o debe responder 429 (limite por IP).
3. Enseguida, desde la red B, un `POST /auth/session/login`: debe responder 401 (o 201 con credenciales validas), no 429. Si responde 429, el backend sigue viendo la IP del proxy: el valor es demasiado bajo.
4. Desde la red A, todavia bloqueada, repetir con otro email inexistente y el header `X-Forwarded-For: 203.0.113.7`: debe seguir respondiendo 429. Si responde 401, el cliente puede elegir su IP: el valor es demasiado alto y hay que bajarlo.
5. El bloqueo de la red A dura 1 minuto; la prueba consume 21 de las 100 requests por IP del limite de 15 minutos.

**Limitaciones del almacenamiento en memoria**:
- Los contadores se pierden al reiniciar el proceso (deploy, reinicio del modo watch).
- Con varias instancias cada una cuenta por separado: el limite efectivo se multiplica por la cantidad de instancias y un cliente balanceado entre ellas obtiene mas intentos. Para un limite global haria falta un storage compartido (por ejemplo Redis), que hoy no existe.
- Correr la coleccion Postman completa varias veces seguidas desde la misma IP puede alcanzar el limite `signup` (6 altas por corrida, incluido el duplicado y el usuario descartable de "Me Profile & Password"), el cupo por IP de `password-change` (cada corrida de la carpeta "Me Profile & Password" usa 5 de los 10 por minuto y 30 cada 15 minutos: repetirla en menos de 1 minuto hace que el cambio de contraseña responda 429) o el limite por email de `login` del usuario principal (6 logins por corrida, 9 si se ejecuta el flujo `[MANUAL]` de "Password Recovery": dos corridas completas en menos de 15 minutos superan los 10). La carpeta "Password Recovery" usa 4 de las 5 solicitudes por minuto por IP de `password-recovery-request` (repetirla antes de 1 minuto responde 429) y 1 de las 5 por hora del limite por email de `{{email}}`. La carpeta final "Auth Rate Limiting (run last)" agota a proposito los limites `password-recovery-request` (con un email inexistente dedicado), `password-change` (con el usuario descartable de "Me Profile & Password" y una contraseña actual incorrecta), `login` (con un email inexistente dedicado) y `signup` (con bodies invalidos, sin crear usuarios): ejecutarla al final o por separado.

## Recuperacion de contraseña (/auth/password-recovery)

Recuperacion de una cuenta cuya contraseña se olvido, con un **codigo de 6 digitos enviado por email** (Brevo). Funciona sin sesion y sin organization. Dos pasos:
1. `POST /auth/password-recovery/request` con el email: si la cuenta existe y esta activa, llega un codigo por email.
2. `POST /auth/password-recovery/reset` con el email, el codigo y la contraseña nueva: cambia la contraseña y **cierra todas las sesiones**. No inicia sesion: el cliente vuelve al login.

Los valores estan centralizados en `src/config/password-recovery.config.ts` (codigos y cupos por cuenta) y `src/config/auth-rate-limit.config.ts` (limites por IP y por email).

**Codigos**:
- 6 digitos numericos generados con CSPRNG (`crypto.randomInt`), incluidos ceros a la izquierda.
- Vencen a los **10 minutos** de emitidos (`expires_at`). Son de **un solo uso**.
- **5 codigos incorrectos** bloquean el codigo emitido (`LOCKED`): ni el correcto sirve despues. Hay que pedir otro.
- **Un solo codigo utilizable por cuenta**: emitir uno nuevo invalida el anterior (`SUPERSEDED`; `EXPIRED` si ya habia vencido). Lo garantiza un indice unico parcial (`uq_password_recovery_codes_pending_user`: como maximo un `PENDING` por usuario).
- Almacenamiento: solo un HMAC-SHA256 del codigo ligado al id de la fila y al usuario. La clave se deriva (HKDF-SHA256, contexto `teamflow/password-recovery-code/v1`) de `SECURITY_VERIFICATION_SECRET`: no hay variables de entorno nuevas y la clave es distinta de la de los codigos de "Security Verifications". Los dos tipos de codigo viven en tablas distintas y **no son intercambiables**. El codigo nunca se guarda en claro, nunca se devuelve en una respuesta y nunca se registra en logs. La comparacion es en tiempo constante.
- No se guardan el email, la IP ni el User-Agent.

**Estados** (`password_recovery_codes.status`):

| Status | Significado | Sirve para el reset |
| --- | --- | --- |
| `SENDING` | emitido, el email se esta enviando. Si el proceso se corta en este estado, queda asi hasta que un codigo nuevo de la cuenta lo reemplace (`SUPERSEDED`) o la limpieza de 30 dias lo elimine | No |
| `PENDING` | Brevo acepto el email | Si, hasta `expires_at` |
| `CONSUMED` | se uso para cambiar la contraseña | No |
| `SUPERSEDED` | reemplazado por un codigo mas reciente, o invalidado por un reset exitoso | No |
| `EXPIRED` | vencio sin usarse (se marca de forma perezosa) | No |
| `LOCKED` | 5 codigos incorrectos | No |
| `DELIVERY_FAILED` | el envio fallo o su resultado es incierto | No |

### POST /auth/password-recovery/request
- Auth: **Publico**. Rate limiting `password-recovery-request` (por IP y por email; ver "Rate limiting de autenticacion"), mas cupos por cuenta persistidos (abajo).
- Body:
```json
{
  "email": "usuario@ejemplo.com"
}
```
- Validacion: `email` string con formato de email, de hasta 320 caracteres, normalizado igual que el login (espacios exteriores y minusculas). Propiedades extra responden 400.
- Respuesta **202**, siempre la misma, exista o no la cuenta, este activa o no, se envie o no el email:
```json
{
  "ok": true,
  "message": "If the email belongs to an active account, a recovery code will be sent to it"
}
```
- **Procesamiento despues de responder**: la respuesta sale antes de buscar la cuenta. El trabajo continua en el mismo proceso como una **promesa en memoria** (`PasswordRecoveryService.requestRecovery`), no en una cola persistente: si el proceso muere, ese trabajo se pierde (ver "Interrupciones y reinicios"). Toda falla de la promesa se captura y se registra; no quedan promesas rechazadas sin manejo. Pasos:
  1. Busca la cuenta por email normalizado. Inexistente o inactiva: no hace nada (no crea cuentas, sesiones ni codigos).
  2. Toma un advisory lock de PostgreSQL de la cuenta (serializa solicitudes simultaneas, tambien entre instancias) y evalua los cupos por cuenta. Si se superan, **descarta la solicitud en silencio** (la respuesta ya fue la misma) y registra en el log `Password recovery request ignored: per-account limit reached`, sin email ni codigo.
  3. En la misma transaccion: registra el codigo nuevo en `SENDING` (todavia no sirve) y marca `SUPERSEDED` cualquier codigo anterior de la cuenta que siga en `SENDING` (un envio en curso en otra instancia, una respuesta tardia de Brevo o un proceso que murio). El `PENDING` anterior **no** se toca todavia.
  4. Envia el email con Brevo, **fuera de transaccion** (no retiene conexiones ni locks mientras Brevo responde, hasta 10 s).
  5. Si Brevo acepto el envio: en una transaccion corta con el mismo advisory lock, **solo si el codigo sigue en `SENDING`**, invalida el `PENDING` anterior y activa el nuevo (`PENDING`). Si mientras tanto un codigo mas nuevo o un reset lo reemplazaron, no cambia nada: una respuesta tardia nunca reactiva un codigo reemplazado ni invalida al vigente. Si el envio fallo: el codigo pasa a `DELIVERY_FAILED` y nunca se activa; **el codigo anterior, si lo habia, sigue valido**. El log registra `Password recovery email could not be delivered: the code was invalidated` (MailService registra el status del proveedor, nunca destinatario ni contenido).
- Dos solicitudes simultaneas del mismo email en el mismo proceso: la segunda se descarta mientras la primera esta en curso. Entre instancias, el advisory lock y el cooldown hacen que solo una emita. El proceso acepta como maximo 50 solicitudes en curso; por encima las descarta (log `Password recovery request discarded: too many requests in progress`). Durante el apagado ordenado tambien se descartan (log `Password recovery request discarded: the application is shutting down`).
- **El cliente puede recibir 202 y no recibir ningun email**: cuenta inexistente o inactiva, cupos por cuenta, mas de 50 solicitudes en curso, apagado en curso, falla de Brevo o de la base, o un corte del proceso. Es intencional: la respuesta no puede depender de esos casos sin revelar la cuenta.
- Errores:
  - 400 validacion (`message` es un array): email ausente, con formato invalido, demasiado largo o propiedades extra. Depende solo del body, no de la cuenta.
  - 429 `Too many attempts, please try again later` con `Retry-After` (limites por IP o por email; mismo comportamiento para emails existentes e inexistentes).
  - Una falla de la base o de Brevo **no** cambia la respuesta (ya se respondio 202): queda en el log del servidor.

**Cupos por cuenta** (en la base, sobreviven a reinicios y se comparten entre instancias). Cuentan todos los codigos emitidos para la cuenta, incluidos los `DELIVERY_FAILED` (el email pudo haber salido) y los que siguen enviandose:
- **60 segundos** entre dos codigos (cooldown).
- **5 codigos por hora** y **10 por 24 horas**.
- Superarlos no responde 429 (revelaria que la cuenta existe): la solicitud se descarta en silencio. Junto con el limite por email en memoria, una cuenta no puede recibir mas de 5 emails por hora aunque el atacante rote IPs.
- Limpieza: al emitir un codigo se eliminan hasta 100 filas de esa cuenta con mas de 30 dias, de cualquier status (a esa edad un `PENDING` esta vencido y un `SENDING` es de un envio interrumpido).

**Email** (en español; asunto `TeamFlow: código para recuperar tu contraseña`): nombre TeamFlow, saludo con el `fullName`, el codigo, que vence en 10 minutos y es de un solo uso, que no se comparta y que, si no se solicito la recuperacion, se ignore el mensaje (la contraseña no cambia sin el codigo). El codigo no va en el asunto. No incluye enlaces, contraseñas, tokens ni datos de organizaciones.

**Resultado incierto del envio**: si Brevo no responde (timeout de 10 s de `MailService` o error de red) el envio se trata como fallido y el codigo queda `DELIVERY_FAILED`. Si aun asi el email llego, ese codigo responde `Invalid or expired recovery code`: el usuario pide otro (despues del cooldown de 60 s). Nunca queda activo un codigo cuyo envio no se confirmo. No hay reintentos automaticos (podrian duplicar emails).

**Interrupciones y reinicios** (verificado con procesos reales que se cortan con SIGKILL y se vuelven a levantar sobre la misma base, `test/password-recovery-restart.e2e-spec.ts`). Un corte abrupto (crash, SIGKILL, falta de memoria, reinicio del watcher en Windows) o la perdida de la conexion con PostgreSQL deshacen la transaccion abierta en ese momento:

| Momento del corte | Queda persistido | Email | Como se recupera el usuario |
| --- | --- | --- | --- |
| Antes de crear el codigo | nada | no sale | puede pedir otro **de inmediato** (no corre el cooldown) |
| Con el codigo en `SENDING`, antes de que Brevo lo reciba | `SENDING` (no sirve) | no sale | despues de 60 s pide otro; el nuevo reemplaza al `SENDING` |
| Brevo acepto el email pero el proceso no llego a saberlo | `SENDING` (no sirve) | **llega, con un codigo que no funciona** (400 generico) | despues de 60 s pide otro |
| Durante la transaccion de activacion | se deshace: el `PENDING` anterior sigue valido y el nuevo queda `SENDING` | llega el nuevo, que no funciona | usa el codigo anterior, si lo tenia, o pide otro despues de 60 s |
| Despues de activar | `PENDING` | llega y funciona | nada que hacer: el codigo sobrevive al reinicio |

- Ningun corte deja un codigo utilizable que no se haya entregado, ni dos codigos validos, ni bloquea la cuenta: como maximo cuenta para el cooldown de 60 s y para los cupos por hora y por dia.
- Los limites en memoria (IP y email) se pierden en el reinicio; los cupos por cuenta y los intentos por codigo no.
- **Apagado ordenado**: `main.ts` habilita `app.enableShutdownHooks()`. Ante SIGTERM o SIGINT (por ejemplo, un deploy en Render) el servicio deja de aceptar solicitudes nuevas y espera las que estan en curso, **como maximo 15 segundos** (`PASSWORD_RECOVERY_SHUTDOWN_DRAIN_MS`), antes de que TypeORM cierre la conexion. Un envio que no termina en ese plazo queda como en un corte abrupto y el log registra `Shutting down with N password recovery request(s) still in progress`. **Antes de este cambio el proceso terminaba en el acto ante esas señales y cortaba los envios en curso.** En Windows el reinicio de `nest start --watch` mata el proceso sin señal: equivale a un corte abrupto.
- **Base de datos sin respuesta**: el pool de `pg` no tiene timeout de conexion ni de consulta (configuracion existente, sin cambios). Si PostgreSQL deja de responder sin cerrar la conexion, la solicitud queda esperando hasta que el sistema operativo o el keepalive TCP la corten; mientras tanto ese email no se procesa de nuevo en el mismo proceso. Riesgo teorico, no reproducido.

### POST /auth/password-recovery/reset
- Auth: **Publico**. Rate limiting `password-recovery-reset` (por IP y por email).
- Body:
```json
{
  "email": "usuario@ejemplo.com",
  "code": "123456",
  "newPassword": "NuevaClave1"
}
```
- Validacion (400, antes de tocar la base; no consume intentos):
  - `email`: igual que en la solicitud.
  - `code`: string de exactamente 6 digitos (`code must be a string of exactly 6 digits`).
  - `newPassword`: **las mismas reglas que `POST /auth/register`, `PATCH /auth/users/:id/password` y `POST /me/password`** (decorador compartido `IsAccountPassword`): 6 a 50 caracteres, con mayuscula, minuscula y numero o simbolo.
  - Propiedades extra (`userId`, `token`, ...) responden 400.
- Proceso:
  1. Busca la cuenta por email normalizado y calcula el hash bcrypt de `newPassword`. Ambos pasos ocurren siempre, exista o no la cuenta.
  2. En **una transaccion PostgreSQL**: bloquea el codigo `PENDING` de la cuenta (`SELECT ... FOR UPDATE`), lee el reloj despues de obtener el lock y compara el codigo. Si no hay codigo, vencio o no coincide, registra el intento (`failed_attempts + 1`; `LOCKED` en el quinto; `EXPIRED` si vencio), confirma y responde 400. Sin cuenta o sin codigo ejecuta la misma sentencia sobre un id inexistente: todos los rechazos hacen las mismas consultas.
  3. Codigo correcto: bloquea la fila del usuario. Si la cuenta esta inactiva, 400 generico. Si `newPassword` es la contraseña vigente (comparada con bcrypt, que solo usa los primeros 72 bytes), 400 `New password must be different from the current password` **sin consumir el codigo ni sumar un intento**: se puede reintentar con otra contraseña.
  4. En la misma transaccion: reemplaza el hash, marca el codigo `CONSUMED`, invalida cualquier otro codigo abierto de la cuenta (`PENDING` o `SENDING` -> `SUPERSEDED`) y revoca **todas** las sesiones activas del usuario con `AuthSessionsService.revokeAllForUser` (`revoked_reason = PASSWORD_CHANGED`, igual que `POST /me/password` y `PATCH /auth/users/:id/password`), borrando los dispositivos FCM de esas sesiones. Si algo falla, **no cambia nada**.
- Respuesta 200:
```json
{
  "ok": true,
  "message": "Password reset successfully. Sign in with the new password"
}
```
  - **No emite tokens ni crea sesiones** y no devuelve hashes, ids ni la cantidad de sesiones revocadas.
- Despues de un reset exitoso:
  - Ningun Access Token anterior autoriza (401 `Token not valid` desde la siguiente request) y ningun Refresh Token renueva (`POST /auth/refresh` responde 401).
  - Se borraron los dispositivos FCM de las sesiones revocadas; los registros historicos sin sesion (`session_id NULL`) no se borran, pero no reciben push (ver "Sesiones y FCM").
  - El login con la contraseña anterior responde 401 `Credentials are not valid`; con la nueva, 201.
  - El codigo usado y cualquier otro emitido antes ya no sirven.
  - No cambia nada de otros usuarios, ni organizaciones, membresias o invitaciones.
- Errores:
  - 400 validacion (`message` es un array).
  - 400 `Invalid or expired recovery code`: **unico rechazo** para email inexistente, cuenta inactiva, cuenta sin codigo, codigo incorrecto, vencido, ya usado, reemplazado, bloqueado o fallido. No informa intentos restantes ni si la cuenta existe.
  - 400 `New password must be different from the current password` (solo con el codigo correcto).
  - 429 `Too many attempts, please try again later` con `Retry-After`.
  - 500 `Internal server error`: falla de la base durante la transaccion (no queda nada persistido: contraseña, codigo, sesiones y dispositivos quedan como antes y el mismo codigo sigue sirviendo) o falta `SECURITY_VERIFICATION_SECRET` (el log registra `SECURITY_VERIFICATION_SECRET is not configured: password recovery is disabled`).
- Concurrencia:
  - **Dos resets simultaneos con el mismo codigo**: el lock de la fila del codigo los serializa; el primero lo consume y el segundo responde 400. Exactamente uno cambia la contraseña.
  - **Intentos incorrectos en paralelo**: tambien se serializan, asi que nunca se evaluan mas de 5 codigos incorrectos por codigo emitido.
  - **Codigo que vence mientras el reset espera el lock**: se rechaza (el reloj se lee despues de obtener el lock).
  - **Login simultaneo con la contraseña anterior**: igual que en `POST /me/password`. La sesion del login solo se inserta si la contraseña sigue siendo la que verifico (lee la fila del usuario `FOR SHARE`); si el reset ya la cambio, el login responde 401 sin crear sesion; si el login inserto antes, el reset la revoca junto con las demas.
  - **Refresh simultaneo**: si el refresh confirma antes, la revocacion alcanza la sesion rotada y sus credenciales nuevas dejan de servir; si confirma despues, responde 401.
  - **Cambio de contraseña autenticado simultaneo** (`POST /me/password`): ambos bloquean la fila del usuario. Si el reset llega primero, el cambio encuentra su sesion revocada y responde 401 sin cambiar nada; si el cambio llega primero, el reset se aplica despues. En los dos casos queda la contraseña del reset y ninguna sesion activa.
  - **Codigo nuevo mientras se usa el anterior**: el reset invalida tambien el codigo que se esta enviando, que ya no se activa aunque el email llegue.
  - Ninguna sesion creada con la contraseña anterior sobrevive a un reset exitoso.

**Enumeracion de cuentas**:
- La solicitud responde lo mismo (status, cuerpo y headers) y sin esperar ninguna consulta a la base ni a Brevo, exista o no la cuenta: no hay diferencia de contenido ni de tiempo atribuible a la cuenta. Los cupos por cuenta se aplican en silencio.
- El reset responde el mismo 400 para todos los rechazos y ejecuta las mismas consultas (y el mismo hash bcrypt) exista o no la cuenta. La comparacion con la contraseña vigente solo se informa con el codigo correcto, asi que no sirve para probar contraseñas.
- Los limites en memoria cuentan por email normalizado, exista o no la cuenta, y responden igual: un 429 (status, cuerpo y `Retry-After`) es el mismo para una cuenta real y para un email inexistente. Solo revela que ese email recibio varias solicitudes recientes, de quien sea. Contrapartida conocida: un tercero que conozca el email puede agotar su cupo (en memoria, 5 por hora) y los cupos por cuenta (en la base), demorando la recuperacion legitima hasta 1 hora (24 h si agota los 10 diarios) y causando hasta 10 emails por dia a esa cuenta.
- Limitacion conocida, **fuera del alcance de este cambio**: `POST /auth/register` responde 400 `Email is already registered` para un email existente, asi que la existencia de una cuenta ya puede averiguarse por esa ruta (limitada por IP con el scope `signup`). La recuperacion no agrega otra via.

**Configuracion**: usa la infraestructura de email existente (`MailService`, API HTTP de Brevo) y sus variables `BREVO_API_KEY`, `MAIL_FROM_EMAIL` (remitente verificado en Brevo) y `MAIL_FROM_NAME` (opcional, por defecto `TeamFlow`), mas `SECURITY_VERIFICATION_SECRET` para derivar la clave del HMAC. No hay variables nuevas. Sin Brevo configurado, la solicitud sigue respondiendo 202 pero ningun codigo se activa (`DELIVERY_FAILED`, con el error en el log).

**Esquema**: tabla nueva `password_recovery_codes` (columnas `id`, `user_id` FK `users(id)` `ON DELETE CASCADE`, `status`, `code_hash` `char(64)` con `select: false`, `failed_attempts`, `max_attempts`, `expires_at`, `consumed_at`, `invalidated_at`, `created_at`, `updated_at`), enum `password_recovery_code_status_enum` e indices `uq_password_recovery_codes_pending_user` (unico parcial, `status = 'PENDING'`) e `idx_password_recovery_codes_user_created`. Es un cambio **aditivo**: lo crea `synchronize: true` al arrancar con esta version (no hay migracion). Una version anterior no elimina la tabla. **No se aplico en Neon** durante el desarrollo (Prompt 49): se probo contra un PostgreSQL local aislado.

**Pruebas con Postman** (carpeta "Password Recovery", antes de "Auth Rate Limiting (run last)"):
- Automatico: validacion 400 de las dos rutas, 202 identico para un email inexistente y para la cuenta principal (`{{email}}`) y el mismo 400 `Invalid or expired recovery code` para un email inexistente y para un codigo incorrecto de la cuenta principal. Las solicitudes con emails inexistentes no envian nada; la de `{{email}}` **envia un email real** (igual que "Security Verifications").
- Postman nunca recibe el codigo. El reset exitoso es `[MANUAL]`: copiar el codigo del email en la variable de coleccion `passwordRecoveryCode` y ejecutar en orden solo los requests `[MANUAL]` (sin repetir las solicitudes ni el codigo incorrecto). Comprueban la respuesta sin tokens, el rechazo del Access Token y de la contraseña anteriores, el login con la nueva, y restauran `{{password}}` (con `POST /me/password`) y `{{token}}`. `passwordRecoveryCode` se borra apenas se usa y `passwordRecoveryNewPassword` al restaurar; nada se guarda en globals ni en el environment. Sin codigo, los `[MANUAL]` se saltean.
- "Password recovery request rate limit (429)" (carpeta final) agota el cupo de la solicitud con un email inexistente dedicado, sin enviar emails.

**Flujo esperado del frontend (Flutter, todavia no implementado)**:
1. **Pedir el codigo**: enlace "Olvide mi contraseña" en el login -> pantalla con el email (validacion local de formato; el backend normaliza igual que el login). `POST /auth/password-recovery/request`.
   - 202: pasar a la pantalla del codigo con un mensaje **generico**, por ejemplo "Si el email corresponde a una cuenta activa, te enviamos un codigo. Puede tardar unos minutos; revisa tambien la carpeta de spam." No afirmar que el email existe ni que el envio salio.
   - 400: mostrar el error de formato. 429: "Demasiados intentos, proba mas tarde" respetando `Retry-After`.
   - Error de red o 5xx: permitir reintentar; un reintento inmediato no duplica emails (cooldown de 60 s por cuenta).
2. **Pantalla del codigo y la contraseña nueva**: campo de 6 digitos (`^\d{6}$`, conservar ceros a la izquierda; enviar como string), contraseña nueva y confirmacion local, con las reglas de `POST /auth/register` (6 a 50 caracteres, mayuscula, minuscula y numero o simbolo). Mantener el email ingresado en el paso 1 (no volver a pedirlo). Indicar que el codigo vence a los 10 minutos.
3. **Reenviar**: boton habilitado recien 60 s despues de cada solicitud (contador visible). El reenvio llama de nuevo a `/request` y muestra el mismo mensaje generico. Un codigo nuevo reemplaza al anterior **recien cuando su email sale**: hasta entonces el anterior sigue sirviendo. Como maximo 5 codigos por hora y 10 por dia por cuenta: pasado eso el backend descarta en silencio; tras varios reenvios sin exito sugerir esperar y revisar spam. Un 429 se informa con `Retry-After`.
4. **Enviar el reset** (`POST /auth/password-recovery/reset`):
   - 200: borrar cualquier Access/Refresh Token guardado, mostrar "Contraseña actualizada. Inicia sesion con la nueva" y volver al login (con el email precargado). Todas las sesiones del usuario quedaron cerradas; no hay credenciales nuevas.
   - 400 `Invalid or expired recovery code`: "El codigo es incorrecto o vencio". Permitir reintentar (5 intentos por codigo; despues hace falta otro) y ofrecer "pedir otro codigo". No mostrar intentos restantes ni distinguir causas: el backend no las informa.
   - 400 `New password must be different from the current password`: error en el campo de la contraseña; **el codigo sigue sirviendo**.
   - 400 de validacion (`message` array): errores de formulario; el codigo no se consumio.
   - 429: respetar `Retry-After`.
   - 500 o error de red sin respuesta: **resultado incierto**. Intentar `POST /auth/session/login` con la contraseña nueva:
     - 201: el reset se aplico (seguir con esa sesion o cerrarla y volver al login).
     - 401: el reset **todavia** no se aplico, pero eso **no garantiza que el codigo anterior siga sirviendo**. Un error de red no cancela la request: puede seguir procesandose en el servidor y confirmar despues del login, consumiendo el codigo. Ademas, el codigo puede haber vencido (10 minutos), haber sido reemplazado por un reenvio o haberse bloqueado. Un 500 solo indica que esa transaccion no confirmo; no dice nada del estado posterior del codigo.
     - Despues de un 401: reintentar el reset **una vez** con el mismo codigo. 200 termina el flujo. 400 `Invalid or expired recovery code` no distingue causas (tambien lo recibe un codigo que la request original consumio), asi que volver a probar el login con la contraseña nueva; si responde 401, pedir otro codigo.
     - Cada login cuenta para el limite `login` (10 cada 15 minutos por email): no reintentar en bucle.
5. **Volver al login** desde cualquier paso sin efectos: abandonar el flujo no cambia nada (el codigo vence solo).
6. Demoras: el email puede tardar (Brevo) o no llegar nunca (ver los casos de 202 sin email). La app no puede saberlo: siempre ofrecer reenviar despues de 60 s y volver al login.

## Users

### GET /users/search
- Auth: Usuario autenticado
- Descripcion: Busca usuarios registrados de TeamFlow por `email` o `fullName` para poder invitarlos a una organization.
- Query params:
  - `q` (requerido): texto de busqueda, minimo 2 caracteres. Coincidencia parcial e insensible a mayusculas sobre `email` y `fullName`.
  - `limit` (opcional): default `10`, maximo `25`.
- Filtros aplicados por backend:
  - solo usuarios con `isActive = true`
  - excluye al propio usuario autenticado
  - orden por `fullName` ascendente
- Ejemplo: `GET /users/search?q=dar&limit=10`
- Respuesta:
```json
[
  {
    "id": "4c0d3f5a-4d0d-4b0b-9d2a-8a4d1f0b2c31",
    "email": "dario@teamflow.com",
    "fullName": "Dario Ramirez"
  }
]
```
- Notas:
  - Nunca retorna `password`, `roles`, `isActive` ni otros campos internos.
  - Si `q` tiene menos de 2 caracteres retorna 400.
  - No lista usuarios sin filtro: `q` es obligatorio.

## Onboarding / Contexto de Usuario

### GET /me/context
- Auth: Usuario autenticado
- Descripcion: Retorna contexto de onboarding del usuario autenticado para decidir flujo post-login.
- Incluye:
  - `user`: id, email, fullName
  - `organizations`: solo memberships `ACTIVE` con id, name, slug, role, joinedAt. Las memberships `SUSPENDED` y `LEFT` (abandono voluntario) no aparecen: una organization que el usuario abandono deja de poder seleccionarse como organization activa hasta que acepte una nueva invitacion. Una organization eliminada (`DELETE /organizations/:organizationId`) desaparece para todos sus ex-miembros, junto con sus invitaciones pendientes.
  - `pendingInvitations`: solo invitaciones pendientes validas dirigidas al usuario autenticado (`invitedUser`): `status = PENDING` y `expiresAt > now`. Las invitaciones aceptadas, rechazadas (`POST /organization-invitations/:token/reject`), canceladas o vencidas no aparecen.
  - Los nombres (`organizations[].name`, `pendingInvitations[].organizationName`) son los actuales: despues de `PATCH /organizations/:organizationId` la siguiente consulta ya trae el nombre nuevo.
  - `organizationCount`: cantidad de organizaciones activas
- Notas:
  - No retorna entidades TypeORM completas.
  - No usa ni persiste `activeOrganizationId`.
  - El backend permanece stateless respecto de la organizacion activa.
- Ejemplo:
```json
{
  "user": {
    "id": "f6c7f2b6-0c7d-4f47-b32d-cc6ef3e95ed0",
    "email": "usuario@email.com",
    "fullName": "Usuario"
  },
  "organizations": [
    {
      "id": "org-a",
      "name": "Empresa A",
      "slug": "empresa-a",
      "role": "OWNER",
      "joinedAt": "2026-08-19T20:00:00.000Z"
    }
  ],
  "pendingInvitations": [
    {
      "invitationId": "inv-1",
      "organizationId": "org-b",
      "organizationName": "Empresa B",
      "organizationSlug": "empresa-b",
      "role": "DEVELOPER",
      "expiresAt": "2026-08-26T20:00:00.000Z",
      "token": "token-en-desarrollo"
    }
  ],
  "organizationCount": 1
}
```

## Perfil propio (/me)

Recursos **globales** del usuario autenticado (sin `organizationId`), como `GET /me/context`. La identidad sale siempre del Access Token de sesion: ninguna de estas rutas recibe un `userId` (un `userId` en la query se ignora; en el body responde 400). No sirven para administrar a otros usuarios: eso sigue en las rutas de admin global de `/auth/users`.

### GET /me/profile
- Auth: Usuario autenticado (Access Token de sesion). Sin rate limiting propio.
- Respuesta 200:
```json
{
  "id": "4c0d3f5a-4d0d-4b0b-9d2a-8a4d1f0b2c31",
  "email": "usuario@ejemplo.com",
  "fullName": "Ana Pérez",
  "createdAt": "2026-08-19T20:00:00.000Z"
}
```
  - `createdAt`: alta de la cuenta (ISO-8601, UTC). Es el unico dato agregado al minimo `id`/`email`/`fullName`: sirve para mostrar "miembro desde" y no revela nada interno.
  - Se arma campo a campo: nunca incluye `password` ni su hash, tokens o hashes de tokens, `roles` globales, `isActive` (siempre `true` para quien puede llamar), `updated_at` ni columnas que se agreguen a `users` mas adelante. Las organizaciones e invitaciones del usuario estan en `GET /me/context`.
- Errores: 401 sin Access Token valido (incluidos JWT antiguos y sesiones revocadas o vencidas).

### PATCH /me/profile
- Auth: Usuario autenticado (Access Token de sesion). Sin rate limiting propio.
- Body:
```json
{
  "fullName": "Ana Pérez"
}
```
- Validacion:
  - Unico campo editable: `fullName`. Es opcional en el DTO, pero el body debe traer al menos un campo editable: `{}` o un body ausente responden 400 `At least one profile field must be provided`.
  - Si se envia `fullName`: string; se recortan los espacios exteriores (los interiores se conservan) y despues debe tener **1 a 100 caracteres** y ningun caracter de control (saltos de linea, tabulaciones, NUL). `null`, numeros, arrays, `""` o solo espacios responden 400. La columna es `text` sin limite y el registro solo exige 1 caracter: un nombre existente de mas de 100 caracteres se sigue devolviendo, pero no se puede guardar otro igual de largo.
  - Cualquier otra propiedad responde 400 (`property <campo> should not exist`) y no cambia nada: entre otras `id`, `email`, `password`, `roles`, `isActive`, `memberships`, `organizations`, `organizationId`, `userId`.
- Comportamiento:
  - Actualiza solo el usuario del Access Token (`fullName` y `updated_at`).
  - Si el nombre recortado es igual al actual responde 200 con el perfil sin escribir nada (`updated_at` no cambia).
  - **No revoca sesiones** ni toca dispositivos, organizaciones o membresias. El Access Token no contiene el nombre (solo `sub` y `sid`): no hace falta renovarlo. `GET /me/context`, `GET /auth/validate`, la respuesta del login y `GET /users/search` muestran el nombre nuevo desde la siguiente request.
- Respuesta 200: el perfil actualizado, con la misma forma que `GET /me/profile`.
- Errores: 400 (validacion: `message` es un array; o `At least one profile field must be provided`), 401.

### POST /me/password
- Auth: Usuario autenticado (Access Token de sesion; un JWT antiguo responde 401). Rate limiting `password-change` (por IP y por usuario autenticado; ver "Rate limiting de autenticacion").
- Body:
```json
{
  "currentPassword": "Passw0rd",
  "newPassword": "NuevaClave1"
}
```
- Validacion:
  - `currentPassword`: string de 1 a 128 caracteres. No se le aplica la politica de complejidad (debe aceptar cualquier contraseña vigente).
  - `newPassword`: **las mismas reglas que `POST /auth/register`** (y `PATCH /auth/users/:id/password`): 6 a 50 caracteres, con mayuscula, minuscula y numero o simbolo (`The password must have a Uppercase, lowercase letter and a number`). Las tres rutas comparten un unico decorador (`IsAccountPassword`).
  - Propiedades extra (`userId`, `email`, ...) responden 400.
- Proceso:
  1. Compara `currentPassword` con el hash vigente del usuario del Access Token (bcrypt, asincronico). Si no coincide responde 400 y no cambia nada.
  2. Rechaza una `newPassword` igual a la actual (400). Tambien se compara con bcrypt, porque bcrypt solo usa los primeros 72 bytes: dos textos que solo difieren despues del byte 72 son la misma clave.
  3. Calcula el hash nuevo (bcrypt, costo 10, asincronico) antes de abrir la transaccion.
  4. En **una transaccion PostgreSQL**: reemplaza el hash solo si sigue siendo el verificado en el paso 1 (compare-and-set sobre la fila del usuario, que queda bloqueada), comprueba que la sesion de la request siga vigente y revoca **todas** las sesiones activas del usuario, incluida la actual (`revoked_reason = PASSWORD_CHANGED`), borrando los dispositivos FCM de esas sesiones. La revocacion es la misma de `POST /auth/logout-all` y `PATCH /auth/users/:id/password` (`AuthSessionsService.revokeAllForUser`); no hay una implementacion paralela.
- Respuesta 200:
```json
{
  "ok": true,
  "message": "Password changed successfully. Sign in again with the new password",
  "revokedSessions": 2
}
```
  - `revokedSessions`: sesiones activas revocadas (al menos 1: la actual).
  - **No emite tokens ni crea otra sesion.** Nunca devuelve hashes.
- Despues de un cambio exitoso:
  - Ningun Refresh Token del usuario renueva (`POST /auth/refresh` responde 401) y ningun Access Token anterior autoriza: desde la siguiente request responden 401 `Token not valid`, aunque no hayan vencido.
  - Se borraron los dispositivos FCM de las sesiones revocadas. Los registros historicos sin sesion (`session_id NULL`) no se borran, pero no reciben push (ver "Sesiones y FCM").
  - El login con la contraseña anterior responde 401 `Credentials are not valid`; con la nueva, 201.
  - No cambia nada de otros usuarios, ni organizaciones, membresias o invitaciones.
- Errores:
  - 400 validacion (`message` es un array).
  - 400 `Current password is not valid`: la contraseña actual no coincide. **No es 401**, para que el cliente no lo interprete como sesion invalida. No cambia la contraseña ni las sesiones y no revela otro dato.
  - 400 `New password must be different from the current password`.
  - 401 sin Access Token valido, con un JWT antiguo, con una sesion revocada o vencida, o si la sesion de la request se revoco mientras se procesaba el cambio (por ejemplo, otro cambio de contraseña simultaneo que gano). En ese ultimo caso la transaccion se deshace: la contraseña no cambia por esta request.
  - 409 `The password was changed by another request. Sign in again`: la contraseña cambio entre la verificacion y la escritura y la sesion sigue vigente (no deberia ocurrir con los flujos actuales, porque todo cambio de contraseña revoca las sesiones; ver "Concurrencia"). No cambia nada.
  - 429 `Too many attempts, please try again later` con `Retry-After`.
  - 500 `Internal server error`: falla de la base durante la transaccion. **No queda nada persistido**: la contraseña, las sesiones y los dispositivos quedan como antes, y las credenciales del cliente siguen sirviendo. Se puede reintentar.
- Concurrencia:
  - Dos cambios simultaneos del mismo usuario: el segundo espera el lock de la fila del usuario, ya no encuentra el hash que verifico y, como el primero revoco su sesion, responde 401. Exactamente uno gana y solo su contraseña queda vigente.
  - Refresh simultaneo: la revocacion bloquea las filas de las sesiones. Si el refresh confirma antes, la revocacion alcanza la sesion rotada y las credenciales que emitio dejan de servir; si confirma despues, el refresh responde 401.
  - Logout simultaneo: termina con todas las sesiones revocadas (la del logout puede quedar con `revoked_reason = LOGOUT`) y la contraseña nueva vigente.
  - Login simultaneo con la contraseña anterior: la sesion del login se inserta solo si la contraseña sigue siendo la que verifico (lee la fila del usuario `FOR SHARE`). Si el cambio ya actualizo la fila, el login espera y responde 401 `Credentials are not valid` sin crear sesion; si el login inserto antes, el cambio espera y revoca tambien esa sesion. Una contraseña reemplazada nunca deja una sesion activa. Aplica tambien a `PATCH /auth/users/:id/password`.
  - Dispositivo registrado durante el cambio: igual que en las demas revocaciones (ver "Sesiones y FCM", registro y revocacion concurrentes).
- Seguridad:
  - Las contraseñas y los hashes no se registran en logs (los 5xx se registran sin parametros SQL, ver "Formato de errores") ni se devuelven.
  - Rate limiting `password-change`: frena la prueba de contraseñas actuales con un Access Token robado.
  - No se envian emails ni push por el cambio.
- **Comportamiento esperado del frontend**:
  - 200: borrar el Access Token y el Refresh Token guardados (no intentar `POST /auth/refresh`: responde 401; no hace falta `POST /auth/logout`: la sesion ya esta revocada), mostrar el `message` y llevar al login para entrar con la contraseña nueva. Las demas sesiones del usuario (otros dispositivos) reciben 401 en su siguiente request y su refresh falla: vuelven al login por el flujo normal de sesion vencida.
  - 400 `Current password is not valid` o `New password must be different...`: mostrar el error en el formulario; la sesion sigue valida.
  - 401: tratarlo como cualquier 401 de sesion (intentar refresh; si falla, login).
  - 409: mostrar el mensaje y llevar al login.
  - 429: mostrar el mensaje y respetar `Retry-After`.
  - 500 o error de red sin respuesta: la sesion sigue valida si la transaccion no confirmo. Ante un timeout sin respuesta, comprobar con `GET /me/profile`: 200 significa que el cambio no se aplico (se puede reintentar); 401 significa que la sesion ya no es valida, normalmente porque el cambio se aplico (ir al login).

## Workspace: catalogos tenant (Modules, Components, Tags)

Los tres catalogos viven bajo la misma base tenant:

`/organizations/:organizationId/workspace`

Regla de autorizacion comun a Modules, Components, Tags y a la relacion WorkModule <-> Component:

| Tipo de operacion | Autorizacion |
| ----------------- | ------------ |
| Lectura | Membership `ACTIVE` en `:organizationId`, con cualquier role (`OWNER`, `ADMIN`, `DEVELOPER`, `MEMBER`) |
| Administracion / escritura | Membership `ACTIVE` en `:organizationId` con role `OWNER` o `ADMIN` |

- La autorizacion se resuelve siempre contra el `:organizationId` de la ruta. **No depende del rol global `developer` del `User`**: un usuario sin rol global puede administrar los catalogos de una organization donde es `OWNER` o `ADMIN`, y un usuario con rol global `developer` no obtiene por eso ningun permiso tenant.
- `DEVELOPER` y `MEMBER` pueden leer, pero reciben 403 en cualquier operacion de administracion.
- Una Membership `SUSPENDED` recibe 403 en todos los endpoints de estas secciones, aunque su role sea `OWNER` o `ADMIN`.
- Todas las consultas se filtran por `organizationId`: dentro de una organization donde el usuario si tiene Membership, un id que pertenece a otra organization responde 404 (`... not found`) y nunca 200, para no revelar su existencia. Si el usuario no tiene Membership `ACTIVE` en la organization de la ruta, la respuesta es 403 y no se llega a buscar el recurso.

Orden de evaluacion de errores:

1. 401 si falta el JWT o no es valido.
2. 400 si `:organizationId` o los ids de la ruta no son UUID, o si el body no pasa la validacion global (`whitelist` + `forbidNonWhitelisted`).
3. 403 si el usuario no tiene Membership en esa organization (`User does not belong to this organization`) o su Membership no esta `ACTIVE` (`Membership is not active`).
4. 403 si la operacion es administrativa y el role no es `OWNER` ni `ADMIN` (`You do not have permission for this action in this organization`).
5. 404 si el recurso no existe dentro de esa organization.
6. 400 en conflictos de dominio (nombre duplicado, relacion ya existente).

## Modules

### GET /organizations/:organizationId/workspace/modules
- Auth: Membership ACTIVE
- Descripcion: Lista solo modules activas de la organization, con sus components asociados.

### GET /organizations/:organizationId/workspace/modules/all
- Auth: Membership ACTIVE
- Descripcion: Lista modules activas e inactivas de la organization.

### GET /organizations/:organizationId/workspace/modules/:id
- Auth: Membership ACTIVE
- Descripcion: Obtiene una module activa por id dentro de la organization.
- Errores: 404 si no existe, si esta inactiva o si pertenece a otra organization.

### GET /organizations/:organizationId/workspace/modules/all/:id
- Auth: Membership ACTIVE
- Descripcion: Obtiene una module por id incluyendo inactivas.
- Errores: 404 si no existe o si pertenece a otra organization.

### POST /organizations/:organizationId/workspace/modules
- Auth: Membership ACTIVE + OWNER/ADMIN
- Descripcion: Crea una module en la organization de la ruta. La organization se toma del path, nunca del body.
- Body:
```json
{
  "name": "Remoto",
  "description": "Modulo de asistencia remota"
}
```
- Errores:
  - 400 `name` vacio, mayor a 150 caracteres o ya usado en esa organization (comparacion case-insensitive)
  - 403 sin Membership `ACTIVE`, o con role `DEVELOPER` / `MEMBER`

### PATCH /organizations/:organizationId/workspace/modules/:id
- Auth: Membership ACTIVE + OWNER/ADMIN
- Descripcion: Actualiza `name` y/o `description` de una module de esa organization.
- Body:
```json
{
  "name": "Remoto V2",
  "description": "Descripcion actualizada"
}
```
- Errores:
  - 400 `name` duplicado dentro de la misma organization
  - 403 role insuficiente
  - 404 module inexistente en esa organization

### PATCH /organizations/:organizationId/workspace/modules/:id/active
- Auth: Membership ACTIVE + OWNER/ADMIN
- Descripcion: Activa o desactiva la module. No existe DELETE fisico de module.
- Body:
```json
{
  "active": false
}
```
- Errores: 403 role insuficiente; 404 module inexistente en esa organization.

## Components

### GET /organizations/:organizationId/workspace/components
- Auth: Membership ACTIVE
- Descripcion: Lista solo components activos de la organization, con sus modules asociadas.

### GET /organizations/:organizationId/workspace/components/all
- Auth: Membership ACTIVE
- Descripcion: Lista components activos e inactivos de la organization.

### GET /organizations/:organizationId/workspace/components/:id
- Auth: Membership ACTIVE
- Descripcion: Obtiene un component activo por id dentro de la organization.
- Errores: 404 si no existe, si esta inactivo o si pertenece a otra organization.

### GET /organizations/:organizationId/workspace/components/all/:id
- Auth: Membership ACTIVE
- Descripcion: Obtiene un component por id incluyendo inactivos.
- Errores: 404 si no existe o si pertenece a otra organization.

### POST /organizations/:organizationId/workspace/components
- Auth: Membership ACTIVE + OWNER/ADMIN
- Descripcion: Crea un component en la organization de la ruta.
- Body:
```json
{
  "name": "ST-456",
  "description": "Descripcion del component"
}
```
- Errores:
  - 400 `name` vacio, mayor a 150 caracteres o ya usado en esa organization (case-insensitive)
  - 403 sin Membership `ACTIVE`, o con role `DEVELOPER` / `MEMBER`

### PATCH /organizations/:organizationId/workspace/components/:id
- Auth: Membership ACTIVE + OWNER/ADMIN
- Descripcion: Actualiza `name` y/o `description` de un component de esa organization.
- Body:
```json
{
  "name": "ST-456-NEW",
  "description": "Descripcion actualizada"
}
```
- Errores:
  - 400 `name` duplicado dentro de la misma organization
  - 403 role insuficiente
  - 404 component inexistente en esa organization

### PATCH /organizations/:organizationId/workspace/components/:id/active
- Auth: Membership ACTIVE + OWNER/ADMIN
- Descripcion: Activa o desactiva el component. No existe DELETE fisico de component.
- Body:
```json
{
  "active": false
}
```
- Errores: 403 role insuficiente; 404 component inexistente en esa organization.

## Relations Module <-> Component

La relacion es administrable solo desde el lado WorkModule.

### POST /organizations/:organizationId/workspace/modules/:moduleId/components/:componentId
- Auth: Membership ACTIVE + OWNER/ADMIN
- Descripcion: Asocia un component a una module.
- Validacion cross-tenant: la module y el component se buscan por separado filtrando por `organizationId` de la ruta. Si alguno pertenece a otra organization, responde 404 (`Module not found` / `Component not found`). No es posible asociar una module de la organization A con un component de la organization B.
- Errores:
  - 400 la relacion ya existe (`Module and component relation already exists`)
  - 403 role insuficiente
  - 404 module o component inexistente en esa organization

### DELETE /organizations/:organizationId/workspace/modules/:moduleId/components/:componentId
- Auth: Membership ACTIVE + OWNER/ADMIN
- Descripcion: Elimina la asociacion entre module y component. No elimina ninguno de los dos recursos.
- Errores:
  - 403 role insuficiente
  - 404 module inexistente en esa organization, o relacion inexistente (`Module and component relation not found`)

### GET /organizations/:organizationId/workspace/modules/:moduleId/components
- Auth: Membership ACTIVE
- Descripcion: Lista components activos asociados a una module de esa organization.
- Errores: 404 module inexistente en esa organization.

### GET /organizations/:organizationId/workspace/components/:componentId/modules
- Auth: Membership ACTIVE
- Descripcion: Lista modules activas asociadas a un component de esa organization.
- Errores: 404 component inexistente en esa organization.

## Workspace: Discussions (reglas comunes)

Todas las rutas de Discussions, relaciones de contexto, asignaciones y DiscussionMessages viven bajo la base tenant:

`/organizations/:organizationId/workspace`

No existen rutas `/workspace/discussions...` sin `organizationId`.

Autorizacion (siempre contra la Membership del usuario en el `:organizationId` de la ruta; nunca contra el rol global `developer` del `User`):

| Operacion | Autorizacion |
| --------- | ------------ |
| Listar / ver discussions, marcar como leida, listar developers asignables | Membership `ACTIVE`, cualquier role |
| Crear discussion (incluye `moduleIds`/`componentIds`/`tagIds` iniciales) | Membership `ACTIVE`, cualquier role |
| Editar `title` / `type` (`PATCH .../discussions/:id`) | Membership `ACTIVE` y ser el creador de la discussion, o role `OWNER`/`ADMIN`/`DEVELOPER` |
| Reemplazar contexto en `PATCH .../discussions/:id` (`moduleIds`/`componentIds`/`tagIds`) | Membership `ACTIVE` con role `OWNER`/`ADMIN`/`DEVELOPER` (tambien para el creador) |
| Cambiar status | Membership `ACTIVE` con role `OWNER`/`ADMIN`/`DEVELOPER` |
| Asignaciones (agregar, reemplazar, quitar) | Membership `ACTIVE` con role `OWNER`/`ADMIN`/`DEVELOPER` |
| Relaciones Discussion <-> WorkModule / Component / Tag | Membership `ACTIVE` con role `OWNER`/`ADMIN`/`DEVELOPER` |
| Crear / listar DiscussionMessages (texto o archivo) | Membership `ACTIVE`, cualquier role |
| Editar / eliminar un DiscussionMessage | Membership `ACTIVE` y ser el autor del mensaje (ningun role, ni `OWNER`, puede editar/eliminar mensajes ajenos) |

- En este documento, "role de gestion de Discussions" significa `OWNER`, `ADMIN` o `DEVELOPER`. `MEMBER` puede participar (leer, crear discussions, escribir mensajes, editar `title`/`type` de sus propias discussions), pero recibe 403 `You do not have permission for this action in this organization` en status, asignaciones y relaciones.
- Membership `SUSPENDED`: todas las operaciones pasan por `requireActiveMembership`, por lo que responden 403 `Membership is not active`, aunque el role sea `OWNER` o `ADMIN` y aunque el usuario sea el creador de la discussion o el autor del mensaje.
- Sin Membership en la organization de la ruta: 403 `User does not belong to this organization`, sin llegar a buscar el recurso.

Aislamiento tenant / anti-IDOR:
- La discussion se busca siempre por `id` + `organizationId` de la ruta. Una discussion de otra organization responde 404 `Discussion not found`, igual que una inexistente.
- WorkModules, Components y Tags enviados en body (`moduleIds`, `componentIds`, `tagIds`, `moduleId`, `componentId`, `tagId`) se buscan por `id` + `organizationId`. Un id de otra organization responde 404 (`Module not found...`, `Component not found...`, `Tag not found...`), igual que uno inexistente. No se valida `isActive` de esos catalogos: una WorkModule/Component/Tag inactiva de la misma organization puede asociarse.
- Los DiscussionMessages se resuelven por `messageId` + `discussionId`, y la discussion se valida antes contra `organizationId`. Un mensaje de otra discussion u otra organization responde 404.
- Los developers asignables se resuelven por Membership en la organization de la ruta. Un usuario de otra organization responde 400 `Users not assignable as developers: ...`, igual que un usuario inexistente.
- Los filtros de listado (`moduleIds`, `componentIds`, `tagIds`, `createdBy`, `assignedDeveloperId`) siempre se aplican sobre discussions de la organization de la ruta; ids de otra organization simplemente no producen resultados.

Orden de evaluacion de errores:
1. 401 si falta el JWT, no es valido o el `User` esta inactivo.
2. 400 si `:organizationId` o los ids de la ruta no son UUID, si los query params no pasan sus pipes, o si el body no pasa la validacion global (`whitelist` + `forbidNonWhitelisted`).
3. 403 sin Membership o con Membership no `ACTIVE`.
4. 403 por role, en las operaciones que requieren role de gestion (status, asignaciones, relaciones). En `PATCH .../discussions/:id` y en editar/eliminar mensajes, el control de creador/autor se hace despues de encontrar el recurso (ver cada endpoint).
5. 404 si la discussion (o el mensaje, o el catalogo referenciado) no existe dentro de esa organization.
6. 400 en conflictos de dominio (relacion ya existente, contenido vacio, tipo de mensaje invalido).
7. 409 (al crear discussions o enviar mensajes) y 410 (solo al enviar mensajes) con un `Idempotency-Key` ya usado. Ver "Idempotencia de la creacion de discussions" e "Idempotencia del envio (Idempotency-Key)".

## Discussions

### POST /organizations/:organizationId/workspace/discussions
- Auth: Membership ACTIVE (cualquier role)
- Header opcional: `Idempotency-Key` (UUID v4). Ver "Idempotencia de la creacion de discussions".
- Descripcion: Crea una discussion con estado inicial NEW y createdBy tomado del token. Requiere initialMessageContent y crea el primer DiscussionMessage de tipo TEXT en la misma transaccion. El creador queda marcado como leido hasta `createdAt` de la discussion (ver "Read State / Unread").
- Body:
```json
{
  "type": "ERROR",
  "title": "Problema en el proceso de alta",
  "initialMessageContent": "Descripcion inicial del problema",
  "moduleIds": ["{{moduleId}}"],
  "componentIds": ["{{componentId}}"],
  "tagIds": ["{{tagId}}"]
}
```
- `type`: `ERROR | IDEA | IMPROVEMENT | QUESTION`. `title`: 1-150 caracteres (no vacio tras trim). `initialMessageContent`: 1-4000 caracteres (no vacio tras trim). `moduleIds`/`componentIds`/`tagIds`: opcionales, arrays de UUID v4 sin duplicados.
- Respuesta 201: la discussion con `createdBy`, `workModules`, `components`, `tags`, `assignedDevelopers` (`id`, `fullName`, `email`) e `isUnread`.
- Errores:
  - 400 body invalido, `title`/`initialMessageContent` vacios o `Idempotency-Key` invalido
  - 403 sin Membership `ACTIVE`
  - 404 `Module not found: ...`, `Component not found: ...` o `Tag not found: ...` si algun id no existe en esa organization (incluye ids de otra organization)
  - 409 `Idempotency-Key was already used with a different request`

#### Idempotencia de la creacion de discussions
Permite reintentar una creacion cuyo resultado se desconoce (timeout, conexion perdida, 5xx) sin duplicar la discussion. Formato, alcance (organization + usuario) y uso de la clave son los de "Idempotencia del envio (Idempotency-Key)".

| Situacion | Respuesta |
| --------- | --------- |
| Sin header | Comportamiento de siempre: cada solicitud crea una discussion |
| Clave nueva | 201 con la discussion creada |
| Clave ya usada, misma solicitud | 201 con **la misma discussion** y el header `Idempotency-Replayed: true` |
| Clave ya usada, otra solicitud | 409 `Idempotency-Key was already used with a different request` |
| Header invalido | 400 `Idempotency-Key must be a UUID v4` |

- La clave queda ligada a `type`, `title` e `initialMessageContent` (tras trim) y a los conjuntos `moduleIds`, `componentIds` y `tagIds` (el orden no importa).
- Comparte el espacio de claves con el envio de mensajes: usar en una discussion una clave ya usada en un mensaje, o al reves, es 409.
- El reintento devuelve la discussion en su estado actual (titulo, status y relaciones pudieron cambiar), aunque su mensaje inicial o alguno de los modulos, components o tags pedidos ya no existan. No hay 410: no existe un endpoint que elimine discussions.
- El reintento no crea actividad, no cambia el estado de lectura y no genera push. Si el proceso muere, o se pierde la respuesta del COMMIT, antes de lanzar el push de la creacion, ese push no sale y el reintento no lo reenvia.
- Solo una creacion confirmada consume la clave. Discussion, mensaje inicial y clave se confirman o se revierten juntos. De varias solicitudes simultaneas, una crea y las demas esperan y devuelven esa discussion.
- Cada reintento valida de nuevo sesion y Membership `ACTIVE` antes de consultar la clave.
- Sin cambio de esquema: usa `discussion_message_idempotency_keys`, con la discussion creada en `discussion_id` y su mensaje inicial en `message_id`.
- Pruebas: `test/discussion-idempotency.e2e-spec.ts`, con los mismos requisitos que las del envio.

### GET /organizations/:organizationId/workspace/discussions
- Auth: Membership ACTIVE (cualquier role)
- Descripcion: Lista discussions de la organization con filtros, paginadas por cursor (scroll infinito) y con contadores globales. Orden fijo: `createdAt` DESC y, para empates, `id` ASC. Cada item incluye `isUnread` calculado para el usuario autenticado (ver "Read State / Unread").
- No existe paginacion por numero de pagina: el parametro `page` no forma parte del contrato (si se envia, se ignora) y la respuesta no incluye `data`, `page`, `total` ni `totalPages`.

#### Query params (todos opcionales)

| Param | Valores | Notas |
| ----- | ------- | ----- |
| `limit` | entero, default 20 | Solo digitos, con signo opcional: `abc`, `1.5`, `1e2`, `" 5"` o vacio responden 400 `Validation failed (numeric string is expected)`. Minimo 1 (400 `limit must be greater than 0`). Un valor mayor a 100 se recorta a 100 (no es error: la pagina trae como maximo 100). |
| `cursor` | string opaco | `pageInfo.nextCursor` de la pagina anterior. Sin `cursor` se devuelve la primera pagina. |
| `type` | `ERROR \| IDEA \| IMPROVEMENT \| QUESTION` | |
| `status` | `NEW \| REVIEW \| IN_PROGRESS \| RESOLVED` | Ver su efecto sobre `summary`. |
| `moduleIds` | CSV de UUIDs | Discussions asociadas a al menos uno de esos WorkModules. |
| `componentIds` | CSV de UUIDs | Discussions asociadas a al menos uno de esos Components. |
| `tagIds` | CSV de UUIDs | Discussions con al menos uno de esos Tags. |
| `createdBy` | UUID de usuario | Se ignora si `mine=true`. |
| `mine` | `true \| false` | Discussions creadas por el usuario autenticado. |
| `assignedDeveloperId` | UUID de usuario | Se ignora si `assignedToMe=true`. |
| `assignedToMe` | `true \| false` | Discussions asignadas al usuario autenticado. |
| `unread` | `true \| false` | Solo discussions no leidas por el usuario autenticado. |

- Los filtros se combinan con AND y se aplican en PostgreSQL antes del limite de pagina. No hay busqueda por texto.
- Los filtros deben enviarse iguales en todas las paginas de un mismo recorrido (ver "Cursor").
- Cada query param se envia una sola vez. Un parametro repetido (`status=NEW&status=REVIEW`, `cursor=a&cursor=b`, `moduleIds=<a>&moduleIds=<b>`) responde 400; varios ids van en un unico CSV (`moduleIds=<a>,<b>`). Hasta el Prompt 56, repetir `moduleIds`, `componentIds` o `tagIds` respondia 500.
- Un CSV vacio (`moduleIds=`) equivale a no enviar el filtro.

#### Respuesta 200

```json
{
  "items": [
    {
      "id": "UUID",
      "organizationId": "UUID",
      "type": "ERROR",
      "title": "Problema en el proceso de alta",
      "status": "NEW",
      "createdAt": "2026-06-01T12:00:00.654Z",
      "updatedAt": "2026-06-01T12:00:00.654Z",
      "createdBy": { "id": "UUID", "email": "...", "fullName": "...", "isActive": true, "roles": ["..."], "created_at": "ISO-8601", "updated_at": "ISO-8601" },
      "workModules": [],
      "components": [],
      "tags": [],
      "assignedDevelopers": [{ "id": "UUID", "fullName": "...", "email": "..." }],
      "isUnread": true
    }
  ],
  "pageInfo": {
    "nextCursor": "eyJ2IjoxLCJvIjoi...",
    "hasNextPage": true
  },
  "summary": {
    "total": 1525,
    "byStatus": { "NEW": 668, "REVIEW": 212, "IN_PROGRESS": 441, "RESOLVED": 204 }
  }
}
```

- `items`: solo la pagina solicitada (como maximo `limit` discussions), con la misma forma que antes tenia cada elemento de `data` y que devuelve `GET .../discussions/:id`: columnas de la discussion, `createdBy`, `workModules`, `components`, `tags`, `assignedDevelopers` (`id`, `fullName`, `email`) e `isUnread`.
- `pageInfo.hasNextPage`: `true` si hay mas discussions despues de la ultima de `items`.
- `pageInfo.nextCursor`: cursor para pedir la pagina siguiente; `null` cuando `hasNextPage` es `false`.
- `summary`: contadores globales. Se devuelve solo en la primera pagina (peticion sin `cursor`); en las paginas siguientes es `null`.

#### Contadores (`summary`)

- Los calcula PostgreSQL con una sola agregacion sobre todas las discussions de la organization que cumplen los filtros; no dependen de `limit` ni de cuantas discussions se hayan cargado.
- `summary.total`: cantidad de discussions que cumplen todos los filtros de la peticion, incluido `status`. Es la cantidad total de items que devuelve el recorrido completo.
- `summary.byStatus`: cantidad de discussions por status que cumplen todos los filtros excepto `status`. Siempre incluye las cuatro claves (`NEW`, `REVIEW`, `IN_PROGRESS`, `RESOLVED`), con `0` cuando no hay ninguna.
- Efecto del filtro `status`: no modifica `byStatus` (el desglose de las columnas/pestanas se mantiene al elegir un status) y deja `total = byStatus[status]`. Sin filtro `status`, `total` es la suma de `byStatus`.
- El resto de los filtros (`type`, `moduleIds`, `componentIds`, `tagIds`, `mine`/`createdBy`, `assignedToMe`/`assignedDeveloperId`, `unread`) acotan tanto `total` como `byStatus`. Ejemplo: con `assignedToMe=true&status=NEW`, `byStatus` cuenta las discussions asignadas al usuario en cada status y `total` las asignadas en `NEW`.
- `summary` solo viaja en la primera pagina: es una consulta menos en cada pagina siguiente, y los contadores corresponden al momento en que se cargo (o recargo) la lista. El cliente debe conservar el ultimo `summary` no nulo y volver a pedir la primera pagina para actualizarlo (pull-to-refresh, cambio de filtros, o despues de crear una discussion o cambiar un status).

#### Cursor

- Es opaco: el cliente lo reenvia sin interpretarlo ni modificarlo. Internamente esta versionado y firmado (HMAC), e identifica la posicion de la ultima discussion de la pagina (`createdAt` con precision de microsegundos + `id`).
- La paginacion es por keyset sobre `(createdAt DESC, id ASC)`; no usa OFFSET. Discussions con el mismo `createdAt` se ordenan por `id` y no se repiten ni se saltean al cruzar de pagina.
- El cursor solo aporta la posicion. La organization sale de la ruta, el usuario del token y los filtros de los query params; el cursor se valida contra ese contexto y se rechaza si no coincide:

| Caso | Respuesta |
| ---- | --------- |
| Malformado, vacio, truncado o de mas de 1024 caracteres | 400 `Invalid cursor` |
| Firma invalida (contenido manipulado) o version desconocida | 400 `Invalid cursor` |
| Obtenido en otra organization | 400 `Invalid cursor` |
| Obtenido por otro usuario | 400 `Invalid cursor` |
| Obtenido con otros filtros (`type`, `status`, `moduleIds`, `componentIds`, `tagIds`, creador, asignado, `unread`) | 400 `Cursor does not match the current filters` |

- El orden de los ids dentro de un CSV no cambia los filtros, y `mine=true` equivale a `createdBy=<usuario autenticado>` (igual `assignedToMe` y `assignedDeveloperId`). `limit` no forma parte del cursor: puede cambiar entre paginas.
- El cursor no vence, pero deja de ser valido si cambia el secreto del backend (`JWT_SECRET_KEY`). Ante un 400 por cursor, el cliente debe descartar la lista y volver a pedir la primera pagina.
- La Membership se valida antes que el cursor: sin Membership `ACTIVE` la respuesta es 403 aunque el cursor sea invalido.

#### Consistencia mientras se navega

El recorrido NO es una instantanea: cada pagina se lee con el estado de ese momento. Garantias y limites:

- Una discussion nunca aparece dos veces en un mismo recorrido, y las que no cambian nunca se saltean (el orden depende de `createdAt` e `id`, que no cambian).
- Discussions creadas despues de empezar el recorrido quedan antes de la primera pagina: no aparecen en las paginas siguientes ni las desplazan. Se ven al volver a pedir la primera pagina.
- Discussions eliminadas entre paginas simplemente no aparecen; el cursor sigue sirviendo aunque se elimine la discussion a la que apunta.
- Si una discussion deja de cumplir los filtros entre paginas (por ejemplo cambia de `status`, o se lee con `unread=true`), no aparece en las paginas todavia no pedidas, pero sigue en las que el cliente ya cargo hasta que recargue. Si empieza a cumplirlos, aparece solo si su posicion es posterior al cursor.
- `isUnread` de cada item y `summary` reflejan el momento de su propia consulta. `summary` y la primera pagina se obtienen con dos consultas simultaneas, no en una transaccion: bajo escrituras concurrentes pueden diferir en alguna discussion. Los contadores quedan desactualizados respecto de las paginas siguientes hasta que se vuelve a pedir la primera pagina.
- El orden no depende del status ni de la actividad: un cambio de status, un mensaje nuevo o una edicion no mueven la discussion. En un recorrido sin filtros aparece una sola vez, en su posicion, con los datos del momento en que se pidio su pagina; si ya estaba cargada, el cliente la ve con los datos viejos hasta recargar o pedir el detalle.
- Una discussion escrita con un `createdAt` anterior al cursor (no lo hace ninguna ruta de la API, que usa la hora de la base) apareceria en una pagina siguiente: cada pagina lee el estado de ese momento.
- Sin numero de pagina no hay "pagina fuera de rango". Si despues de la posicion del cursor ya no queda ninguna discussion (por ejemplo, se eliminaron), la respuesta es una pagina vacia: `items: []`, `pageInfo: { "nextCursor": null, "hasNextPage": false }`, `summary: null`.
- Cambio de organization: el cursor queda ligado a la organization en la que se obtuvo; en otra responde 400 `Invalid cursor` aunque el usuario sea miembro de ambas. Al cambiar de organization el cliente empieza otro recorrido sin cursor.
- Membership suspendida o abandonada a mitad del recorrido: la pagina siguiente responde 403 `Membership is not active` (la Membership se valida en cada pagina, antes que el cursor). Si vuelve a `ACTIVE`, el mismo cursor sigue sirviendo.

#### Ejemplos

- Primera pagina: `GET .../workspace/discussions?limit=20` -> `items` (20), `pageInfo: { "nextCursor": "<cursor>", "hasNextPage": true }`, `summary` con contadores.
- Pagina siguiente: `GET .../workspace/discussions?limit=20&cursor=<cursor>` -> `items` siguientes, `summary: null`.
- Fin de resultados: la ultima pagina devuelve `pageInfo: { "nextCursor": null, "hasNextPage": false }` (con `items` vacio si no hay ninguna discussion que cumpla los filtros). Si la cantidad total es multiplo exacto de `limit`, la ultima pagina llena ya indica `hasNextPage: false`.
- Con filtros: `GET .../workspace/discussions?limit=20&status=NEW&assignedToMe=true&unread=true` y, para continuar, los mismos filtros mas `cursor`.
- Cursor invalido:
```json
{
  "statusCode": 400,
  "error": "BAD_REQUEST",
  "message": "Invalid cursor",
  "timestamp": "ISO-8601",
  "path": "/api/v1/organizations/<organizationId>/workspace/discussions?cursor=abc"
}
```

#### Errores
- 400 `limit` no numerico o menor a 1, enum invalido (`type`, `status`), booleano invalido (`mine`, `assignedToMe`, `unread`), UUID invalido o ids duplicados en un CSV.
- 400 `moduleIds must be a single comma-separated list of ids` (igual con `componentIds` y `tagIds`) si el parametro se repite. Cualquier otro parametro repetido tambien responde 400, con el mensaje de su validacion (`Validation failed (...)`, `createdBy must be a valid UUID`, `Invalid cursor`, etc.).
- 400 `Invalid cursor` / `Cursor does not match the current filters` (ver "Cursor").
- 401 sin Access Token valido.
- 403 sin Membership `ACTIVE` (`User does not belong to this organization` / `Membership is not active`). Una organization inexistente responde igual que una ajena.

#### Diseno: cursor y no pagina/limite (evaluado en el Prompt 56)

El Prompt 56 comparo paginacion por pagina/limite con la paginacion por cursor ya implementada (PR #19) y se mantuvo el cursor:
- Uso real: Flutter consume el listado como scroll infinito (lista y columnas del kanban) y nunca salta a una pagina arbitraria. No necesita `page` ni `totalPages`; el total lo da `summary.total`.
- Estabilidad: con OFFSET, una discussion creada, eliminada o que deja de cumplir un filtro entre dos pedidos desplaza las paginas siguientes (repetidos o faltantes). El keyset sobre `(createdAt, id)` no se desplaza (ver "Consistencia mientras se navega").
- Eficiencia: OFFSET recorre y descarta todas las filas anteriores, con costo creciente en paginas profundas; el keyset entra al indice en la posicion del cursor, con costo constante (ver "Rendimiento").
- Compatibilidad: el cliente actual ya parsea `items`/`pageInfo`/`summary`; volver a pagina/limite seria un cambio incompatible.
- Costo asumido: no se puede saltar a la pagina N ni mostrar "pagina X de Y", y el cursor solo sirve para el mismo usuario, organization y filtros.

#### Rendimiento e indices

- Sentencias SQL por pedido, ademas de las de autenticacion del Access Token: la Membership (1), la pagina hidratada (1) y, solo en la primera pagina, los contadores (1, en paralelo con la pagina). No hay N+1: relaciones e `isUnread` salen en la misma sentencia de la pagina, y no se carga ninguna discussion fuera de la pagina.
- La pagina es una sola sentencia. Una subconsulta obtiene los ids (filtros + keyset + `LIMIT limit+1`) recorriendo hacia atras `idx_discussions_organization_created_at (organization_id, created_at, id)`; la consulta externa lee solo esas filas por clave primaria (`discussion.id = ANY(ARRAY(subconsulta))`) y les une `createdBy`, `workModules`, `components`, `tags`, `assignedDevelopers` y el read-state del usuario con los indices de cada tabla.
- Correccion del Prompt 56 (sin cambio de contrato ni de esquema): la consulta externa usaba `discussion.id IN (subconsulta)` y PostgreSQL unia todas las discussions de la organization con las tablas de relaciones antes de quedarse con los ids de la pagina (son mas de 8 relaciones, por encima de `join_collapse_limit`, y no se reordenan). Cada pagina costaba O(discussions de la organization).
- Medido en PostgreSQL 17 aislado (local), con relaciones, mensajes y read-states en parte de las filas y otra organization con la mitad del volumen:

| Discussions en la organization | Sentencia de la pagina (antes / despues) | Pagina siguiente por HTTP, mediana (antes / despues) | Recorrido completo con `limit=100` (antes / despues) |
| ------------------------------ | ---------------------------------------- | ---------------------------------------------------- | ---------------------------------------------------- |
| 20 000 | 14 ms / 0,5 ms | 27 ms / 7 ms | 4,2 s / 2,4 s (200 paginas) |
| 100 000 | 77 ms / 0,7 ms | 62 ms / 6 ms | 63 s / 10,7 s (1000 paginas) |

- Contadores (`summary`, solo en la primera pagina): una agregacion sobre las discussions de la organization que cumplen los filtros sin `status`. Es O(discussions de la organization): ~3 ms con 20 000 y ~11 ms con 100 000. Con `unread=true` cada fila calcula su ultima actividad (una busqueda por `idx_discussion_messages_discussion_created_at`): ~76 ms con 100 000. Es el costo dominante de la primera pagina con `unread=true` en organizations muy grandes; las paginas siguientes no lo pagan.
- Filtros: se aplican en la subconsulta con `EXISTS` (no multiplican filas). La subconsulta recorre el indice en orden y descarta filas hasta juntar `limit+1`: un filtro muy selectivo (o `unread=true` con casi todo leido) recorre mas filas, como maximo las de la organization.
- Las relaciones se unen con LEFT JOIN: una discussion con muchas relaciones a la vez multiplica sus filas en el resultado crudo (5 modules x 5 tags = 25 filas para esa discussion). TypeORM las agrupa; con los volumenes actuales no es un problema.

Indices (el Prompt 56 no agrego ninguno):
- Usados por el listado: `idx_discussions_organization_created_at` (pagina y keyset), `idx_discussions_organization_id` (contadores), clave primaria de `discussions`, los indices por columna de `discussion_work_modules`, `discussion_components`, `discussion_tags` y `discussion_assignments`, `uq_discussion_read_states_discussion_user` e `idx_discussion_messages_discussion_created_at`.
- Evaluados en PostgreSQL aislado con 100 000 discussions y descartados por ahora:
  - `(organization_id, created_at DESC, id)`: evita el Incremental Sort de los empates, pero la subconsulta ya tarda ~0,02 ms. Sin beneficio medible.
  - `(organization_id, status)`: los contadores sin `unread` pasan de ~11 ms a ~6 ms (Index Only Scan). Opcional si los contadores llegaran a ser un cuello de botella.
  - `(organization_id, status, created_at DESC, id)`: solo ayudaria a filtrar por un status muy poco frecuente; con la distribucion medida no cambia nada.
  - Ningun indice mejora los contadores con `unread=true`: haria falta guardar la ultima actividad en una columna (cambio de esquema).
- Con `synchronize: true`, un indice nuevo declarado en una entidad se crearia en Neon al desplegar el backend (`CREATE INDEX` comun, que bloquea las escrituras en `discussions` mientras se construye). Por eso no se agrega ninguno sin autorizacion previa.

#### Uso desde Flutter

- El cliente actual ya implementa este contrato y el Prompt 56 no lo cambia. Pide la primera pagina sin `cursor` (`limit=20`), agrega paginas con `pageInfo.nextCursor` mientras `hasNextPage` sea `true`, conserva el ultimo `summary` no nulo, reenvia exactamente los mismos filtros y, ante un 400 en una pagina siguiente, descarta el recorrido y vuelve a pedir la primera pagina.
- Estado vacio: `items: []` con `hasNextPage: false` (en la primera pagina, `summary.total = 0` y los cuatro `byStatus` en 0).
- Errores: 401 (sesion), 403 (sin Membership `ACTIVE` en la organization), 400 (parametros o cursor).
- Limitacion conocida del cliente, no del backend: el selector de discussions al compartir contenido pide una sola pagina con `limit=100` y no sigue `nextCursor`, asi que solo ofrece las 100 mas recientes.

#### Pendientes conocidos (Prompt 56)

1. Flutter: el selector de discussions para compartir contenido solo consulta las 100 mas recientes (una pagina con `limit=100`, sin seguir `nextCursor`). Corresponde al frontend; el backend ya permite paginar todas.
2. Contadores con `unread=true`: siguen siendo O(discussions de la organization) (~76 ms con 100 000 en PostgreSQL local). Si llegaran a ser un problema, la optimizacion pasa por guardar la ultima actividad en una columna, que es un cambio de esquema y requiere autorizacion previa. No se hizo.
3. Indice `(organization_id, status)`: opcional, solo si los contadores sin `unread` llegaran a ser un cuello de botella. No se agrego.

#### Pruebas de integracion

`test/discussion-pagination.e2e-spec.ts` (Prompt 56) cubre este endpoint contra un PostgreSQL local aislado (nunca Neon, sin push reales): limites de pagina, validacion estricta, cursores manipulados o ajenos, filtros combinados, empates exactos y de microsegundos, escrituras entre paginas, cambio de organization, Membership ausente, suspendida o abandonada, aislamiento, forma de la respuesta que parsea Flutter, volumen (20 000 discussions por defecto, con conteo de sentencias y planes `EXPLAIN`) y regresiones de crear, ver detalle, cambiar status, mensajes y permisos del Workspace.

```
AUTH_SESSIONS_TEST_DATABASE_URL=postgres://... npx jest --config test/jest-e2e.json test/discussion-pagination --runInBand
```

`P56_PERF_VOLUME` cambia el volumen y `P56_PERF_REPORT=<archivo.json>` guarda tiempos y planes.

### GET /organizations/:organizationId/workspace/discussions/:id
- Auth: Membership ACTIVE (cualquier role)
- Descripcion: Obtiene una discussion por id con creador, modules, components, tags y developers asignados. Incluye `isUnread` para el usuario autenticado.
- Errores: 403 sin Membership `ACTIVE`; 404 `Discussion not found` (inexistente o de otra organization).

### POST /organizations/:organizationId/workspace/discussions/:id/read
- Auth: Membership ACTIVE (cualquier role)
- Descripcion: Marca la discussion como leida para el usuario autenticado (idempotente, usa UPSERT por `(discussion_id, user_id)`). Queda leida hasta su ultima actividad (reloj de PostgreSQL); `lastReadAt` nunca retrocede. La actividad posterior a la lectura, incluida la que se estaba escribiendo en ese momento, sigue no leida. Ver "Read State / Unread".
- `lastReadAt` de la respuesta es el valor guardado, en milisegundos (como el resto de los timestamps de la API).
- Respuesta 201:
```json
{
  "discussionId": "UUID",
  "lastReadAt": "ISO-8601",
  "isUnread": false
}
```
- Errores: 403 sin Membership `ACTIVE`; 404 `Discussion not found`.

### PATCH /organizations/:organizationId/workspace/discussions/:id
- Auth: Membership ACTIVE + (creador de la discussion o role OWNER/ADMIN/DEVELOPER). Cambiar contexto requiere role OWNER/ADMIN/DEVELOPER.
- Descripcion: Actualiza la discussion. Todos los campos son opcionales. `title` y `type` pueden modificarse por el creador (cualquier role) o por `OWNER`/`ADMIN`/`DEVELOPER`. `moduleIds`, `componentIds` y `tagIds` solo por `OWNER`/`ADMIN`/`DEVELOPER`, aunque el usuario sea el creador.
- Reglas de contexto (modules/components/tags):
  - Permite reemplazar completamente asociaciones enviando los arrays.
  - Enviar arrays vacios (`[]`) elimina todas las asociaciones de ese catalogo.
  - Si un id no existe en esa organization (o es de otra organization), responde 404.
  - Si hay ids duplicados, responde 400.
- Body:
```json
{
  "type": "IMPROVEMENT",
  "title": "Titulo actualizado",
  "moduleIds": ["{{moduleId}}"],
  "componentIds": ["{{componentId}}"],
  "tagIds": ["{{tagId}}"]
}
```
- Si cambia `title` o `type`, el cambio no deja la discussion no leida para quien lo hizo (si ya estaba al dia); para el resto de los usuarios es actividad nueva. Ver "Read State / Unread".
- Respuesta 200: la discussion actualizada con sus relaciones (sin `isUnread`).
- Errores (en este orden):
  - 403 sin Membership `ACTIVE`
  - 404 `Discussion not found`
  - 403 `You can only modify your own discussions` si el usuario es `MEMBER` y no es el creador
  - 403 `You do not have permission for this action in this organization` si se envia `moduleIds`/`componentIds`/`tagIds` con role `MEMBER`
  - 400 `title` vacio o body invalido; 404 module/component/tag no encontrado en esa organization

### PATCH /organizations/:organizationId/workspace/discussions/:id/status
- Auth: Membership ACTIVE + OWNER/ADMIN/DEVELOPER
- Descripcion: Cambia el estado Kanban de la discussion. No impone flujo lineal de transicion. Si el status cambia, no deja la discussion no leida para quien lo cambio (si ya estaba al dia); para el resto de los usuarios es actividad nueva. Ver "Read State / Unread".
- Body:
```json
{
  "status": "IN_PROGRESS"
}
```
- Respuesta 200: la discussion actualizada con sus relaciones.
- Errores: 400 status invalido; 403 sin Membership `ACTIVE` o role `MEMBER`; 404 `Discussion not found`.

### GET /organizations/:organizationId/workspace/developers
- Auth: Membership ACTIVE (cualquier role)
- Descripcion: Lista usuarios asignables de la organization (`id`, `fullName`, `email`), ordenados por `fullName`: Membership `ACTIVE` con role `OWNER`, `ADMIN` o `DEVELOPER` y `User.isActive = true`.
- Errores: 403 sin Membership `ACTIVE`.

### POST /organizations/:organizationId/workspace/discussions/:id/assignments
- Auth: Membership ACTIVE + OWNER/ADMIN/DEVELOPER
- Descripcion: Agrega developers asignados (sin duplicar los ya asignados).
- Body:
```json
{
  "developerUserIds": ["{{developerUserId}}"]
}
```
- Respuesta 201: la discussion actualizada.
- Errores:
  - 400 body invalido o ids duplicados
  - 403 sin Membership `ACTIVE` o role `MEMBER`
  - 404 `Discussion not found`
  - 400 `Users not assignable as developers: ...` si algun usuario no tiene Membership en esa organization (incluye usuarios de otra organization) o su Membership no esta `ACTIVE`
  - 403 `User cannot receive assignments in this organization` si algun usuario tiene Membership `ACTIVE` con role `MEMBER`

### PUT /organizations/:organizationId/workspace/discussions/:id/assignments
- Auth: Membership ACTIVE + OWNER/ADMIN/DEVELOPER
- Descripcion: Reemplaza completamente la coleccion de developers asignados. `[]` quita todas las asignaciones.
- Body:
```json
{
  "developerUserIds": ["{{developerUserId}}"]
}
```
- Respuesta 200: la discussion actualizada.
- Errores: iguales a `POST .../assignments`.

### DELETE /organizations/:organizationId/workspace/discussions/:id/assignments/:developerUserId
- Auth: Membership ACTIVE + OWNER/ADMIN/DEVELOPER
- Descripcion: Quita un developer asignado de la discussion.
- Respuesta 200: la discussion actualizada.
- Errores: 403 sin Membership `ACTIVE` o role `MEMBER`; 404 `Discussion not found`; 404 `Discussion assignment not found` si el usuario no estaba asignado.

## Discussion relations (WorkModule, Component, Tag)

Todas requieren Membership ACTIVE + OWNER/ADMIN/DEVELOPER. `MEMBER` recibe 403. Responden con la discussion actualizada (incluye `isUnread`).

### POST /organizations/:organizationId/workspace/discussions/:id/modules
- Auth: Membership ACTIVE + OWNER/ADMIN/DEVELOPER
- Body:
```json
{
  "moduleId": "{{moduleId}}"
}
```
- Respuesta 201.
- Errores: 400 `moduleId` no UUID; 403; 404 `Discussion not found`; 404 `Module not found` (inexistente o de otra organization); 400 `Discussion and module relation already exists`.

### DELETE /organizations/:organizationId/workspace/discussions/:id/modules/:moduleId
- Auth: Membership ACTIVE + OWNER/ADMIN/DEVELOPER
- Respuesta 200.
- Errores: 403; 404 `Discussion not found`; 404 `Discussion and module relation not found` (incluye WorkModules de otra organization, que nunca pueden estar relacionadas).

### POST /organizations/:organizationId/workspace/discussions/:id/components
- Auth: Membership ACTIVE + OWNER/ADMIN/DEVELOPER
- Body:
```json
{
  "componentId": "{{componentId}}"
}
```
- Respuesta 201.
- Errores: 400 `componentId` no UUID; 403; 404 `Discussion not found`; 404 `Component not found` (inexistente o de otra organization); 400 `Discussion and component relation already exists`.

### DELETE /organizations/:organizationId/workspace/discussions/:id/components/:componentId
- Auth: Membership ACTIVE + OWNER/ADMIN/DEVELOPER
- Respuesta 200.
- Errores: 403; 404 `Discussion not found`; 404 `Discussion and component relation not found`.

### Nota sobre reemplazo masivo de contexto
- Para reemplazar todas las modules/components/tags de una discussion en una sola operacion, usar `PATCH /organizations/:organizationId/workspace/discussions/:id` con `moduleIds`, `componentIds` y/o `tagIds`.

### POST /organizations/:organizationId/workspace/discussions/:id/tags
- Auth: Membership ACTIVE + OWNER/ADMIN/DEVELOPER
- Body:
```json
{
  "tagId": "{{tagId}}"
}
```
- Respuesta 201.
- Errores: 400 `tagId` no UUID; 403; 404 `Discussion not found`; 404 `Tag not found` (inexistente o de otra organization); 400 `Discussion and tag relation already exists`.

### DELETE /organizations/:organizationId/workspace/discussions/:id/tags/:tagId
- Auth: Membership ACTIVE + OWNER/ADMIN/DEVELOPER
- Respuesta 200.
- Errores: 403; 404 `Discussion not found`; 404 `Discussion and tag relation not found`.

## Discussion Messages

Crear y listar mensajes requiere Membership ACTIVE con cualquier role. Editar y eliminar requiere ademas ser el autor. La discussion se valida primero contra la organization de la ruta: si no existe alli, responde 404 `Discussion not found`.

### Idempotencia del envio (Idempotency-Key)

Header opcional en los dos endpoints que envian mensajes: `POST .../messages` y `POST .../messages/files`. Permite reintentar un envio cuyo resultado se desconoce (timeout, conexion perdida, reinicio del backend) sin crear un mensaje duplicado. `POST .../discussions` tambien lo acepta (ver "Idempotencia de la creacion de discussions"). El resto de los endpoints lo ignora.

#### Contrato
- Formato: un UUID v4, sin distinguir mayusculas. Vacio, repetido o con otro formato: 400 `Idempotency-Key must be a UUID v4`, sin escribir ni subir nada.
- La genera el cliente, una por operacion logica de envio. **Se reutiliza en todos los reintentos de ese envio** y nunca en un envio distinto, aunque tenga el mismo contenido. No es una credencial y no debe contener datos personales.
- Alcance: unica por organization + usuario. La misma clave de otro usuario, o del mismo usuario en otra organization, es una operacion independiente. No depende de la sesion: sigue valiendo despues de renovar el Access Token o de volver a iniciar sesion.
- La clave queda ligada a la solicitud: endpoint, discussion, `type`, `content` (tras trim) y, en archivos, nombre, MIME, tamano y bytes.

| Situacion | Respuesta |
| --------- | --------- |
| Sin header | Comportamiento de siempre: cada solicitud crea un mensaje |
| Clave nueva | 201 con el mensaje creado |
| Clave ya usada, misma solicitud | 201 con **el mismo mensaje** y el header `Idempotency-Replayed: true` |
| Clave ya usada, otra solicitud | 409 `Idempotency-Key was already used with a different request` |
| Clave ya usada y mensaje eliminado despues por su autor | 410 `The message created with this Idempotency-Key was deleted` |
| Header invalido | 400 `Idempotency-Key must be a UUID v4` |

- El reintento devuelve el mensaje en su estado actual: si se edito, con el contenido editado.
- Solo un envio confirmado consume la clave. Despues de un 4xx o de un 5xx sin confirmar, la clave sigue libre.
- `Idempotency-Replayed` es informativo. No esta en `Access-Control-Expose-Headers`: Flutter Web no puede leerlo y no lo necesita, porque el 201 tiene el mismo cuerpo.
- CORS: `Idempotency-Key` esta en `Access-Control-Allow-Headers`.

#### Resultado incierto: que debe hacer el cliente
- Timeout, error de red o 5xx: reintentar **con la misma clave y el mismo contenido**. El backend resuelve si el primer intento se habia confirmado.
- 201: enviado. 410: se habia enviado y ya se elimino; no reenviar. 409: error del cliente (clave reutilizada).
- 401: renovar la sesion y reintentar con la misma clave. 403/404: ya no hay acceso o la discussion no existe.

#### Garantias
- La clave se guarda en `discussion_message_idempotency_keys`, cuya clave primaria es (`organization_id`, `user_id`, `idempotency_key`). Se inserta en la misma sentencia SQL que el mensaje: se confirman o se revierten juntos.
- No hay estado "en proceso": una caida no deja claves trabadas.
- Solicitudes simultaneas, tambien en instancias distintas: una crea el mensaje; las demas esperan a que esa transaccion termine y devuelven ese mensaje. Si la primera se revierte, la siguiente toma su lugar.
- Un reintento no crea actividad, no cambia el estado de lectura y no genera push.
- Seguridad: cada reintento valida de nuevo sesion, usuario activo, Membership `ACTIVE` y existencia de la discussion antes de consultar la clave. Quien perdio el acceso recibe el mismo 401/403/404 que con una clave nueva.
- Se guardan ids, fecha y un SHA-256 de la solicitud; nunca el contenido, la respuesta ni tokens. Las claves no se escriben en los logs. El hash se conserva aunque el mensaje se elimine: no contiene el texto, pero permitiria a quien acceda a la base comprobar si un texto que ya conoce fue el enviado.

#### Retencion
Las claves no vencen: se eliminan con su discussion o su organization. Eliminar el mensaje no elimina la clave (de ahi el 410). No hay limpieza automatica; cada envio con clave agrega una fila pequena. Si algun dia se depuran las antiguas (por `created_at`), un reintento posterior a la depuracion crearia un mensaje nuevo.

#### Limites con Cloudinary
La base garantiza un solo mensaje por clave, **no una sola subida**:
- Reintento posterior a la confirmacion: no se vuelve a subir.
- Intentos simultaneos con archivo: cada uno puede subir su copia antes de saber cual gana. Los que pierden borran solo la copia que ellos subieron.
- Si el proceso muere entre la subida y la confirmacion, o si falla el borrado de la copia sobrante, queda un archivo huerfano en Cloudinary, sin mensaje que lo referencie. No hay limpieza automatica. En el segundo caso el log registra `Orphaned Cloudinary asset after failed send`.
- Si se pierde la respuesta del COMMIT, el backend comprueba si el mensaje quedo guardado antes de borrar nada: si quedo, responde 201; si no puede comprobarlo, conserva el archivo, registra `Unknown attachment send result` y responde 500. Rige tambien sin clave.

#### Limites con FCM
El push se lanza una sola vez, desde la solicitud que creo el mensaje, y despues del COMMIT. Si el proceso muere, o se pierde la respuesta del COMMIT de un mensaje de texto, antes de lanzarlo, ese push no sale y el reintento **no** lo reenvia. Evitarlo exigiria una cola persistente. Ver "Push automaticas de eventos".

#### Esquema
Tabla nueva `discussion_message_idempotency_keys`; no cambia ninguna existente. DDL de referencia y rollback: `docs/migrations/20261224_create_discussion_message_idempotency_keys.sql`.

**Aplicado en Neon** (Prompt 60A, 2026-12-25 22:15 UTC), en la branch `production`, base `teamflowDB`, con las sentencias de ese script en una sola transaccion y sin usar `synchronize`.
- Objetos creados: la tabla (vacia), su clave primaria `PK_b4e8f97a3563d47fdc042166125`, el indice `IDX_discussion_message_idempotency_keys_discussion_id` y las FKs `FK_d4d0edebbf823f4ea24f45b6045` (`user_id` -> `users(id)`) y `FK_928da08cba55b57b67cfb5543eb` (`discussion_id` -> `discussions(id)`), ambas `ON DELETE CASCADE`.
- Verificado despues en solo lectura: el resto del esquema y todas las filas existentes no cambiaron, y TypeORM no tiene DDL pendiente ni con esta version ni con la anterior.
- Compatibilidad: la version anterior del backend funciona con la tabla presente; no la usa ni la elimina.
- Respaldo: la branch de Neon `backup-before-message-idempotency-20261224` (`br-muddy-shadow-axjpd3od`, sin borrado automatico), creada desde `production` y verificada antes del cambio. Debe conservarse hasta que el propietario del proyecto decida eliminarla.

- `message_id` no tiene FK para que la clave sobreviva al mensaje. `organization_id` tampoco: su FK tomaria un lock sobre `organizations` en el orden inverso al de la eliminacion de una organization (deadlock).

#### Pruebas de integracion
`test/message-idempotency.e2e-spec.ts`, contra un PostgreSQL local descartable, con Firebase y Cloudinary simulados:

`AUTH_SESSIONS_TEST_DATABASE_URL=postgres://... npx jest --config test/jest-e2e.json test/message-idempotency --runInBand`

### POST /organizations/:organizationId/workspace/discussions/:discussionId/messages
- Auth: Membership ACTIVE (cualquier role)
- Descripcion: Crea un mensaje TEXT dentro de la discussion usando author del token. Si el autor ya habia leido toda la actividad anterior, queda leido hasta `createdAt` de su mensaje; si habia actividad de otros usuarios sin leer, la discussion sigue no leida. Ver "Read State / Unread".
- Body:
```json
{
  "type": "TEXT",
  "content": "Necesitamos revisar este caso"
}
```
- `type` es opcional; si se envia debe ser `TEXT`. `content`: 1-4000 caracteres, no vacio tras trim.
- Header opcional: `Idempotency-Key` (UUID v4). Ver "Idempotencia del envio (Idempotency-Key)".
- Respuesta 201: el mensaje con `author` y `discussion`.
- Errores: 400 `type` distinto de `TEXT`, `content` vacio o `Idempotency-Key` invalido; 403 sin Membership `ACTIVE`; 404 `Discussion not found`; 409 / 410 por `Idempotency-Key` ya usado.

### POST /organizations/:organizationId/workspace/discussions/:discussionId/messages/files
- Auth: Membership ACTIVE (cualquier role)
- Content-Type: multipart/form-data
- Descripcion: Sube un archivo a Cloudinary y crea un DiscussionMessage de tipo IMAGE, AUDIO, VIDEO o FILE. Estado de lectura del autor: mismo criterio que `POST .../messages`. Tamano maximo: `WORKSPACE_ATTACHMENT_MAX_FILE_SIZE_BYTES` (default 25 MB).
- Form-data:
  - type (IMAGE | AUDIO | VIDEO | FILE)
  - file (binary)
  - content (opcional, texto adicional, 1-4000 caracteres)
- Header opcional: `Idempotency-Key` (UUID v4). Ver "Idempotencia del envio (Idempotency-Key)".
- Respuesta 201: el mensaje con `fileUrl`, `fileName`, `mimeType`, `fileSize`, `author` y `discussion`.
- Errores: 400 `file is required`, MIME real no detectable (salvo `FILE`) o que no coincide con `type`, `content` vacio tras trim (se valida antes de subir el archivo) o `Idempotency-Key` invalido; 403 sin Membership `ACTIVE`; 404 `Discussion not found`; 409 / 410 por `Idempotency-Key` ya usado; 500 si Cloudinary no pudo recibir el archivo.
- Tambien existe `OPTIONS` sobre esta ruta (sin auth, responde 204) para preflight CORS.

### GET /organizations/:organizationId/workspace/discussions/:discussionId/messages
- Auth: Membership ACTIVE (cualquier role)
- Descripcion: Lista mensajes de la discussion en orden cronologico ascendente.
- Query params opcionales:
  - page (default 1, minimo 1; la 1 es la mas antigua) o `last` (los mensajes mas recientes, ver abajo)
  - limit (default 50, minimo 1, maximo efectivo 100)
  - type (TEXT | IMAGE | AUDIO | VIDEO | FILE)
- Respuesta 200: `{ "data": [...], "page", "limit", "total", "totalPages" }`
- Errores: 400 paginacion o `type` invalidos; 403 sin Membership `ACTIVE`; 404 `Discussion not found`.

#### Mensajes mas recientes (`page=last`)
- Devuelve la ultima pagina y, si no esta completa, tambien la anterior, en una sola respuesta y en el mismo orden ascendente. Con mas de una pagina trae entre `limit` y `2 * limit - 1` mensajes: `data` puede superar `limit`.
- `page` es siempre un numero: el de la pagina mas antigua incluida en `data`. Los anteriores se piden con `page - 1` y el mismo `limit`, hasta la 1, sin huecos ni repetidos.
- Con una sola pagina responde lo mismo que `page=1`. Sin mensajes: `data` vacio, `page` 1, `total` 0 y `totalPages` 0.
- `total` y `data` salen de la misma sentencia: un mensaje creado o eliminado al mismo tiempo no los desfasa.
- Eliminar un mensaje antiguo corre los siguientes hacia las paginas anteriores: la proxima que se pida puede repetir alguno ya recibido (se unen por `id`), pero no saltearlo.
- Ejemplo con 175 mensajes y `limit=50`: responde los mensajes 101 a 175, con `page` 3 y `totalPages` 4; los anteriores son `page=2` y `page=1`.

### PATCH /organizations/:organizationId/workspace/discussions/:discussionId/messages/:messageId
- Auth: Membership ACTIVE + ser el autor del mensaje
- Descripcion: Actualiza el contenido de un mensaje solo si el usuario autenticado es el autor.
- Restricciones:
  - Solo permite editar mensajes `TEXT`.
  - No permite reemplazar archivos de mensajes `IMAGE | AUDIO | VIDEO | FILE` desde este endpoint.
- Body:
```json
{
  "content": "Actualizacion del mensaje"
}
```
- Respuesta 200: el mensaje actualizado.
- Errores (en este orden): 403 sin Membership `ACTIVE`; 404 `Discussion not found`; 404 `Discussion message not found` (inexistente, de otra discussion o de otra organization); 403 `You can only modify your own messages`; 400 `Only TEXT messages can be updated` o `content` vacio.

### DELETE /organizations/:organizationId/workspace/discussions/:discussionId/messages/:messageId
- Auth: Membership ACTIVE + ser el autor del mensaje
- Descripcion: Elimina un mensaje solo si el usuario autenticado es el autor.
- Reglas:
  - Si el mensaje es `TEXT`, elimina el registro en base de datos.
  - Si el mensaje tiene `cloudinaryPublicId`, primero intenta eliminar el recurso en Cloudinary usando `resource_type` segun tipo real (`IMAGE -> image`, `VIDEO/AUDIO -> video`, `FILE -> raw`) y luego elimina DB.
  - Si Cloudinary responde `not found`, se considera idempotente y se elimina DB.
  - Si Cloudinary falla (error o respuesta inesperada), no se elimina DB para evitar archivos huerfanos (500).
- Respuesta 200:
```json
{
  "deleted": true,
  "messageId": "UUID"
}
```
- Errores: 403 sin Membership `ACTIVE`; 404 `Discussion not found`; 404 `Discussion message not found`; 403 `You can only modify your own messages`; 500 `Internal server error` si Cloudinary no pudo eliminar el adjunto (el log registra `Cloudinary delete failed ...`).

## Devices (FCM)

Rutas globales (sin `organizationId`): un token FCM identifica una instalacion de la app y pertenece a un usuario, no a una organization. Un mismo token tiene un unico registro (`fcm_token` es unico en `user_devices`).

### POST /workspace/devices
- Auth: Usuario autenticado
- Descripcion: Registra el token FCM para el usuario autenticado. Es idempotente y atomico (una sola sentencia `INSERT ... ON CONFLICT (fcm_token) DO UPDATE`):
  - token nuevo: crea el registro;
  - mismo token del mismo usuario: conserva el registro (mismo `id`) y actualiza `platform` y `lastSeenAt`;
  - token registrado por otro usuario (por ejemplo, otra cuenta inicio sesion en el mismo dispositivo): el registro se **reasigna** al usuario autenticado; el usuario anterior deja de recibir push en ese dispositivo. La reasignacion se registra en el log del backend con el id del registro y de ambos usuarios (nunca el token).
  - dos registros concurrentes del mismo token no generan duplicados ni errores: queda como dueno el ultimo que confirma.
  - el token se recorta (`trim`) antes de guardarse.
- **Sesion obligatoria** (Prompts 39 y 41): el registro queda siempre asociado a la sesion del Access Token (`session_id`, tomado del token verificado; el cliente no lo envia y la respuesta no lo incluye). Un JWT antiguo responde 401 y no escribe ni reasigna nada. Registrar de nuevo el mismo token desde otra sesion u otro usuario actualiza la asociacion en la misma sentencia; un registro historico sin sesion del mismo token pasa a la sesion actual (mismo `id`). Al revocar la sesion se borra el registro; ver "Sesiones y FCM".
- Una sesion revocada o vencida no puede registrar: la sesion se bloquea y se vuelve a verificar en la misma sentencia que escribe, asi que tambien se rechaza si se revoco mientras la request estaba en curso.
- `lastSeenAt` es la hora de PostgreSQL del ultimo registro. La app vuelve a registrar el token al iniciar sesion, al arrancar con una sesion guardada y cuando Firebase lo renueva, asi que refleja la ultima vez que el dispositivo tuvo una sesion activa.
- Body:
```json
{
  "token": "fcm_registration_token_android",
  "platform": "ANDROID"
}
```
- Respuesta 201 (solo el registro propio; nunca expone otros usuarios ni sus tokens):
```json
{
  "id": "UUID",
  "user": { "id": "UUID" },
  "fcmToken": "fcm_registration_token_android",
  "platform": "ANDROID",
  "lastSeenAt": "2026-11-22T12:00:00.000Z",
  "createdAt": "2026-11-22T12:00:00.000Z",
  "updatedAt": "2026-11-22T12:00:00.000Z"
}
```
- Errores: 400 `token` ausente, no string, menor a 10 o mayor a 4096 caracteres, `platform` distinto de `ANDROID` o propiedades extra (incluido un `sessionId`); 401 sin Access Token de sesion valido (incluido un JWT antiguo); 401 `Token not valid` si la sesion del Access Token esta revocada o vencida, tambien cuando se revoco durante la request (en ese caso no se escribe nada y un registro existente del token no cambia).

### DELETE /workspace/devices
- Auth: Usuario autenticado
- Descripcion: Desregistra un token FCM **solo si pertenece al usuario autenticado**. No borra los demas dispositivos del usuario. Una sola sentencia `DELETE`.
- Alcance (Access Token de sesion; un JWT antiguo responde 401 y no borra nada): registros del usuario de la **sesion actual**, registros historicos propios sin sesion (`session_id NULL`, de los JWT antiguos) o de una sesion propia ya revocada o vencida. **No** puede borrar el registro de **otra sesion vigente** del mismo usuario (para eso esta `DELETE /auth/sessions/:sessionId`, que cierra esa sesion y borra sus dispositivos) ni registros de otros usuarios, con o sin sesion.
- Body:
```json
{
  "token": "fcm_registration_token_android"
}
```
- Respuesta 200 sin cuerpo.
- Errores: 400 validacion del body (mismas reglas de `token`); 401 sin Access Token de sesion valido; 404 `Device token not found for current user` cuando el token no existe, ya fue eliminado, fue reasignado a otro usuario o pertenece a otra sesion vigente del usuario (no se distingue cual, y el registro no se toca). Para el cliente, un 404 en el logout equivale a "este usuario ya no recibe push en este dispositivo".

### Logout sin conexion y sesiones vencidas (limitacion)
- El backend no recibe ningun evento si la app cierra sesion sin red o si la sesion local deja de ser valida: el token sigue asociado al usuario anterior hasta que ocurra alguna de estas cosas:
  1. otro usuario inicia sesion en ese dispositivo y registra el token (`POST /workspace/devices` lo reasigna);
  2. Firebase rechaza el token de forma definitiva en un envio y el backend lo elimina (ver "Push automaticas de eventos");
  3. la app desregistra el token cuando vuelve a tener red;
  4. si se configura `FCM_DEVICE_STALE_AFTER_DAYS`, el dispositivo deja de recibir push automaticas cuando pasa esa cantidad de dias sin registrarse (no se borra el registro).
- Mientras tanto, el dispositivo puede seguir recibiendo push del usuario anterior. Cada push incluye `data.recipientUserId` para que la app pueda descartar o no abrir una notificacion que no corresponde a la sesion actual. El backend no puede revocar el token de forma inmediata sin comunicacion con el dispositivo.
- Con sesiones esta limitacion se reduce: revocar una sesion (`POST /auth/logout` con el Refresh Token aunque el Access Token haya vencido, `POST /auth/logout-all`, `DELETE /auth/sessions/:id` desde otro dispositivo, cambio de contraseña) borra sus dispositivos en el backend, y un dispositivo de una sesion vencida deja de recibir push. Los registros historicos sin sesion (`session_id NULL`) ya no reciben push. Sigue aplicando a un logout hecho sin red y sin revocar la sesion despues (hasta que la sesion vence). Ver "Sesiones y FCM".

## Notifications

### POST /workspace/notifications/test
- Auth: Usuario autenticado
- Descripcion: Envia un push de prueba **real** a todos los dispositivos registrados del usuario autenticado, asociados a una sesion vigente: no se envia a los de sesiones revocadas o vencidas ni a los registros historicos sin sesion (`session_id NULL`; ver "Sesiones y FCM"). A diferencia de las push automaticas, esta peticion espera la respuesta de Firebase.
- Payload enviado por backend (uno por dispositivo):
```json
{
  "notification": {
    "title": "TeamFlow",
    "body": "Tenés una nueva notificación"
  },
  "data": {
    "type": "TEST",
    "recipientUserId": "UUID"
  }
}
```
  - El contenido visible es el mismo que el de las push automaticas de Discussions (ver "Contenido visible" en "Push automaticas de eventos"), asi la prueba muestra lo que vera el usuario. Antes era `Workspace` / `Prueba desde NestJS`.
- Respuesta 201 (no incluye tokens):
```json
{
  "totalDevices": 2,
  "successCount": 1,
  "failureCount": 1,
  "removedInvalidTokens": 1,
  "failuresByCode": {
    "messaging/registration-token-not-registered": 1
  }
}
```
  - `failuresByCode`: cantidad de dispositivos que fallaron por codigo de Firebase. Los fallos de un dispositivo no cambian el status HTTP.
  - `removedInvalidTokens`: registros eliminados por ser rechazados de forma definitiva (misma regla que las push automaticas).
  - Sin dispositivos registrados: 201 con todos los contadores en 0.
- Errores: 401 sin JWT valido; 503 `Push notification service is not available` cuando Firebase rechaza el envio completo (credencial inexistente o invalida, project id no determinable, red). El detalle queda en el log del backend.

## Organizations

### POST /organizations
- Auth: Usuario autenticado
- Descripcion: Crea una organization y, en la misma transaccion, crea Membership del usuario autenticado con role OWNER y status ACTIVE.
- Body (DTO `CreateOrganizationDto`):
```json
{
  "name": "Hook Sistemas"
}
```
- Validaciones del body (mismas reglas y mismos mensajes que `PATCH /organizations/:organizationId`; ambos DTOs usan el mismo validador, `IsOrganizationName`):
  - `name` obligatorio y string. Los espacios exteriores (incluidos tabs y saltos de linea) se recortan **antes** de validar; los interiores se conservan.
  - entre 2 y 120 caracteres ya recortado. `""`, `"   "`, `"  a  "`, `null`, numeros, arrays o body vacio -> 400 (`message` es un array, por ejemplo `["name must be longer than or equal to 2 characters"]` o `["name should not be empty", ...]`). No se crea nada.
  - se guarda el nombre recortado y el `slug` se genera a partir de el.
- Respuesta 201: sin cambios (la organization creada: `id`, `name`, `slug`, `createdBy: { "id" }`, `createdAt`, `updatedAt`).
- Cambio de comportamiento (Prompt 55): antes la longitud se validaba sobre el nombre sin recortar, asi que `"  a  "` se aceptaba y se guardaba como `"a"`, `"   "` se aceptaba y se guardaba como nombre vacio, y un nombre valido de 120 caracteres con espacios alrededor se rechazaba. Ahora esos casos responden igual que al renombrar. Las organizations existentes no se modifican (nombre y `slug` quedan como estan, aunque no cumplan la regla actual); la regla se aplica solo a las requests nuevas. La app Flutter ya recortaba y validaba 2..120 antes de enviar, asi que su flujo de creacion no cambia.

### GET /organizations/me
- Auth: Usuario autenticado
- Descripcion: Lista solo organizations donde el usuario autenticado tiene Membership ACTIVE.

### GET /organizations/:organizationId
- Auth: Usuario autenticado
- Descripcion: Obtiene informacion basica tenant-safe de una organization donde el usuario autenticado tiene Membership ACTIVE.
- Retorna:
  - id
  - name
  - slug
  - role (rol del usuario autenticado en esa organization)
- Seguridad:
  - Si el usuario no pertenece a la organization o su Membership no esta ACTIVE, retorna 403.

### PATCH /organizations/:organizationId
- Auth: Usuario autenticado
- Permisos: solo Membership `ACTIVE` con role `OWNER` en esa organization (mismo criterio que `DELETE /organizations/:organizationId`). `ADMIN`, `DEVELOPER` y `MEMBER` reciben 403.
- Descripcion: Renombra la organization. `name` es el unico dato editable.
- Parametros:
  - `organizationId` (path, UUID) -> si no es UUID, 400
- Body (DTO `UpdateOrganizationDto`):
```json
{
  "name": "Hook Sistemas SA"
}
```
- Validaciones del body:
  - `name` obligatorio y string. Los espacios exteriores se recortan **antes** de validar.
  - entre 2 y 120 caracteres ya recortado: la misma regla que `POST /organizations` (mismo validador desde el Prompt 55), que tampoco restringe caracteres. `""`, `"   "`, `"  a  "`, `null`, numeros, arrays o body vacio -> 400 (`message` es un array).
  - cualquier otro campo (`slug`, `id`, `createdBy`, `createdAt`, `ownerId`, ...) -> 400 (`property <campo> should not exist`), aunque venga junto con un `name` valido. No se modifica nada.
  - el body se valida antes que los permisos: un body invalido responde 400 aunque el usuario no tenga acceso a la organization (no revela nada de ella).
- Orden de validacion:
  1. Membership del usuario autenticado en `organizationId`: si no existe (o la organization no existe) -> 403 (`User does not belong to this organization`); si esta `SUSPENDED` o `LEFT` -> 403 (`Membership is not active`)
  2. role `OWNER` -> si no, 403 (`Only OWNER can update the organization`)
  3. si el nombre recortado es igual al actual -> 200 sin escribir (`updatedAt` no cambia)
  4. UPDATE de `name` por id
- Efectos:
  - cambian solo `name` y `updated_at`.
  - no cambian `id`, `slug` (se genero al crear la organization y se conserva para no romper referencias), el creador (`created_by`), `created_at`, las Memberships (incluido el OWNER), las invitaciones ni los recursos del Workspace.
- Respuesta 200: misma forma que `GET /organizations/:organizationId`.
```json
{
  "id": "2b8e1e6c-19a5-4a7c-9f3e-9d1b2a7c4e10",
  "name": "Hook Sistemas SA",
  "slug": "hook-sistemas",
  "role": "OWNER"
}
```
- Errores:
  - 400 `organizationId` no UUID, `name` invalido o campos no permitidos
  - 401 sin token de sesion valido
  - 403 sin Membership, Membership no `ACTIVE`, role distinto de `OWNER`, o organization inexistente
- Proteccion tenant / anti-IDOR:
  - una organization inexistente responde exactamente igual que una organization ajena (403, mismo mensaje): no se revela si existe.
  - el OWNER de la organization A no puede renombrar la B (no tiene Membership ACTIVE en B) -> 403.
- Concurrencia:
  - dos renombres simultaneos: gana el ultimo en escribir; el nombre final es siempre uno de los dos, completo.
  - si la organization se elimina entre la validacion y el UPDATE -> 403 (`User does not belong to this organization`), igual que cualquier operacion posterior sobre ella.
- Efecto sobre otros endpoints: el nuevo nombre aparece en la siguiente consulta de `GET /me/context` (`organizations[].name`, y `pendingInvitations[].organizationName` de los invitados), `GET /organizations/me`, `GET /organizations/:organizationId` y `GET /organization-invitations/me`. No se envian push ni hay polling.
- Frontend esperado: ofrecer la opcion solo al OWNER (es UX; el backend lo exige igual), enviar `{ "name": ... }`, usar la respuesta para actualizar la organization activa y refrescar `GET /me/context`. Un 403 indica que el usuario ya no tiene permiso o la organization ya no esta disponible: refrescar el contexto.

### Miembros de la organization: directorio vs administracion

Son dos conceptos distintos y tienen endpoints distintos.

| Concepto | Endpoint | Quien accede | Que devuelve |
| -------- | -------- | ------------ | ------------ |
| Directorio general | `GET /organizations/:organizationId/members` | cualquier Membership `ACTIVE` (`OWNER`, `ADMIN`, `DEVELOPER`, `MEMBER`) | solo memberships `ACTIVE` |
| Administracion | `GET /organizations/:organizationId/members/manage` | solo `OWNER` o `ADMIN` `ACTIVE` | memberships `ACTIVE` + `SUSPENDED` |

- El **directorio** responde "quien forma parte actualmente de la organization". No es una pantalla administrativa.
- La **administracion** es el listado desde el que se cambian roles y se suspende/reactiva. Es el unico que expone memberships `SUSPENDED`.
- Ninguno de los dos filtra por role: en ambos aparecen `OWNER`, `ADMIN`, `DEVELOPER` y `MEMBER`. La unica diferencia es el `status`.
- Los dos usan el mismo contrato de respuesta (`OrganizationMemberResponse`), igual que las respuestas de cambio de role, suspension, reactivacion y abandono.
- Ninguno de los dos devuelve memberships `LEFT` (abandono voluntario con `POST /organizations/:organizationId/leave`): quien se fue por decision propia no forma parte de la organization ni se administra desde estas pantallas. Un historial de antiguos miembros seria otra vista, fuera de alcance.

### GET /organizations/:organizationId/members
- Auth: Usuario autenticado
- Permisos: cualquier Membership `ACTIVE` de esa organization (`OWNER`, `ADMIN`, `DEVELOPER` o `MEMBER`). El requester con Membership `SUSPENDED` o sin Membership recibe 403.
- Descripcion: Directorio general de miembros de la organization. Devuelve **solamente** memberships `ACTIVE`, de cualquier role, y el resultado es identico para todos los roles del requester.
- **No es un endpoint administrativo**: no expone memberships `SUSPENDED`. Para administrar memberships existe `GET /organizations/:organizationId/members/manage`.
- Parametros:
  - `organizationId` (path, UUID) -> si no es UUID, 400
- No recibe query params: no hay filtros configurables ni paginacion.

#### Que devuelve
| Requester | ACTIVE visibles | SUSPENDED visibles | LEFT visibles |
| --------- | --------------- | ------------------ | ------------- |
| OWNER     | Si              | No                 | No            |
| ADMIN     | Si              | No                 | No            |
| DEVELOPER | Si              | No                 | No            |
| MEMBER    | Si              | No                 | No            |

- El filtro es por `status`, nunca por role: cualquier requester `ACTIVE` ve los memberships `ACTIVE` con role `OWNER`, `ADMIN`, `DEVELOPER` y `MEMBER`.
- Un miembro suspendido **desaparece** de este listado para todos, incluido el `OWNER`. Vuelve a aparecer cuando se lo reactiva.
- Un miembro que abandono la organization (`LEFT`) tambien desaparece. Vuelve a aparecer solo si acepta una nueva invitacion (`LEFT -> ACTIVE`).
- Orden: por `createdAt` ascendente.

#### Proteccion tenant
- La query siempre esta scoped por `organizationId` y se ejecuta despues de validar el Membership `ACTIVE` del requester en esa misma organization.
- Un usuario no puede listar miembros de una organization a la que no pertenece -> 403, sin distinguir si la organization existe.

- Respuesta: array de `OrganizationMemberResponse`. Es una vista explicita, no la entidad TypeORM: no incluye `createdAt`, `updatedAt`, `user.isActive`, `user.roles` ni `password`.
```json
[
  {
    "id": "7f1a2b3c-4d5e-4f60-8a1b-2c3d4e5f6071",
    "role": "MEMBER",
    "status": "ACTIVE",
    "joinedAt": "2026-09-06T20:00:00.000Z",
    "user": {
      "id": "4c0d3f5a-4d0d-4b0b-9d2a-8a4d1f0b2c31",
      "email": "usuario@email.com",
      "fullName": "Usuario Invitado"
    }
  }
]
```
- Errores:
  - 400 `organizationId` no es UUID
  - 401 sin token valido
  - 403 requester sin Membership en la organization o con Membership no `ACTIVE`
- Fuera de alcance de este endpoint: paginacion, filtros configurables por `status` o `role`, busqueda, eliminacion de miembros e historial/auditoria.

### GET /organizations/:organizationId/members/manage
- Auth: Usuario autenticado
- Permisos: solo Membership `ACTIVE` con role `OWNER` o `ADMIN` en esa organization. `DEVELOPER` y `MEMBER` reciben 403. Un `OWNER`/`ADMIN` `SUSPENDED` tambien recibe 403.
- Descripcion: Listado administrativo de memberships de la organization. Devuelve memberships `ACTIVE` **y** `SUSPENDED`, de cualquier role. Es el listado que alimenta la pantalla de administracion de miembros, desde la que se usan `PATCH .../members/:membershipId/role`, `POST .../members/:membershipId/suspend` y `POST .../members/:membershipId/reactivate`.
- Ruta: `manage` es un segmento fijo y no colisiona con las rutas `.../members/:membershipId/...`, que tienen un segmento mas y otro metodo HTTP.
- Parametros:
  - `organizationId` (path, UUID) -> si no es UUID, 400
- No recibe query params: no hay filtros configurables ni paginacion.

#### Que devuelve
| Requester | Accede   | ACTIVE visibles | SUSPENDED visibles | LEFT visibles |
| --------- | -------- | --------------- | ------------------ | ------------- |
| OWNER     | Si       | Si              | Si                 | No            |
| ADMIN     | Si       | Si              | Si                 | No            |
| DEVELOPER | No (403) | -               | -                  | -             |
| MEMBER    | No (403) | -               | -                  | -             |

- No filtra por role: `OWNER` y `ADMIN` ven memberships `OWNER`, `ADMIN`, `DEVELOPER` y `MEMBER`, en cualquiera de los dos status.
- Orden: por `createdAt` ascendente.

#### Visibilidad vs permisos
- Ver un membership en este listado **no** implica poder administrarlo.
- Un `ADMIN` ve al `OWNER` y a otros `ADMIN`, pero no puede cambiarles el role ni el status (403 en `PATCH .../members/:membershipId/role`, `POST .../suspend` y `POST .../reactivate`).
- Un `ADMIN` solo puede administrar memberships `DEVELOPER` y `MEMBER`.
- El membership `OWNER` esta protegido: aparece en el listado, pero no puede degradarse, suspenderse ni reactivarse desde estos endpoints, ni siquiera por el propio `OWNER`. La transferencia de ownership no esta implementada.
- Las reglas administrativas son las documentadas en esos endpoints y no cambiaron.

#### Miembros suspendidos
- Un Membership `SUSPENDED` sigue perteneciendo a la organization: conserva su `id` (`membershipId`), su `role`, su `joinedAt` y su `user`.
- Por eso `OWNER`/`ADMIN` pueden suspender a un miembro, recargar este listado y seguir obteniendo su `membershipId` para reactivarlo, aunque ese miembro ya no aparezca en el directorio general.
- Aparecer aca no otorga acceso tenant: el usuario `SUSPENDED` sigue recibiendo 403 en todos los recursos scoped por esa organization, incluidos el directorio y este mismo endpoint.
- `GET /me/context` no cambio: sigue listando solo organizations donde el usuario tiene Membership `ACTIVE`, por lo que una organization donde esta `SUSPENDED` no aparece.
- Un Membership `LEFT` (abandono voluntario) **no** aparece en este listado: no se reactiva ni se le cambia el role desde la administracion. Vuelve unicamente si acepta una nueva invitacion (`LEFT -> ACTIVE`, ver `POST /organizations/:organizationId/leave`).

#### Proteccion tenant
- Orden de validacion: Membership `ACTIVE` del requester -> permiso `OWNER`/`ADMIN` -> query scoped por `organizationId`.
- Un usuario que no pertenece a la organization recibe 403, sin distinguir si la organization existe.

- Respuesta: array de `OrganizationMemberResponse`, el mismo contrato que el directorio. No expone `createdAt`, `updatedAt`, `user.isActive`, `user.roles` ni `password`.
```json
[
  {
    "id": "6b0c1d2e-3f40-4a51-9b62-7c8d9e0f1a23",
    "role": "OWNER",
    "status": "ACTIVE",
    "joinedAt": "2026-09-01T10:00:00.000Z",
    "user": {
      "id": "1a2b3c4d-5e6f-4071-8293-a4b5c6d7e8f9",
      "email": "owner@email.com",
      "fullName": "Owner Organization"
    }
  },
  {
    "id": "7f1a2b3c-4d5e-4f60-8a1b-2c3d4e5f6071",
    "role": "DEVELOPER",
    "status": "SUSPENDED",
    "joinedAt": "2026-09-06T20:00:00.000Z",
    "user": {
      "id": "4c0d3f5a-4d0d-4b0b-9d2a-8a4d1f0b2c31",
      "email": "usuario@email.com",
      "fullName": "Usuario Invitado"
    }
  }
]
```
- Errores:
  - 400 `organizationId` no es UUID
  - 401 sin token valido
  - 403 requester sin Membership en la organization, con Membership no `ACTIVE`, o con role `DEVELOPER`/`MEMBER`
- Fuera de alcance de este endpoint: paginacion, filtros configurables por `status` o `role`, busqueda, eliminacion de miembros, transferencia de ownership, salir de la organization (tiene endpoint propio: `POST /organizations/:organizationId/leave`), historial de antiguos miembros (`LEFT`) y auditoria.

### PATCH /organizations/:organizationId/members/:membershipId/role
- Auth: Usuario autenticado
- Permisos: solo Membership `ACTIVE` con role `OWNER` o `ADMIN` en esa organization. `DEVELOPER` y `MEMBER` reciben 403.
- Descripcion: Cambia el role de un miembro existente de la organization. No crea ni elimina memberships, no modifica `status` y no transfiere ownership.
- Parametros:
  - `organizationId` (path, UUID) -> si no es UUID, 400
  - `membershipId` (path, UUID) -> si no es UUID, 400
- Body:
```json
{
  "role": "DEVELOPER"
}
```
- Roles asignables por este endpoint: `ADMIN` | `DEVELOPER` | `MEMBER`. `OWNER` no es asignable -> 400.

#### Reglas OWNER
- puede modificar memberships con role `ADMIN`, `DEVELOPER` o `MEMBER`
- puede asignar `ADMIN`, `DEVELOPER` o `MEMBER`
- no puede asignar `OWNER` -> 400
- no puede modificar el membership `OWNER`, incluido el suyo propio -> 403

#### Reglas ADMIN
- puede modificar memberships con role `DEVELOPER` o `MEMBER`
- puede asignar `DEVELOPER` o `MEMBER`
- no puede modificar el membership `OWNER` -> 403
- no puede modificar otro membership `ADMIN` -> 403 (por la misma regla tampoco puede modificar el suyo, que tambien es ADMIN)
- no puede convertir a nadie en `ADMIN` -> 403
- no puede asignar `OWNER` -> 400

#### OWNER protegido
- El membership cuyo role actual es `OWNER` no puede modificarse desde este endpoint, sin importar quien sea el requester.
- Un OWNER tampoco puede quitarse a si mismo el role `OWNER` aca.
- La transferencia de ownership no esta implementada todavia y sera un flujo aparte.

#### Orden de validacion
1. Body valido (ValidationPipe global: `whitelist` + `forbidNonWhitelisted`): `role` debe ser `ADMIN`, `DEVELOPER` o `MEMBER` -> si no, 400. Esta validacion ocurre antes que cualquier regla de permisos o de tenant.
2. El requester debe tener Membership `ACTIVE` en `organizationId` -> si no, 403.
3. El requester debe ser `OWNER` o `ADMIN` -> si no, 403.
4. El membership objetivo debe existir **dentro de `organizationId`** -> si no, 404.
5. El membership objetivo debe estar `ACTIVE` -> si no, 409.
6. El membership objetivo no puede tener role `OWNER` -> si lo tiene, 403.
7. Reglas OWNER vs ADMIN sobre el role actual del objetivo y el role solicitado -> si no aplican, 403.

#### Role repetido (idempotencia)
- Si el miembro ya tiene el role solicitado, la respuesta es `200` con el objeto sin cambios y **no** se escribe en base.
- Se eligio idempotencia y no 409 porque es un PATCH de atributo, igual que `PATCH /organizations/:organizationId/workspace/modules/:id/active` y equivalentes. El 409 del proyecto se reserva para transiciones de estado invalidas (por ejemplo cancelar una invitacion que no esta `PENDING`) y aqui se usa solo para el membership objetivo no `ACTIVE`.

#### Proteccion tenant / anti-IDOR
- El membership objetivo **nunca** se busca solo por `membershipId`: la consulta siempre incluye `organization_id = :organizationId`.
- Un OWNER de la organization A no puede cambiar roles en la organization B:
  - si usa el `organizationId` de B en el path -> 403 (no tiene Membership ACTIVE en B)
  - si usa el `organizationId` de A con un `membershipId` de B -> 404 (ese membership no existe dentro de A)
- No se filtra existencia entre organizations: el 404 cross-tenant es identico al de un `membershipId` inexistente.

#### Concurrencia
- El UPDATE es condicional sobre el role previo y `status = ACTIVE`. Si otro request cambio el role en el medio, responde 409 y no pisa el cambio.

- Codigo de exito: `200`.
- Respuesta:
```json
{
  "id": "7f1a2b3c-4d5e-4f60-8a1b-2c3d4e5f6071",
  "role": "DEVELOPER",
  "status": "ACTIVE",
  "joinedAt": "2026-09-06T20:00:00.000Z",
  "user": {
    "id": "4c0d3f5a-4d0d-4b0b-9d2a-8a4d1f0b2c31",
    "email": "usuario@email.com",
    "fullName": "Usuario Invitado"
  }
}
```
- Errores:
  - 400 `role` ausente, con valor invalido, `OWNER`, o body con campos no permitidos
  - 400 `organizationId` o `membershipId` no son UUID
  - 401 sin token valido
  - 403 requester sin Membership en la organization, Membership no `ACTIVE`, role insuficiente, regla OWNER/ADMIN no cumplida, o membership objetivo `OWNER`
  - 404 membership inexistente o perteneciente a otra organization
  - 409 membership objetivo no `ACTIVE` (por ejemplo `SUSPENDED`), o cambio concurrente de role
- Fuera de alcance de este endpoint: transferencia de OWNER, eliminar miembros, salir de la organization (tiene endpoint propio: `POST /organizations/:organizationId/leave`), historial de roles y auditoria. Suspender y reactivar miembros tienen endpoints propios (`POST .../members/:membershipId/suspend` y `.../reactivate`) y no cambian el role.

### POST /organizations/:organizationId/members/:membershipId/suspend
### POST /organizations/:organizationId/members/:membershipId/reactivate
- Auth: Usuario autenticado
- Permisos: solo Membership `ACTIVE` con role `OWNER` o `ADMIN` en esa organization. `DEVELOPER` y `MEMBER` reciben 403.
- Descripcion: Cambia unicamente el `status` de un Membership existente.
  - `suspend`: `ACTIVE` -> `SUSPENDED`
  - `reactivate`: `SUSPENDED` -> `ACTIVE`
- No elimina el Membership, no lo recrea y no modifica `role`, `joinedAt`, `user` ni `organization`. Al reactivar, el miembro vuelve con exactamente el mismo role que tenia antes de la suspension.
- Parametros:
  - `organizationId` (path, UUID) -> si no es UUID, 400
  - `membershipId` (path, UUID) -> si no es UUID, 400
- Body: no llevan body.

#### Reglas OWNER
- puede suspender y reactivar memberships con role `ADMIN`, `DEVELOPER` o `MEMBER`
- no puede suspender ni reactivar el membership `OWNER`, incluido el suyo propio -> 403

#### Reglas ADMIN
- puede suspender y reactivar memberships con role `DEVELOPER` o `MEMBER`
- no puede suspender ni reactivar el membership `OWNER` -> 403
- no puede suspender ni reactivar otro membership `ADMIN` -> 403
- no puede suspender ni reactivar su propio membership -> 403 por la regla explicita de auto-modificacion (ver abajo)

#### Auto-modificacion prohibida
- Regla explicita: **ningun usuario puede suspender ni reactivar su propia Membership**, sin importar su role -> 403.
- Se evalua comparando el `user` del membership objetivo con el usuario autenticado (`targetMembership.user.id === requesterUser.id`), no se deduce de las reglas jerarquicas.
- Se aplica a `suspend` y a `reactivate`.
- Se evalua **antes** que la proteccion del OWNER, que el alcance OWNER/ADMIN y que la transicion de estado: un intento de auto-modificacion siempre responde 403, nunca 409.
  - Ejemplo: un ADMIN `ACTIVE` que intenta reactivar su propio membership recibe 403 (auto-modificacion), no 409 (ya esta `ACTIVE`).
- Un usuario `SUSPENDED` tampoco puede reactivarse a si mismo por otra via: su Membership no es `ACTIVE`, por lo que el requester ya es rechazado con 403.

#### OWNER protegido
- El membership cuyo role actual es `OWNER` no puede suspenderse ni reactivarse desde estos endpoints, sin importar quien sea el requester.
- La regla de auto-modificacion y la de OWNER protegido son independientes: el OWNER no puede auto-suspenderse por las dos razones, y un ADMIN tampoco alcanza a otros ADMIN.

#### Estado del requester
- El requester debe tener Membership `ACTIVE` en esa organization. Un OWNER o ADMIN `SUSPENDED` no puede administrar miembros -> 403.

#### Orden de validacion
1. `organizationId` y `membershipId` deben ser UUID -> si no, 400.
2. El requester debe tener Membership `ACTIVE` en `organizationId` -> si no, 403.
3. El requester debe ser `OWNER` o `ADMIN` -> si no, 403.
4. El membership objetivo debe existir **dentro de `organizationId`** -> si no, 404.
5. El membership objetivo no puede ser el del propio requester -> si lo es, 403.
6. El membership objetivo no puede tener role `OWNER` -> si lo tiene, 403.
7. Reglas OWNER vs ADMIN sobre el role actual del objetivo -> si no aplican, 403.
8. La transicion de estado debe ser valida -> si no, 409.

- Los permisos se evaluan **antes** que el estado: un requester sin alcance sobre el membership objetivo recibe 403 y no descubre si ese membership esta `ACTIVE` o `SUSPENDED`.

#### Transiciones invalidas
- Suspender un membership que ya esta `SUSPENDED` -> 409.
- Reactivar un membership que ya esta `ACTIVE` -> 409.
- Se usa 409 y no idempotencia 200 porque son transiciones de estado, igual que cancelar una invitacion que no esta `PENDING`. La idempotencia 200 del proyecto se reserva para PATCH de atributo, como `PATCH .../members/:membershipId/role`.

#### Efecto de la suspension
- No hay revocacion global del JWT: el token del usuario suspendido sigue siendo valido.
- El acceso tenant se corta igual, porque todo recurso scoped por organization exige Membership `ACTIVE`. Un usuario `SUSPENDED` en esa organization recibe 403 en, por ejemplo:
  - `GET /organizations/:organizationId`
  - `GET /organizations/:organizationId/members`
  - `GET /organizations/:organizationId/members/manage`
  - `GET /organizations/:organizationId/invitations`
  - toda ruta `/organizations/:organizationId/workspace/...` (modules, components, tags, discussions, mensajes, asignaciones y contexto)
- El usuario global no se modifica: sigue accediendo con normalidad a otras organizations donde tenga Membership `ACTIVE`.
- `GET /me/context` deja de listar esa organization mientras el Membership este `SUSPENDED`, porque el contexto ya se construye solo con memberships `ACTIVE` (no requirio cambios). Las invitaciones pendientes del usuario no se ven afectadas.
- El membership suspendido **desaparece del directorio** `GET /organizations/:organizationId/members` para todos los roles, incluido el `OWNER`, porque el directorio solo lista memberships `ACTIVE`.
- El mismo membership **sigue apareciendo** en el listado administrativo `GET /organizations/:organizationId/members/manage`, con `status: "SUSPENDED"` y su `membershipId` intacto, de modo que `OWNER`/`ADMIN` puedan reactivarlo despues de recargar. Al reactivarlo vuelve a aparecer en el directorio.
- Los datos creados por el usuario (discussions, mensajes, asignaciones) no se modifican ni se eliminan.

#### Proteccion tenant / anti-IDOR
- El membership objetivo **nunca** se busca solo por `membershipId`: la consulta siempre incluye `organization_id = :organizationId`.
- Un OWNER de la organization A no puede suspender ni reactivar memberships de la organization B:
  - si usa el `organizationId` de B en el path -> 403 (no tiene Membership ACTIVE en B)
  - si usa el `organizationId` de A con un `membershipId` de B -> 404 (ese membership no existe dentro de A)
- No se filtra existencia entre organizations: el 404 cross-tenant es identico al de un `membershipId` inexistente.

#### Concurrencia
- El UPDATE es condicional sobre el status esperado (`ACTIVE` para suspender, `SUSPENDED` para reactivar) y escribe unicamente la columna `status`.
- Si otro request cambio el status en el medio, responde 409 y no pisa el cambio.

- Codigo de exito: `201` (comportamiento por defecto de Nest para POST en este proyecto, igual que `POST .../invitations/:invitationId/cancel`).
- Respuesta: mismo contrato seguro que `PATCH .../members/:membershipId/role`. No devuelve la entidad `user` completa.
```json
{
  "id": "7f1a2b3c-4d5e-4f60-8a1b-2c3d4e5f6071",
  "role": "DEVELOPER",
  "status": "SUSPENDED",
  "joinedAt": "2026-09-06T20:00:00.000Z",
  "user": {
    "id": "4c0d3f5a-4d0d-4b0b-9d2a-8a4d1f0b2c31",
    "email": "usuario@email.com",
    "fullName": "Usuario Invitado"
  }
}
```
- Errores:
  - 400 `organizationId` o `membershipId` no son UUID
  - 401 sin token valido
  - 403 requester sin Membership en la organization, Membership del requester no `ACTIVE`, role insuficiente, membership objetivo es el del propio requester, membership objetivo `OWNER`, o regla OWNER/ADMIN no cumplida
  - 404 membership inexistente o perteneciente a otra organization
  - 409 transicion invalida (`ACTIVE -> ACTIVE`, `SUSPENDED -> SUSPENDED`) o cambio concurrente de status
- Fuera de alcance de estos endpoints: eliminar Membership, salir de la organization (tiene endpoint propio: `POST /organizations/:organizationId/leave`, que lleva la Membership a `LEFT`; una Membership `LEFT` no se suspende ni se reactiva desde aca -> 409), transferencia de OWNER, cambio de role, historial/auditoria y notificaciones.

### POST /organizations/:organizationId/leave
- Auth: Usuario autenticado
- Permisos: cualquier Membership `ACTIVE` con role `ADMIN`, `DEVELOPER` o `MEMBER` en esa organization. El `OWNER` no puede abandonar (409, ver abajo).
- Descripcion: Abandono **voluntario** de la organization por el propio usuario autenticado. Cambia unicamente el `status` de su Membership: `ACTIVE` -> `LEFT`.
- No elimina la Membership ni ningun dato: `LEFT` conserva `id` (`membershipId`), `role`, `joinedAt`, `user` y `organization`, y no toca discussions, mensajes, asignaciones, `createdBy`, `author` ni auditoria. La razon de `LEFT` es conservar identidad e historial y permitir un reingreso posterior.
- Actua **siempre** sobre la Membership del usuario del JWT en el `organizationId` del path. No existe forma de abandonar en nombre de otro usuario.
- Parametros:
  - `organizationId` (path, UUID) -> si no es UUID, 400
- Body: no lleva body. No recibe `membershipId`, `userId`, `role` ni `status`.

#### Estados de Membership
| Status      | Significado                                                   | Acceso tenant | Directorio | Administracion | `/me/context` |
| ----------- | ------------------------------------------------------------- | ------------- | ---------- | -------------- | ------------- |
| `ACTIVE`    | pertenece actualmente a la organization                       | Si            | Si         | Si             | Si            |
| `SUSPENDED` | acceso suspendido administrativamente (`POST .../suspend`)    | No (403)      | No         | Si             | No            |
| `LEFT`      | el propio usuario abandono voluntariamente (`POST .../leave`) | No (403)      | No         | No             | No            |

#### Orden de validacion
1. `organizationId` debe ser UUID -> si no, 400.
2. El usuario autenticado debe tener Membership (de cualquier status) en `organizationId` -> si no, 403. Es el mismo 403 que recibe en cualquier recurso tenant y no revela si la organization existe.
3. La Membership debe estar `ACTIVE` -> si esta `SUSPENDED` o `LEFT`, 409 (transicion invalida).
4. El role no puede ser `OWNER` -> si lo es, 409.
5. UPDATE condicional `ACTIVE -> LEFT` -> si otro request cambio el status o el role en el medio, 409.

#### OWNER protegido
- El `OWNER` no puede abandonar la organization mientras siga siendo `OWNER`: responde 409 con el mensaje `OWNER cannot leave the organization: ownership must be transferred first`. Su Membership no se modifica.
- La transferencia de ownership no esta implementada y sera un flujo aparte. Mientras tanto se mantiene un unico `OWNER` por organization, que sigue protegido por las reglas existentes de `suspend`/`reactivate` y de cambio de role (nadie recibe `OWNER` ni lo pierde desde esos endpoints).

#### Transiciones invalidas
- `SUSPENDED -> LEFT`: 409 (`Membership cannot be left because its status is SUSPENDED`). Un usuario suspendido no puede "salir" para esquivar la suspension: el `status` de una Membership suspendida solo lo cambia la administracion (`POST .../reactivate`).
- `LEFT -> LEFT`: 409 (`Membership cannot be left because its status is LEFT`). Abandonar no es idempotente: se usa 409 y no 200, igual que suspender un membership ya suspendido o cancelar una invitacion que no esta `PENDING`.
- En estos dos casos se responde 409 y no 403 porque el usuario **si** tiene una Membership en la organization; lo que falla es la transicion de estado. El 403 se reserva para quien no tiene Membership.

#### Efecto de abandonar
- No hay revocacion global del JWT: el token sigue siendo valido para otras organizations.
- El acceso tenant a esa organization se corta de inmediato, exactamente igual que para alguien que nunca pertenecio, porque todo recurso scoped por organization exige Membership `ACTIVE` (`requireActiveMembership`, sin excepciones para `LEFT`). El usuario `LEFT` recibe 403 en, por ejemplo:
  - `GET /organizations/:organizationId`
  - `GET /organizations/:organizationId/members` y `.../members/manage`
  - `GET /organizations/:organizationId/invitations` y `POST /organizations/:organizationId/invitations`
  - toda ruta `/organizations/:organizationId/workspace/...` (modules, components, tags, discussions, mensajes, asignaciones y contexto)
  - `POST /organizations/:organizationId/leave` responde 409 y no 403, porque la Membership existe (ver arriba).
- `GET /me/context` y `GET /organizations/me` dejan de listar esa organization: ambos se construyen solo con memberships `ACTIVE` (no requirio cambios). La organization abandonada ya no puede seleccionarse como organization activa. Las invitaciones pendientes del usuario no se ven afectadas.
- El membership `LEFT` **desaparece del directorio** `GET .../members` y **tampoco aparece en la administracion** `GET .../members/manage`: a diferencia de `SUSPENDED`, quien se fue por decision propia no se administra (no existe reactivacion administrativa de `LEFT`). Un historial de antiguos miembros seria otra vista, fuera de alcance.
- El usuario `LEFT` deja de ser asignable como developer (`GET .../workspace/developers` y las asignaciones ya exigian Membership `ACTIVE`) y deja de recibir push de esa organization (mismo filtro).
- Los datos creados por el usuario (discussions, mensajes, asignaciones existentes) no se modifican ni se eliminan.

#### Reingreso: nueva invitacion (LEFT -> ACTIVE)
- Un usuario `LEFT` **puede volver a ser invitado** con `POST /organizations/:organizationId/invitations` (OWNER/ADMIN). Un usuario `ACTIVE` o `SUSPENDED` no (409, ver ese endpoint).
- Al aceptar la nueva invitacion (`POST /organization-invitations/:token/accept`) **no se crea una segunda Membership**: se reutiliza la Membership `LEFT` existente (mismo `membershipId`), que pasa a `ACTIVE` con el `role` de la nueva invitacion. El role anterior no se conserva.
  - Ejemplo: `DEVELOPER / LEFT` + nueva invitacion `MEMBER` -> `MEMBER / ACTIVE`.
- `joinedAt` **no se modifica** al reingresar: sigue representando la primera incorporacion a la organization, la misma semantica que preservan `suspend`/`reactivate` y la que ya exponen el directorio y `/me/context`. No existe `leftAt`.
- Ver detalles y concurrencia en `POST /organization-invitations/:token/accept`.

#### Proteccion tenant / anti-IDOR
- La organization sale exclusivamente de `:organizationId` y el usuario afectado exclusivamente del JWT. No hay parametro ni body con el que abandonar la Membership de otro usuario.
- La Membership se busca siempre por `user_id = usuario autenticado` **y** `organization_id = :organizationId`, y el UPDATE se hace sobre ese `id` concreto.
- Un usuario que no pertenece a la organization recibe 403 sin distinguir si la organization existe.

#### Concurrencia
- El UPDATE es condicional sobre `status = ACTIVE` **y** el `role` leido (mismo enfoque que `suspend`/`reactivate` y que el cambio de role), y escribe unicamente la columna `status`.
- Si entre la lectura y el UPDATE otro request suspendio al usuario o le cambio el role, responde 409 (`Membership was modified concurrently, retry the operation`) y no pisa ese cambio. Dos `leave` concurrentes producen un unico `ACTIVE -> LEFT`; el otro recibe 409.

- Codigo de exito: `201` (comportamiento por defecto de Nest para POST en este proyecto, igual que `POST .../members/:membershipId/suspend`).
- Respuesta: mismo contrato `OrganizationMemberResponse` que `suspend`/`reactivate`, ya con `status: "LEFT"`. No devuelve la entidad `user` completa.
```json
{
  "id": "7f1a2b3c-4d5e-4f60-8a1b-2c3d4e5f6071",
  "role": "MEMBER",
  "status": "LEFT",
  "joinedAt": "2026-09-06T20:00:00.000Z",
  "user": {
    "id": "4c0d3f5a-4d0d-4b0b-9d2a-8a4d1f0b2c31",
    "email": "usuario@email.com",
    "fullName": "Usuario Invitado"
  }
}
```
- Errores:
  - 400 `organizationId` no es UUID
  - 401 sin token valido
  - 403 el usuario autenticado no tiene Membership en la organization
  - 409 Membership `SUSPENDED` o `LEFT` (transicion invalida), role `OWNER`, o cambio concurrente de status/role
- Fuera de alcance de este endpoint: transferencia de OWNER, que el OWNER abandone, eliminacion fisica de Membership, eliminacion de la organization, reactivacion administrativa de `LEFT`, historial/pantalla de antiguos miembros, `leftAt`, notificaciones por email y cambios en el frontend.

### POST /organizations/:organizationId/invitations
- Auth: Usuario autenticado
- Descripcion: Crea una invitacion **interna** dirigida a un usuario registrado de TeamFlow. Solo roles OWNER y ADMIN pueden crear invitaciones.
- Body:
```json
{
  "userId": "4c0d3f5a-4d0d-4b0b-9d2a-8a4d1f0b2c31",
  "role": "MEMBER"
}
```
- Validaciones:
  - el requester debe tener Membership `ACTIVE` en la organization -> si no, 403
  - solo OWNER o ADMIN pueden invitar -> si no, 403
  - `userId` debe ser un UUID valido y existir -> 400 / 404
  - no se puede invitar al propio usuario autenticado -> 400
  - `role` permitido: ADMIN | DEVELOPER | MEMBER. `OWNER` no es invitable -> 400
  - el usuario invitado no puede tener Membership `ACTIVE` en esa organization -> 409 (`User already belongs to this organization`)
  - el usuario invitado no puede tener Membership `SUSPENDED` en esa organization -> 409 (`User has a suspended membership in this organization; reactivate it instead of inviting again`): la reactivacion es administrativa (`POST .../members/:membershipId/reactivate`), no se hace por invitacion
  - el usuario invitado **si** puede tener Membership `LEFT` (abandono voluntario con `POST /organizations/:organizationId/leave`): la invitacion se crea normalmente y, al aceptarla, esa Membership se reutiliza (`LEFT -> ACTIVE`, ver `POST /organization-invitations/:token/accept`)
  - no puede existir otra invitacion `PENDING` vigente para ese usuario en esa organization -> 409 (`There is already a pending invitation for this user in this organization`). Cuentan las invitaciones internas del usuario y las legacy `PENDING` con su email (normalizado). Las `CANCELLED`, `EXPIRED`, `REJECTED` y `ACCEPTED`, y las `PENDING` ya vencidas, no impiden volver a invitar (las vencidas se marcan `EXPIRED` en ese momento).
- Concurrencia (Prompt 55):
  - la verificacion de Membership, la de duplicados y el alta ocurren en una transaccion serializada por usuario invitado + organization (el mismo advisory lock que la aceptacion; ver "Concurrencia de invitaciones"). Dos creaciones simultaneas para el mismo usuario y organization (por ejemplo OWNER y ADMIN a la vez, en la misma o en distintas instancias del backend) terminan con **una** invitacion `PENDING`: una responde 201 y las demas 409 `There is already a pending invitation for this user in this organization`, en cualquier orden de llegada. Antes podian quedar dos `PENDING`.
  - si el usuario acepta otra invitacion de esa organization mientras se crea esta, la creacion ve la Membership ya confirmada y responde 409 `User already belongs to this organization`.
  - invitaciones del mismo usuario a organizations distintas no se esperan entre si.
  - si la organization se elimina mientras se crea la invitacion, responde 403 `User does not belong to this organization` (igual que despues de eliminarla) y no se crea nada. Antes respondia 500 (violacion de FK).
- Notas:
  - `token` se genera de forma criptograficamente segura
  - `expiresAt` se define automaticamente (7 dias)
  - la invitacion queda asociada a `invitedUser`; `email` se completa con el email del usuario invitado solo por historico/compatibilidad
  - por ahora no envia email (la invitacion es interna)
- Respuesta:
```json
{
  "id": "9a0b1c2d-3e4f-4a5b-8c7d-6e5f4a3b2c1d",
  "organizationId": "2b8e1e6c-19a5-4a7c-9f3e-9d1b2a7c4e10",
  "invitedUser": {
    "id": "4c0d3f5a-4d0d-4b0b-9d2a-8a4d1f0b2c31",
    "email": "usuario@email.com",
    "fullName": "Usuario Invitado"
  },
  "email": "usuario@email.com",
  "role": "MEMBER",
  "status": "PENDING",
  "token": "d1f0...c9",
  "expiresAt": "2026-09-13T20:00:00.000Z",
  "acceptedAt": null,
  "createdAt": "2026-09-06T20:00:00.000Z"
}
```

### GET /organizations/:organizationId/invitations
- Auth: Usuario autenticado
- Permisos: solo Membership `ACTIVE` con role `OWNER` o `ADMIN` en esa organization. `MEMBER` y `DEVELOPER` reciben 403.
- Descripcion: Vista administrativa de las invitaciones **de la organization** (todas, sin filtrar por estado), para que el frontend pueda mostrar PENDING / ACCEPTED / REJECTED / EXPIRED / CANCELLED. `REJECTED` (Prompt 51) indica que el destinatario la rechazo con `POST /organization-invitations/:token/reject`; ver "Estados y transiciones de invitaciones".
- Parametros:
  - `organizationId` (path, UUID) -> si no es UUID, 400
- Orden: `createdAt DESC` (mas recientes primero).
- Expiradas:
  - Antes de listar, las invitaciones `PENDING` con `expiresAt <= now` de esa organization se actualizan a `EXPIRED` (misma regla que usa `/organization-invitations/me`).
  - Por lo tanto una invitacion vencida nunca figura como `PENDING`.
- Notas de respuesta:
  - No devuelve `token`: es un endpoint administrativo y el token solo lo necesita el usuario invitado para aceptar.
  - `invitedUser` es `null` solo en invitaciones legacy creadas unicamente con email; en ese caso el campo `email` sigue identificando al destinatario.
- Errores:
  - 401 sin token valido
  - 403 si no hay Membership en la organization, si no esta `ACTIVE`, o si el role no es OWNER/ADMIN
- Respuesta:
```json
[
  {
    "invitationId": "9a0b1c2d-3e4f-4a5b-8c7d-6e5f4a3b2c1d",
    "invitedUser": {
      "id": "4c0d3f5a-4d0d-4b0b-9d2a-8a4d1f0b2c31",
      "email": "usuario@email.com",
      "fullName": "Usuario Invitado"
    },
    "email": "usuario@email.com",
    "role": "MEMBER",
    "status": "PENDING",
    "expiresAt": "2026-09-13T20:00:00.000Z",
    "acceptedAt": null,
    "createdAt": "2026-09-06T20:00:00.000Z"
  }
]
```

### POST /organizations/:organizationId/invitations/:invitationId/cancel
- Auth: Usuario autenticado
- Permisos: solo Membership `ACTIVE` con role `OWNER` o `ADMIN` en esa organization.
- Descripcion: Cancela una invitacion `PENDING` de esa organization. Cambia `status` a `CANCELLED`.
- Parametros:
  - `organizationId` (path, UUID)
  - `invitationId` (path, UUID)
- Body: no lleva body.
- Validaciones (en este orden):
  1. el requester debe tener Membership `ACTIVE` en `organizationId` -> si no, 403
  2. el requester debe ser OWNER o ADMIN -> si no, 403
  3. la invitacion debe existir **y pertenecer a `organizationId`** -> si no, 404
  4. la invitacion debe estar `PENDING` -> si no, 409
- Efectos:
  - `status` pasa a `CANCELLED`
  - no se elimina fisicamente el registro (queda historico)
  - no se crea ni modifica ningun Membership
  - una invitacion `ACCEPTED`, `REJECTED`, `EXPIRED` o `CANCELLED` no puede cancelarse -> 409 (`Invitation cannot be cancelled because its status is <status>`)
  - si el destinatario la acepta o rechaza mientras se cancela, gana la operacion que se confirma primero y la cancelacion responde 409 (`Invitation is no longer pending and cannot be cancelled`); ver "Concurrencia de invitaciones"
- Expiradas:
  - Antes de resolver la cancelacion se aplica la misma regla de expiracion que en el listado. Una invitacion `PENDING` vencida pasa a `EXPIRED` y su cancelacion responde 409, no 200.
- Codigo de exito: `201` (comportamiento por defecto de Nest para POST en este proyecto, igual que `/organization-invitations/:token/accept`).
- Respuesta: mismo objeto que el listado, ya con `status: "CANCELLED"`.
```json
{
  "invitationId": "9a0b1c2d-3e4f-4a5b-8c7d-6e5f4a3b2c1d",
  "invitedUser": {
    "id": "4c0d3f5a-4d0d-4b0b-9d2a-8a4d1f0b2c31",
    "email": "usuario@email.com",
    "fullName": "Usuario Invitado"
  },
  "email": "usuario@email.com",
  "role": "MEMBER",
  "status": "CANCELLED",
  "expiresAt": "2026-09-13T20:00:00.000Z",
  "acceptedAt": null,
  "createdAt": "2026-09-06T20:00:00.000Z"
}
```

### Comportamiento tenant / anti-IDOR de invitaciones de organization
Aplica a `GET /organizations/:organizationId/invitations` y a `POST /organizations/:organizationId/invitations/:invitationId/cancel`.

- La invitacion **nunca** se busca solo por `invitationId`: la consulta siempre incluye `organization_id = :organizationId`.
- Un OWNER de la organization A no puede ver ni cancelar invitaciones de la organization B:
  - si usa el `organizationId` de B en el path -> 403 (no tiene Membership ACTIVE en B)
  - si usa el `organizationId` de A con un `invitationId` de B -> 404 (esa invitacion no existe dentro de A)
- No se filtra existencia entre organizations: la respuesta 404 es identica a la de un `invitationId` inexistente.

### DELETE /organizations/:organizationId
- Auth: Usuario autenticado
- Permisos: Membership `ACTIVE` con role `OWNER` en `:organizationId` **y** una SecurityVerification `DELETE_ORGANIZATION` ya verificada (ver "Security Verifications"). `ADMIN`, `DEVELOPER` y `MEMBER` no pueden eliminar. Nunca se usa el rol global del `User`.
- Descripcion: Elimina **definitivamente** la organization y todos los datos que le pertenecen. **Es irreversible**: no hay soft-delete, papelera ni restauracion. Los usuarios (cuentas globales) nunca se eliminan.
- Parametros:
  - `organizationId` (path, UUID) -> si no es UUID, 400
- Body: no lleva body y no se lee. No recibe `userId`, `ownerId`, `verificationId`, `code`, `email` ni `organizationId`: el usuario sale del JWT, la organization del path y la autorizacion se busca internamente por usuario + organization + purpose `DELETE_ORGANIZATION`. El codigo no se vuelve a enviar.
- Codigo de exito: `204 No Content`, sin body. Es el primer endpoint del proyecto que responde 204: el recurso dejo de existir y no hay nada que devolver (los `DELETE` existentes eliminan relaciones o mensajes y devuelven un JSON de confirmacion; este no devuelve la organization eliminada).

#### Flujo completo
1. `POST /organizations/:organizationId/security-verifications` con `{ "purpose": "DELETE_ORGANIZATION" }` -> el codigo llega al email del OWNER.
2. `POST /organizations/:organizationId/security-verifications/:verificationId/verify` con el codigo -> `VERIFIED`, valida 10 minutos (`authorizationExpiresAt`).
3. `DELETE /organizations/:organizationId` dentro de esos 10 minutos -> 204. La autorizacion se consume (uso unico).

#### Orden de validacion
1. JWT valido -> si no, 401.
2. `organizationId` UUID -> si no, 400.
3. Membership del usuario en `organizationId` -> si no existe, 403 (`User does not belong to this organization`). Mismo 403 para una organization inexistente, una organization ajena o una ya eliminada.
4. Membership `ACTIVE` -> si esta `SUSPENDED` o `LEFT`, 403 (`Membership is not active`).
5. Role `OWNER` -> si no, 403 (`Only OWNER can delete the organization`).
6. Transaccion:
   1. Bloquea la fila de la organization (`SELECT ... FOR UPDATE`). Si otro DELETE concurrente ya la elimino, 403 (`User does not belong to this organization`, igual que un segundo DELETE).
   2. Consume la autorizacion con `SecurityVerificationsService.consumeAuthorization(..., manager)`: UPDATE condicional `VERIFIED -> CONSUMED` sobre usuario + organization + `DELETE_ORGANIZATION` con `authorizationExpiresAt > now`. Si no hay una autorizacion utilizable, 403 (`A verified DELETE_ORGANIZATION security verification is required`) y no se borra nada.
   3. Bloquea las discussions de la organization (`FOR UPDATE`) y lee los adjuntos de Cloudinary de sus mensajes.
   4. Borra los datos en orden (ver abajo) y por ultimo la organization.
   5. Commit.
7. Despues del commit: limpieza de adjuntos en Cloudinary (ver "Almacenamiento externo").

#### SecurityVerification requerida
- Tiene que existir una verificacion del usuario autenticado, para esa organization, purpose `DELETE_ORGANIZATION`, status `VERIFIED`, con `authorizationExpiresAt` vigente. Una `VERIFIED` no esta consumida ni invalidada por definicion (esos son otros status).
- Se rechaza con 403 (`A verified DELETE_ORGANIZATION security verification is required`) cuando:
  - nunca se pidio un codigo;
  - el codigo se pidio pero no se verifico (`PENDING`);
  - la autorizacion vencio (`authorizationExpiresAt` pasado), aunque todavia figure `VERIFIED`;
  - fue reemplazada por un codigo nuevo (`SUPERSEDED`), bloqueada (`LOCKED`) o ya consumida (`CONSUMED`);
  - la verificacion es de otra organization (aunque el usuario tambien sea OWNER alli) o de otro usuario.
- Decision de status: 403 y no 409 porque el OWNER esta autenticado pero todavia no autorizado para esta operacion; la autorizacion reforzada es parte de la autorizacion, no un conflicto con el estado de la organization. Se distingue del 403 de role por el mensaje. La salida es pedir y verificar un codigo nuevo.
- Se consume **dentro** de la transaccion del borrado, nunca antes: si el borrado falla y hay rollback, la verificacion vuelve a quedar `VERIFIED` y puede reintentarse mientras siga vigente.

#### Datos eliminados (tenant-owned)
Orden real de borrado, hijos antes que padres segun las FKs. Todos los pasos estan scoped por la organization (directo por `organization_id` o via sus discussions/catalogos):

| # | Tabla | Que es |
| - | ----- | ------ |
| 1 | `discussion_message_idempotency_keys` | claves de idempotencia de los envios y de la creacion de discussions |
| 2 | `discussion_messages` | mensajes de las discussions (texto y adjuntos) |
| 3 | `discussion_read_states` | estado leido/no leido por usuario |
| 4 | `discussion_assignments` | asignaciones discussion <-> usuario (se borra el vinculo, nunca el usuario) |
| 5 | `discussion_work_modules` | contexto discussion <-> WorkModule |
| 6 | `discussion_components` | contexto discussion <-> Component |
| 7 | `discussion_tags` | contexto discussion <-> Tag |
| 8 | `discussions` | discussions |
| 9 | `work_module_components` | relacion WorkModule <-> Component |
| 10 | `work_modules` | WorkModules |
| 11 | `components` | Components |
| 12 | `tags` | Tags |
| 13 | `organization_invitations` | todas las invitaciones, cualquier status (`PENDING`, `ACCEPTED`, `REJECTED`, `EXPIRED`, `CANCELLED`) |
| 14 | `memberships` | todas las memberships, cualquier role (`OWNER`, `ADMIN`, `DEVELOPER`, `MEMBER`) y status (`ACTIVE`, `SUSPENDED`, `LEFT`) |
| 15 | `security_verifications` | todas las verificaciones de la organization, incluida la recien consumida |
| 16 | `organizations` | la organization |

- Las tablas intermedias de contexto (5-7 y 9) se limpian tanto por el lado de la discussion/WorkModule como por el del catalogo: su FK hacia `work_modules`, `components` y `tags` es `NO ACTION` y un vinculo que apuntara a un catalogo de esta organization bloquearia el borrado.
- Las FKs `ON DELETE CASCADE` existentes hacia `organizations` y `discussions` no se modificaron; quedan como red de seguridad, pero el borrado no depende de ellas.
- Las tablas legacy `discussion_applications` y `discussion_indicators` (sin entidad, de la terminologia anterior) caen por su `ON DELETE CASCADE` hacia `discussions`.

#### Datos globales conservados
- `users`: nunca se ejecuta un DELETE sobre usuarios, aunque solo pertenecieran a esta organization. Siguen pudiendo iniciar sesion y conservan sus memberships e invitaciones de otras organizations.
- `user_devices` (tokens FCM): pertenecen al usuario, no a la organization.
- Memberships, invitations, verificaciones y datos de Workspace de **otras** organizations, incluidas las de los mismos usuarios.
- Las tablas legacy `applications` / `indicators` (y `application_indicators`) no tienen `organization_id`: no son atribuibles a ninguna organization y no se tocan.

#### Almacenamiento externo (Cloudinary)
- Los adjuntos de mensajes se suben a Cloudinary y el mensaje guarda `cloudinary_public_id`. El `resource_type` no se persiste: se deduce del `type` del mensaje (mismo mapeo que `DELETE .../messages/:messageId`). Nunca se deduce nada desde `file_url`.
- Un borrado externo no puede deshacerse con un rollback, por eso:
  1. dentro de la transaccion se leen `publicId` y `resource_type` de los adjuntos (con las discussions bloqueadas: ningun adjunto subido en paralelo queda afuera);
  2. se borran los datos y se hace commit;
  3. **despues del commit** se borran los assets en Cloudinary, de a 5 en paralelo, sin demorar la response.
- Si la limpieza falla (Cloudinary caido, no configurado o respuesta distinta de `ok` / `not found`), la organization **ya esta eliminada** y la response sigue siendo 204: no se intenta reconstruir nada. Cada asset no borrado queda registrado en el log del servidor como `Orphaned Cloudinary asset after organization deletion` con `organizationId`, `messageId`, `publicId` y `resourceType`, mas un resumen con la cantidad de fallos. Ese log es el unico registro del asset huerfano (la fila del mensaje ya no existe); la limpieza se reintenta manualmente desde Cloudinary con esos datos. No hay reintento automatico.

#### Proteccion tenant / anti-IDOR
| Caso | Respuesta |
| ---- | --------- |
| organization inexistente | 403 `User does not belong to this organization` |
| organization existente, usuario sin Membership | 403 `User does not belong to this organization` |
| organization ya eliminada (segundo DELETE) | 403 `User does not belong to this organization` |
| Membership `SUSPENDED` o `LEFT` | 403 `Membership is not active` |
| `MEMBER`, `DEVELOPER` o `ADMIN` | 403 `Only OWNER can delete the organization` |
| `OWNER` sin autorizacion utilizable | 403 `A verified DELETE_ORGANIZATION security verification is required` |
| `OWNER` con autorizacion `VERIFIED` vigente | 204 |

- Inexistente, ajena y ya eliminada responden exactamente lo mismo: el endpoint no permite descubrir si una organization existe. Se eligio 403 (y no 404) porque es la respuesta de todos los recursos tenant del proyecto para "sin Membership"; responder 404 solo cuando no existe revelaria la existencia de las organizations ajenas.
- La organization sale exclusivamente del path, el usuario del JWT y la autorizacion se busca por ambos: una verificacion de otra organization o de otro usuario nunca sirve.

#### Segundo DELETE
- No finge exito: la organization y la Membership del OWNER ya no existen, asi que responde 403 `User does not belong to this organization`, igual que para cualquier organization a la que el usuario no pertenece.

#### Concurrencia
- **Dos DELETE simultaneos**: el primero bloquea la organization (`FOR UPDATE`); el segundo espera, y al obtener el lock la fila ya no existe -> 403. Ademas la autorizacion se consume con un UPDATE condicional: aunque ambos llegaran a consumir, solo uno obtiene la fila.
- **Dos consumos de la misma verificacion**: UPDATE condicional `VERIFIED -> CONSUMED`; solo uno afecta la fila, el otro recibe 403. Uso unico garantizado.
- **DELETE mientras se crea una discussion, una invitacion, un catalogo, una membership (aceptar invitacion) o se pide un codigo**: todo INSERT que referencia la organization toma un lock de clave sobre su fila, incompatible con el `FOR UPDATE`. Si el INSERT llego antes, el DELETE espera su commit y luego tambien borra lo creado; si llego despues, espera al DELETE y falla por FK (la organization ya no existe) con error del servidor, sin dejar datos parciales.
- **DELETE mientras se postea un mensaje, un adjunto, un read state o una asignacion**: las discussions quedan bloqueadas antes de leer los adjuntos; esos INSERT esperan y luego fallan por FK. Un adjunto subido a Cloudinary por un mensaje que falla se borra en el flujo de subida existente.
- **DELETE mientras se modifica una Membership** (cambio de role, suspend/reactivate, leave): el UPDATE y el DELETE se serializan por el lock de fila; si el DELETE gana, el UPDATE condicional afecta 0 filas y responde 409 como hoy.
- **DELETE mientras se acepta o se crea una invitacion** (Prompt 55): aceptar y crear toman primero la fila de la organization con `FOR KEY SHARE`, que el DELETE bloquea con `FOR UPDATE`, asi que siempre se bloquean en el mismo orden (organization y despues invitacion) y no hay deadlock.
  - si la aceptacion llega primero, termina (201) y el DELETE, que la esperaba, borra despues la Membership creada y la invitacion (204).
  - si el DELETE llega primero, la aceptacion espera y, cuando el DELETE confirma, responde 404 `Invitation not found` (la invitacion ya no existe); la creacion de una invitacion responde 403 `User does not belong to this organization`.
  - antes, la aceptacion bloqueaba la invitacion y recien pedia la organization al insertar la Membership, mientras el DELETE tenia la organization y esperaba la invitacion: PostgreSQL detectaba el deadlock y abortaba una de las dos (la aceptacion respondia 500, o el DELETE 409). Una invitacion creada durante el DELETE respondia 500 por la FK. En todos los casos la integridad se conservaba (rollback completo).
- Si Postgres detecta un deadlock con otra operacion (ya no con aceptar o crear invitaciones), la transaccion hace rollback completo (la verificacion sigue `VERIFIED`) y responde 409 `Organization was modified concurrently, retry the operation`.

#### Efecto sobre otros endpoints
- `GET /me/context` y `GET /organizations/me`: la organization deja de aparecer para todos sus ex-miembros porque sus memberships ya no existen. No cambio el contrato.
- `GET /organization-invitations/me` y `pendingInvitations` de `/me/context`: las invitaciones `PENDING` a la organization eliminada desaparecen (se borraron). Su token responde 404 en `POST /organization-invitations/:token/accept`.
- Toda ruta `/organizations/:organizationId/...` de la organization eliminada responde 403 (sin Membership).
- El JWT no se revoca: sigue siendo valido para las demas organizations del usuario.

#### Auditoria
- La SecurityVerification consumida se elimina junto con la organization (paso 15), asi que no queda en base ningun registro de quien elimino la organization ni cuando. Como rastro minimo, el servidor registra en su log `Organization deleted organizationId=... deletedBy=<userId>` con la cantidad de filas borradas por tabla. Un historial/auditoria persistente queda fuera de alcance (deuda tecnica).

- Errores:
  - 400 `organizationId` no es UUID
  - 401 sin token valido
  - 403 `User does not belong to this organization` (sin Membership, organization inexistente o ya eliminada)
  - 403 `Membership is not active` (Membership `SUSPENDED` o `LEFT`)
  - 403 `Only OWNER can delete the organization` (`ADMIN`, `DEVELOPER`, `MEMBER`)
  - 403 `A verified DELETE_ORGANIZATION security verification is required` (sin verificacion, `PENDING`, vencida, reemplazada, bloqueada, consumida o de otra organization)
  - 409 `Organization was modified concurrently, retry the operation` (deadlock detectado; no se borro nada)
- Fuera de alcance: transferencia de OWNER, soft-delete, restauracion/papelera, auditoria persistente, eliminacion de usuarios o de la cuenta, reintento automatico de la limpieza de Cloudinary.

## Security Verifications (operaciones sensibles)

Mecanismo reutilizable para confirmar operaciones sensibles con un codigo de 6 digitos enviado al email del usuario autenticado. Cada verificacion queda ligada a **usuario + organization + purpose**: un codigo pedido para eliminar la organization A no sirve para la organization B, ni para otro usuario, ni para otro purpose.

Por ahora solo existe el purpose `DELETE_ORGANIZATION`. Estos endpoints solo dejan una autorizacion verificada; la operacion que la consume es `DELETE /organizations/:organizationId` (ver "Verificar vs consumir").

### Purposes
| Purpose               | Permiso para solicitar y verificar                       |
| --------------------- | -------------------------------------------------------- |
| `DELETE_ORGANIZATION` | Membership `ACTIVE` con role `OWNER` en `:organizationId` |

Se usa siempre la Membership de la organization del path, nunca el rol global del `User`.

### Estados
| Status       | Significado                                                                                      | Abierta |
| ------------ | ------------------------------------------------------------------------------------------------ | ------- |
| `PENDING`    | codigo enviado por email, todavia no verificado                                                  | Si      |
| `VERIFIED`   | codigo correcto; autorizacion disponible hasta `authorizationExpiresAt`, todavia no consumida     | Si      |
| `CONSUMED`   | la operacion sensible uso la autorizacion (uso unico)                                            | No      |
| `SUPERSEDED` | reemplazada por una solicitud mas reciente del mismo usuario + organization + purpose            | No      |
| `EXPIRED`    | vencio sin completarse                                                                           | No      |
| `LOCKED`     | se alcanzo el maximo de 5 codigos incorrectos                                                    | No      |

- Como maximo existe **una verificacion abierta** (`PENDING`/`VERIFIED`) por usuario + organization + purpose, garantizado en base de datos por un indice unico parcial.
- `EXPIRED` se marca de forma perezosa (al verificar o al pedir un codigo nuevo). Una fila `PENDING` con `expiresAt` vencido, o `VERIFIED` con `authorizationExpiresAt` vencido, ya se trata como invalida aunque todavia no tenga ese status.
- Las verificaciones cerradas se conservan como historial tecnico. No hay proceso de limpieza periodica. Excepcion: al eliminar la organization se eliminan todas sus verificaciones, incluida la consumida por esa eliminacion.

### Reglas
- Codigo: 6 digitos numericos generados con CSPRNG (`crypto.randomInt`), incluidos ceros a la izquierda.
- Almacenamiento: solo se guarda un HMAC-SHA256 del codigo (clave `SECURITY_VERIFICATION_SECRET`) ligado al id de la verificacion, al usuario, a la organization y al purpose. El codigo nunca se guarda en texto plano, nunca se devuelve en una response y nunca se registra en logs. La comparacion es en tiempo constante.
- Expiracion del codigo: 10 minutos desde la solicitud (`expiresAt`).
- Expiracion de la autorizacion: 10 minutos desde la verificacion correcta (`authorizationExpiresAt`).
- Intentos: maximo 5 codigos incorrectos por verificacion. El quinto incorrecto la deja `LOCKED` y ya no puede verificarse, ni siquiera con el codigo correcto. Hay que pedir un codigo nuevo.
- Cooldown: 60 segundos entre solicitudes del mismo usuario + organization + purpose, cualquiera sea el status de la ultima (incluida una `LOCKED`).
- Codigo nuevo: pedir un codigo nuevo invalida las verificaciones abiertas anteriores del mismo usuario + organization + purpose. Las vencidas pasan a `EXPIRED` y el resto a `SUPERSEDED`, **incluida una `VERIFIED` todavia no consumida**. Solo queda valido el codigo mas reciente.
- Uso unico: una verificacion `VERIFIED` no puede volver a verificarse (409) y su autorizacion solo puede consumirse una vez.
- Email: se envia exclusivamente al email del usuario autenticado, leido del backend. Ningun body acepta `email`, `userId` ni `organizationId`.

### Verificar vs consumir
Son tres momentos distintos, cada uno con su timestamp:
1. Codigo solicitado: `createdAt`, status `PENDING`.
2. Codigo verificado: `verifiedAt`, status `VERIFIED`. **Verificar no ejecuta ni consume nada.**
3. Autorizacion consumida por la operacion sensible: `consumedAt`, status `CONSUMED`.

El paso 3 no tiene endpoint propio: lo hace la operacion sensible dentro de su propia transaccion. Para `DELETE_ORGANIZATION` es `DELETE /organizations/:organizationId`, que consume la autorizacion en la misma transaccion que borra los datos (si hay rollback, vuelve a quedar `VERIFIED`).

### POST /organizations/:organizationId/security-verifications
- Auth: Usuario autenticado
- Permisos: depende del purpose. `DELETE_ORGANIZATION` -> Membership `ACTIVE` + `OWNER`.
- Descripcion: Genera un codigo de 6 digitos y lo envia al email del usuario autenticado. Invalida las verificaciones abiertas anteriores del mismo usuario + organization + purpose.
- Parametros:
  - `organizationId` (path, UUID) -> si no es UUID, 400
- Body:
```json
{
  "purpose": "DELETE_ORGANIZATION"
}
```
- No acepta `userId`, `email` ni `organizationId` en el body: cualquier propiedad extra responde 400.
- Codigo de exito: `201` (comportamiento por defecto de Nest para POST en este proyecto).
- Respuesta: metadata, nunca el codigo ni su hash.
```json
{
  "verificationId": "3b2f6a0e-8f7d-4c1b-9a51-6f0d2c4e8a11",
  "purpose": "DELETE_ORGANIZATION",
  "expiresAt": "2026-10-03T15:10:00.000Z",
  "resendAvailableAt": "2026-10-03T15:01:00.000Z"
}
```
- `expiresAt`: vencimiento del codigo (10 minutos).
- `resendAvailableAt`: a partir de cuando se puede pedir otro codigo (60 segundos).

#### Orden de validacion
1. JWT valido -> si no, 401.
2. `organizationId` UUID y body valido (`purpose` del enum, sin propiedades extra) -> si no, 400.
3. Membership del usuario en `organizationId` -> si no existe, 403 (`User does not belong to this organization`), sin revelar si la organization existe.
4. Membership `ACTIVE` -> si esta `SUSPENDED` o `LEFT`, 403 (`Membership is not active`).
5. Permiso del purpose (`DELETE_ORGANIZATION`: role `OWNER`) -> si no, 403 (`Only OWNER can delete the organization`).
6. Cooldown de 60 segundos -> si no paso, 429.
7. Cierra las verificaciones abiertas anteriores, crea la nueva (`PENDING`) y envia el email, todo en una transaccion. Si el envio falla, 503 y se hace rollback completo: no queda codigo nuevo, no corre el cooldown y las verificaciones anteriores siguen como estaban.

- Errores:
  - 400 `organizationId` no es UUID, `purpose` invalido o ausente, o propiedades no permitidas en el body (`userId`, `email`, `organizationId`, ...)
  - 401 sin token valido
  - 403 sin Membership en la organization, Membership `SUSPENDED`/`LEFT`, o role insuficiente para el purpose (`ADMIN`, `DEVELOPER` y `MEMBER` para `DELETE_ORGANIZATION`)
  - 429 `A security verification was requested recently, try again in N seconds` (cooldown) o `A security verification was requested concurrently, try again later` (otra solicitud simultanea del mismo scope gano la carrera)
  - 500 `Internal server error` si falta `SECURITY_VERIFICATION_SECRET` en el servidor (el log registra `SECURITY_VERIFICATION_SECRET is not configured`)
  - 503 `Verification email could not be sent, try again later` (proveedor de email no configurado, caido o rechazo el envio)

### POST /organizations/:organizationId/security-verifications/:verificationId/verify
- Auth: Usuario autenticado
- Permisos: Membership `ACTIVE` en `:organizationId` y el permiso del purpose **almacenado** en la verificacion (`DELETE_ORGANIZATION` -> `OWNER`). Ademas, la verificacion debe pertenecer al usuario autenticado.
- Descripcion: Verifica el codigo recibido por email. Exito: `PENDING` -> `VERIFIED`. No consume la autorizacion ni ejecuta la operacion sensible.
- Parametros:
  - `organizationId` (path, UUID) -> si no es UUID, 400
  - `verificationId` (path, UUID) -> si no es UUID, 400
- Body:
```json
{
  "code": "483921"
}
```
- `code`: string de exactamente 6 digitos. No acepta `purpose`, `userId` ni `email`: cualquier propiedad extra responde 400.
- Codigo de exito: `201` (comportamiento por defecto de Nest para POST en este proyecto).
- Respuesta:
```json
{
  "verificationId": "3b2f6a0e-8f7d-4c1b-9a51-6f0d2c4e8a11",
  "purpose": "DELETE_ORGANIZATION",
  "verifiedAt": "2026-10-03T15:02:30.000Z",
  "authorizationExpiresAt": "2026-10-03T15:12:30.000Z"
}
```
- `authorizationExpiresAt`: hasta cuando la operacion sensible puede consumir esta autorizacion (10 minutos desde la verificacion).
- No devuelve el codigo, el hash ni los intentos restantes. Ver "Decision de status HTTP".

#### Orden de validacion
1. JWT valido -> si no, 401.
2. `organizationId` y `verificationId` UUID, `code` de 6 digitos, sin propiedades extra -> si no, 400. Un body invalido no consume intentos.
3. Membership `ACTIVE` en `organizationId` -> si no, 403.
4. Verificacion buscada por `verificationId` + usuario autenticado + `organizationId` -> si no existe, 404.
5. Permiso del purpose almacenado -> si no, 403.
6. Status `PENDING` -> si no, 409 (`VERIFIED`, `CONSUMED`, `SUPERSEDED`, `EXPIRED`) o 429 (`LOCKED`).
7. `expiresAt` vigente -> si vencio, pasa a `EXPIRED` y responde 409.
8. Codigo -> si es incorrecto suma un intento fallido: 400 en los intentos 1 a 4; en el 5 pasa a `LOCKED` y responde 429.
9. Codigo correcto -> `VERIFIED` con `verifiedAt` y `authorizationExpiresAt`.

- Errores:
  - 400 `organizationId`/`verificationId` no son UUID, `code` con formato invalido (`code must be a string of exactly 6 digits`), propiedades no permitidas en el body, o codigo incorrecto (`Invalid verification code`, intentos 1 a 4)
  - 401 sin token valido
  - 403 sin Membership en la organization, Membership `SUSPENDED`/`LEFT`, o role insuficiente para el purpose de la verificacion
  - 404 `Security verification not found`: inexistente, de otro usuario o de otra organization
  - 409 `Security verification has already been verified`
  - 409 `Security verification has already been used` (`CONSUMED`)
  - 409 `Security verification was replaced by a newer request` (`SUPERSEDED`)
  - 409 `Security verification has expired, request a new code` (`EXPIRED` o `expiresAt` vencido)
  - 429 `Invalid verification code. Maximum number of verification attempts reached, request a new code` (quinto codigo incorrecto)
  - 429 `Maximum number of verification attempts reached, request a new code` (cualquier intento sobre una verificacion `LOCKED`)
  - 500 `Internal server error` si falta `SECURITY_VERIFICATION_SECRET`

### Decision de status HTTP
- **400 codigo incorrecto**: es un input invalido para esa verificacion, igual que el resto de validaciones de dominio del proyecto. La verificacion sigue utilizable.
- **409 verificada / consumida / reemplazada / vencida**: el problema es el estado del recurso, no el input. Mismo criterio que cancelar una invitacion que ya no esta `PENDING` o suspender un membership ya suspendido. Pedir un codigo nuevo es la salida.
- **429 cooldown y limite de intentos**: ambos son limites de frecuencia/cantidad; reintentar igual no sirve hasta que pase el tiempo o se pida otro codigo. El quinto codigo incorrecto ya responde 429 (y no 400) para que el cliente sepa en ese mismo momento que la verificacion quedo bloqueada.
- **No se devuelve `attemptsRemaining`**: el limite (5) es fijo y esta documentado; el cliente no necesita el contador para la UX (400 -> reintentar, 429 -> pedir codigo nuevo) y el filtro global de errores solo expone `statusCode`, `error`, `message`, `timestamp` y `path`. Se mantiene el contrato simple.
- **503 email**: el codigo no pudo entregarse y no se creo ninguna verificacion; el cliente puede reintentar de inmediato.

### Proteccion tenant / anti-IDOR
- La organization sale exclusivamente de `:organizationId` y el usuario exclusivamente del JWT.
- La verificacion **nunca** se busca solo por `verificationId`: la consulta siempre incluye `user_id = usuario autenticado` y `organization_id = :organizationId`.
- Una verificacion de otro usuario (aunque sea de la misma organization) o de otra organization (aunque sea del mismo usuario) responde el mismo 404 que una inexistente. No se revela su existencia, status ni purpose.
- Un usuario sin Membership `ACTIVE` en `:organizationId` recibe 403 antes de cualquier busqueda.
- El permiso se evalua sobre el `purpose` guardado en la verificacion, nunca sobre uno enviado por el cliente.

### Concurrencia
- **Dos solicitudes de codigo simultaneas** (mismo usuario + organization + purpose): ambas pueden pasar el chequeo de cooldown, pero el indice unico parcial `uq_security_verifications_open_scope` (como maximo una `PENDING`/`VERIFIED` por scope) hace fallar el INSERT de la segunda, que hace rollback completo (no envia email) y responde 429. Nunca quedan dos verificaciones validas.
- **Dos verificaciones simultaneas del mismo codigo**: cada intento bloquea la fila (`SELECT ... FOR UPDATE`) dentro de una transaccion. El primero la pasa a `VERIFIED`; el segundo ve `VERIFIED` y recibe 409.
- **Intento correcto concurrente con intentos incorrectos**: los intentos se serializan con el mismo lock, asi que cada uno ve los fallos ya registrados. No es posible evaluar mas de 5 codigos incorrectos enviando requests en paralelo; si el quinto incorrecto se registra antes, el correcto recibe 429.
- **Codigo nuevo mientras se verifica el anterior**: ambas operaciones toman lock sobre la fila anterior. Si la verificacion llega primero, la nueva solicitud igualmente invalida esa autorizacion `VERIFIED` (`SUPERSEDED`); si la solicitud llega primero, la verificacion del codigo anterior recibe 409 (`replaced by a newer request`).
- **Consumo** (uso interno de `DELETE /organizations/:organizationId`): UPDATE condicional `VERIFIED -> CONSUMED` con `authorizationExpiresAt` vigente; de dos consumos concurrentes solo uno lo logra.

### Email
- Proveedor: Brevo (API HTTP transaccional). Variables de entorno: `BREVO_API_KEY`, `MAIL_FROM_EMAIL` (remitente verificado en Brevo) y `MAIL_FROM_NAME` (opcional, por defecto `TeamFlow`). El HMAC del codigo usa `SECURITY_VERIFICATION_SECRET`.
- La recuperacion de contraseña usa el mismo proveedor y una clave **derivada** de `SECURITY_VERIFICATION_SECRET` en otra tabla (`password_recovery_codes`): sus codigos y los de estas verificaciones no son intercambiables. Ver "Recuperacion de contraseña (/auth/password-recovery)".
- Destinatario: siempre el email del usuario autenticado.
- Contenido: que se solicito una operacion sensible en TeamFlow, la operacion y el nombre de la organization, el codigo de 6 digitos, que vence en 10 minutos y que, si el usuario no inicio la operacion, puede ignorar el mensaje. El codigo no va en el asunto.

### Pruebas con Postman
Postman no conoce el codigo enviado por email y no existe ningun endpoint ni flag que lo devuelva. Los casos que lo necesitan son manuales (ver la descripcion de la carpeta "Security Verifications" de la coleccion):
- Verificacion correcta y segundo verify: pedir el codigo, copiarlo del email del OWNER en la variable `securityVerificationCode` y ejecutar esos requests. El email del OWNER (`email`) debe ser una casilla real.
- Codigo vencido: ejecutar el request correspondiente 10 minutos despues de pedir el codigo.
Sin `securityVerificationCode` o antes del vencimiento, esos requests saltean sus asserts.

El flujo completo de eliminacion esta en la carpeta "Organization Deletion" de la coleccion. Trabaja **solo** sobre una organization temporal creada por la propia carpeta (`deleteOrganizationId`); nunca elimina `organizationId` ni `otherOrganizationId`. Su codigo se copia en `deleteSecurityVerificationCode`.

## Organization Invitations

### GET /organization-invitations/me
- Auth: Usuario autenticado
- Descripcion: Lista las invitaciones pendientes validas dirigidas al usuario autenticado.
- Filtros aplicados por backend:
  - `invitedUser.id = authenticatedUser.id` (fuente de verdad)
  - o, solo por compatibilidad con invitaciones antiguas, `invited_user_id IS NULL AND email = authenticatedUser.email`
  - `status = PENDING`
  - `expiresAt > now`
- Retorna por invitacion:
  - invitationId
  - organizationId
  - organizationName
  - organizationSlug
  - role
  - expiresAt
  - token (sigue siendo necesario para aceptar)
- Nota:
  - Si una invitacion esta `PENDING` pero vencida por fecha, se actualiza a `EXPIRED` y no se retorna.

### POST /organization-invitations/:token/accept
- Auth: Usuario autenticado
- Descripcion: Acepta una invitacion pendiente dirigida al usuario autenticado.
- Validaciones:
  - la invitacion debe existir -> 404
  - `status` debe ser `PENDING` -> 400 (`Invitation is not pending`): una invitacion `ACCEPTED`, `CANCELLED`, `EXPIRED` o `REJECTED` no puede aceptarse
  - `expiresAt > now` -> 400
  - si la invitacion tiene `invitedUser`, debe ser el usuario autenticado -> 403
  - si es una invitacion antigua sin `invitedUser`, se valida por `email` y al aceptar se completa `invitedUser` con el usuario autenticado
  - el usuario no debe tener Membership `ACTIVE` ni `SUSPENDED` en esa organization -> 409
  - las cuatro primeras reglas son las mismas que usa `POST /organization-invitations/:token/reject` (una sola implementacion) y se evaluan con la fila de la invitacion bloqueada: ver "Concurrencia de invitaciones".
- Resultado (en una unica transaccion):
  - sin Membership previa: crea Membership `ACTIVE` con el role de la invitacion (`joinedAt = now`).
  - con Membership `LEFT` (el usuario abandono la organization con `POST /organizations/:organizationId/leave`): **reutiliza esa misma Membership** (mismo `membershipId`), que pasa a `ACTIVE` con el `role` de la nueva invitacion. Nunca se crea una segunda Membership para el mismo par usuario/organization (unique `user + organization`).
  - en ambos casos marca la invitacion como `ACCEPTED` con `acceptedAt`.
- Reingreso desde `LEFT`:
  - el role anterior **no se conserva**: `DEVELOPER / LEFT` + invitacion `MEMBER` -> `MEMBER / ACTIVE`.
  - `joinedAt` no se modifica: sigue siendo la primera incorporacion a la organization. No existe `leftAt`.
  - el UPDATE `LEFT -> ACTIVE` es condicional sobre `status = LEFT` y ocurre en la misma transaccion que marca la invitacion `ACCEPTED`. Si la Membership cambio en el medio, responde 409 (`Membership was modified concurrently, retry the operation`) y no queda ningun estado parcial: ni invitacion `ACCEPTED` con Membership `LEFT`, ni Membership `ACTIVE` con invitacion `PENDING`. Con las aceptaciones serializadas por usuario y organization (ver "Concurrencia de invitaciones") ese 409 ya no se produce entre dos aceptaciones; queda como proteccion.
  - la respuesta tiene la misma forma que en el alta: la Membership (`id`, `role`, `status`, `joinedAt`, `createdAt`, `updatedAt`) con `user` y `organization` reducidos a `{ "id" }`.
- Contrato del 409:
  - mensaje: `User already belongs to this organization`
  - se produce cuando el usuario tiene Membership `ACTIVE` o `SUSPENDED` en esa organization. Un `SUSPENDED` no reingresa aceptando invitaciones: eso es reactivacion administrativa (`POST .../members/:membershipId/reactivate`).
  - `POST /organizations/:organizationId/invitations` aplica la misma regla al crear (`ACTIVE` y `SUSPENDED` -> 409, `LEFT` permitido), asi que en el flujo normal este 409 solo aparece si el status cambio entre la creacion y la aceptacion.
  - tambien es la respuesta cuando el usuario acepta a la vez dos invitaciones `PENDING` **distintas** de la misma organization (por ejemplo una legacy por email y una nueva): la primera en confirmar crea o reactiva la Membership y la otra responde este 409, igual que si se hubieran aceptado una despues de la otra (Prompt 55; antes podia terminar en 500, ver "Concurrencia de invitaciones").
  - la invitacion queda `PENDING` cuando la aceptacion falla con 409 (no se marca `ACCEPTED`); si corresponde, OWNER/ADMIN puede cancelarla con el endpoint de cancelacion.

### POST /organization-invitations/:token/reject
- Auth: Usuario autenticado
- Descripcion: El destinatario rechaza una invitacion pendiente dirigida a el. La invitacion pasa de `PENDING` a `REJECTED`.
- Parametros:
  - `token` (path): el mismo que se usa para aceptar (`pendingInvitations[].token` de `GET /me/context` o `token` de `GET /organization-invitations/me`). Vacio -> 400 (`Invitation token is required`).
- Body: no lleva body.
- Validaciones (mismo orden, mismas reglas y mismos mensajes que `POST /organization-invitations/:token/accept`; ambos endpoints usan la misma implementacion):
  1. la invitacion debe existir -> 404 (`Invitation not found`)
  2. `status` debe ser `PENDING` -> 400 (`Invitation is not pending`): `ACCEPTED`, `CANCELLED`, `EXPIRED` o `REJECTED` (repetir el rechazo tambien responde 400)
  3. `expiresAt > now` -> 400 (`Invitation has expired`). El rechazo no la marca `EXPIRED`: queda `PENDING` en la base hasta que un listado aplique la regla de expiracion (ver "Estados y transiciones de invitaciones"), y nunca vuelve a figurar entre las pendientes porque esos listados filtran `expiresAt > now`
  4. destinatario: si la invitacion tiene `invitedUser`, debe ser el usuario autenticado -> 403 (`Invitation does not belong to current user`); si es legacy (solo email), el email debe coincidir -> 403 (`Invitation email does not match current user`). Ni el OWNER/ADMIN que la creo (y que recibio el token en la respuesta de creacion) puede rechazarla
- Efectos (una unica transaccion):
  - `status` pasa a `REJECTED`; `acceptedAt` sigue `null`; `updatedAt` registra el momento del rechazo.
  - invitacion legacy (solo email): se completa `invitedUser` con el usuario autenticado, igual que al aceptar.
  - no crea, modifica ni elimina Memberships (tampoco si el usuario ya pertenece a la organization por otra via), no toca la organization y no modifica otras invitaciones: las demas invitaciones pendientes del mismo usuario siguen `PENDING`.
- Codigo de exito: `201` (comportamiento por defecto de Nest para POST en este proyecto, igual que accept y cancel).
- Respuesta (DTO `RejectedInvitationResponse`):
```json
{
  "invitationId": "9a0b1c2d-3e4f-4a5b-8c7d-6e5f4a3b2c1d",
  "organizationId": "2b8e1e6c-19a5-4a7c-9f3e-9d1b2a7c4e10",
  "status": "REJECTED"
}
```
  - No devuelve el `token` ni datos del invitador o de la organization.
- Despues del rechazo:
  - la invitacion deja de aparecer en `pendingInvitations` de `GET /me/context` y en `GET /organization-invitations/me`.
  - `POST /organization-invitations/:token/accept` con ese token -> 400 (`Invitation is not pending`).
  - OWNER/ADMIN la ven en `GET /organizations/:organizationId/invitations` con `status: "REJECTED"` (historico, no se borra) y no pueden cancelarla (409).
  - la organization puede volver a invitar al mismo usuario: la regla de duplicados de `POST /organizations/:organizationId/invitations` solo considera invitaciones `PENDING`. La invitacion nueva es independiente de la rechazada.
- Errores:
  - 400 token vacio, invitacion no `PENDING` o vencida
  - 401 sin token de sesion valido
  - 403 la invitacion es de otro destinatario
  - 404 token inexistente
- Logs: el token nunca se escribe en el log del servidor (los 5xx registran el patron `/api/v1/organization-invitations/:token/reject`). El campo `path` del cuerpo de error contiene la URL de la request, pero solo se devuelve a quien la hizo.

### Estados y transiciones de invitaciones
| Estado | Significado | Transicion | Quien |
|---|---|---|---|
| `PENDING` | creada, esperando respuesta | estado inicial (`POST /organizations/:organizationId/invitations`) | OWNER/ADMIN |
| `ACCEPTED` | el destinatario se unio | `PENDING -> ACCEPTED` (`POST /organization-invitations/:token/accept`) | destinatario |
| `REJECTED` | el destinatario la declino | `PENDING -> REJECTED` (`POST /organization-invitations/:token/reject`) | destinatario |
| `CANCELLED` | la organization la retiro | `PENDING -> CANCELLED` (`POST /organizations/:organizationId/invitations/:invitationId/cancel`) | OWNER/ADMIN |
| `EXPIRED` | vencio sin respuesta | `PENDING -> EXPIRED` al listar (`GET /me/context`, `GET /organization-invitations/me`, `GET /organizations/:organizationId/invitations`), al cancelar o al crear otra invitacion para ese usuario, si `expiresAt <= now` | backend |

- Todas las transiciones salen de `PENDING`. `ACCEPTED`, `REJECTED`, `CANCELLED` y `EXPIRED` son finales: ninguna operacion los cambia y ninguna invitacion termina en dos de ellos.
- Una invitacion `PENDING` con `expiresAt <= now` ya se trata como vencida (no se puede aceptar ni rechazar) aunque todavia no figure `EXPIRED`.
- `REJECTED` es nuevo (Prompt 51). Los estados y transiciones anteriores no cambiaron.

### Concurrencia de invitaciones
- Aceptar y rechazar leen la invitacion con `SELECT ... FOR UPDATE` dentro de su transaccion y evaluan estado, vencimiento y destinatario **despues** de obtener el lock. La cancelacion y la expiracion automatica son UPDATEs condicionales sobre `status = PENDING`, que esperan ese mismo lock y vuelven a evaluar la condicion sobre la fila ya confirmada. Asi las cuatro operaciones se serializan sobre cada invitacion y la que llega despues nunca sobrescribe a la primera.
- Resultados:
  - dos rechazos simultaneos: uno responde 201 y el otro 400 (`Invitation is not pending`).
  - aceptar y rechazar a la vez: gana la que obtiene el lock primero; la otra responde 400 (`Invitation is not pending`). Si gana el rechazo no se crea ni reactiva ninguna Membership; si gana la aceptacion, la Membership queda intacta. Nunca queda `ACCEPTED` y `REJECTED` a la vez.
  - cancelar y rechazar a la vez: si gana el rechazo, la cancelacion responde 409 (`Invitation is no longer pending and cannot be cancelled`); si gana la cancelacion, el rechazo responde 400 (`Invitation is not pending`).
  - invitacion que vence mientras la request espera el lock: 400 (`Invitation has expired`), porque el reloj se lee despues de obtenerlo.
  - dos aceptaciones simultaneas de la misma invitacion: una 201 y la otra 400 (`Invitation is not pending`); una sola Membership.
  - aceptar y cancelar a la vez: si gana la aceptacion, la cancelacion responde 409 (`Invitation is no longer pending and cannot be cancelled`); si gana la cancelacion, la aceptacion responde 400 (`Invitation is not pending`) y no se crea Membership.
- Aceptaciones de invitaciones **distintas** del mismo usuario (Prompt 55):
  - el lock de cada invitacion solo serializa operaciones sobre esa invitacion. Para la decision sobre la Membership, la aceptacion toma ademas, dentro de su transaccion, un advisory lock de PostgreSQL del par usuario + organization (`pg_advisory_xact_lock(55001, hashtext('<userId>:<organizationId>'))`), despues del lock de la invitacion y antes de leer la Membership. Se libera con el commit o el rollback.
  - misma organization, usuario sin Membership: la primera crea la Membership `ACTIVE` (201); la segunda espera y, al obtener el lock, ya ve esa Membership: 409 `User already belongs to this organization`. Su invitacion queda `PENDING` (rollback completo, incluido el `invitedUser` que se asigna a una legacy) y OWNER/ADMIN puede cancelarla. Nunca hay dos Memberships del mismo par ni un 500.
  - misma organization, Membership `LEFT`: la primera reutiliza esa Membership (`LEFT -> ACTIVE`, role de su invitacion); la segunda responde el mismo 409 `User already belongs to this organization` (antes: 409 `Membership was modified concurrently, retry the operation`).
  - organizations distintas: son pares distintos, no se esperan entre si y ambas responden 201 (dos Memberships, una por organization).
  - el lock lo toman solo la aceptacion (despues de la organization y de su propia invitacion) y la creacion de invitaciones (despues de la organization); mientras lo retienen no esperan filas de invitaciones, asi que no forma ciclos con aceptar, rechazar, cancelar, la expiracion automatica ni con otras aceptaciones o creaciones (ver "Orden de locks"). No bloquea filas de `users` ni de `memberships`: login, leave, suspend, reactivate y cambios de role no lo esperan.
  - un error inesperado de la base durante la aceptacion sigue respondiendo 500 `Internal server error` (no se oculta) y revierte todo: la invitacion queda `PENDING` y la Membership como estaba.
  - el unique `uq_memberships_user_organization` (`user_id`, `organization_id`) sigue vigente como garantia final.
- Creacion de invitaciones (Prompt 55): `POST /organizations/:organizationId/invitations` toma el mismo advisory lock del par antes de verificar Membership y duplicados, asi que dos creaciones simultaneas no dejan dos `PENDING` (201 + 409) y una creacion simultanea con una aceptacion ve la Membership confirmada (409). El advisory lock vive en PostgreSQL: vale tambien entre instancias del backend. La expiracion perezosa de invitaciones vencidas se ejecuta antes, fuera de esa transaccion.
  - Resultado de dos creaciones simultaneas: exactamente un 201 y un 409, **en cualquier orden**. Las dos toman la organization con `FOR KEY SHARE`, que es compatible entre ellas: si ambas esperaban a un `FOR UPDATE` (por ejemplo, un `DELETE /organizations/:id`), al liberarse lo obtienen a la vez y gana la que llega primero al advisory lock, no necesariamente la que empezo antes. Verificado en el Prompt 56 con 20 repeticiones del escenario forzado: siempre un 201 y un 409 con el mensaje de duplicado y una sola `PENDING` (la del 201); el orden de las respuestas vario (12 veces el 409 primero, 8 veces el 201).
- Orden de locks (Prompt 55), siempre el mismo en todas las transacciones que los toman:
  1. fila de la organization: `FOR KEY SHARE` en aceptar y crear (compatible entre ellas y con el renombrado); `FOR UPDATE` en `DELETE /organizations/:organizationId`.
  2. fila de la invitacion (`FOR UPDATE`): aceptar y rechazar; cancelar y la expiracion la esperan con su UPDATE condicional. El DELETE de la organization la pide despues de tener la organization.
  3. advisory lock del par usuario + organization: aceptar y crear.
  4. escritura de la Membership o alta de la invitacion.
  - rechazar y cancelar no toman la organization: no esperan nada mientras tienen la invitacion, asi que tampoco forman ciclos con el DELETE.
- Cambio de comportamiento de `accept` (Prompt 51): antes la aceptacion leia la invitacion sin lock y la guardaba sin condicion, por lo que una cancelacion confirmada entre esa lectura y la escritura podia quedar sobrescrita como `ACCEPTED`, y dos aceptaciones simultaneas de la misma invitacion podian chocar contra el unique de Memberships. Ahora la segunda operacion espera y responde 400. El contrato de exito y los mensajes no cambiaron.
- Cambio de comportamiento de `accept` (Prompt 55): dos aceptaciones simultaneas de invitaciones **distintas** del mismo usuario en la misma organization ya no pueden terminar en 500 (`23505` en `uq_memberships_user_organization`); la segunda responde 409 `User already belongs to this organization`. Con Membership `LEFT`, ese mismo caso respondia 409 `Membership was modified concurrently, retry the operation` y ahora responde 409 `User already belongs to this organization`. El codigo HTTP del caso `LEFT`, el contrato de exito y las demas respuestas no cambiaron.

### Esquema en Neon: valor `REJECTED` de `invitation_status_enum`
- **Aplicado** (Prompt 52A, 2026-12-06). `public.invitation_status_enum` en Neon (base `teamflowDB`) contiene `PENDING`, `ACCEPTED`, `EXPIRED`, `CANCELLED` y `REJECTED`. La tabla `organization_invitations` conservo sus 8 invitaciones.
- Segun la verificacion del Prompt 52A, `synchronize` de TypeORM ya **no tiene DDL pendiente** para este enum: un arranque del backend actual contra Neon no vuelve a modificarlo.
- Respaldo: antes del cambio se creo y verifico la branch de Neon `backup-before-invitation-rejected-20261206` (sin borrado automatico). Debe **conservarse hasta que el propietario del proyecto decida eliminarla**; ningun prompt ni proceso automatico debe borrarla ni restaurarla.
- Compatibilidad hacia atras: una version del backend anterior a `REJECTED` puede ser incompatible con esta base en cuanto exista alguna invitacion `REJECTED` (ver "Restriccion de rollback" abajo).
- Referencia: DDL que genero `synchronize` para agregar el valor (calculado sincronizando una base aislada con la version anterior y luego con la que agrego `REJECTED`):
```sql
ALTER TYPE "public"."invitation_status_enum" RENAME TO "invitation_status_enum_old";
CREATE TYPE "public"."invitation_status_enum" AS ENUM('PENDING', 'ACCEPTED', 'EXPIRED', 'CANCELLED', 'REJECTED');
ALTER TABLE "organization_invitations" ALTER COLUMN "status" DROP DEFAULT;
ALTER TABLE "organization_invitations" ALTER COLUMN "status" TYPE "public"."invitation_status_enum" USING "status"::"text"::"public"."invitation_status_enum";
ALTER TABLE "organization_invitations" ALTER COLUMN "status" SET DEFAULT 'PENDING';
DROP TYPE "public"."invitation_status_enum_old";
```
- Ninguna otra tabla cambia (renombrar organizations no modifica el esquema). `organization_invitations.status` es la unica columna que usa el tipo y ninguna otra tabla referencia `organization_invitations`.
- Verificacion en PostgreSQL aislado 18.7 (misma version mayor que Neon) y 17, con el esquema de `main`, invitaciones preexistentes en los cuatro estados (nuevas y legacy, vigentes y vencidas) y luego el arranque de esta version:
  - filas: todas conservadas con sus valores (mismo md5 de la tabla completa antes y despues).
  - indices: sin cambios (PK, unique de `token`, `idx_organization_invitations_invited_user_id`); el unique de `token` se sigue aplicando.
  - constraints: sin cambios (PK, unique, las tres FKs y, en PostgreSQL 18, los NOT NULL registrados como constraints).
  - default: `'PENDING'::invitation_status_enum`; un INSERT sin `status` sigue quedando `PENDING`.
  - no queda el tipo `invitation_status_enum_old`.
  - un segundo arranque de esta version no genera DDL.
- Bloqueo durante la aplicacion: el `ALTER COLUMN ... TYPE` reescribe la tabla y reconstruye sus indices bajo `AccessExclusiveLock` (lecturas y escrituras de `organization_invitations` esperan). TypeORM aplica todo el DDL en una transaccion durante el arranque. Medido en local con PostgreSQL 18.7: 54 ms con 8 filas, 720 ms con 100.000.
- Restriccion de rollback: una vez que exista alguna invitacion `REJECTED`, una version anterior del backend con `synchronize: true` **no arranca**. Su `synchronize` intenta recrear el enum sin `REJECTED` y el cast falla (`22P02 invalid input value for enum invitation_status_enum: "REJECTED"`). Verificado en la base aislada: la transaccion de `synchronize` se revierte, el esquema y las filas quedan intactos (incluido el valor `REJECTED`) y el backend anterior simplemente no inicia. Las invitaciones `REJECTED` son historico valido: no se convierten a otro estado.

### Frontend esperado (invitaciones recibidas)
- Mostrar "Rechazar" junto a "Aceptar" en cada invitacion pendiente y llamar `POST /organization-invitations/:token/reject` con su `token`.
- 201: quitarla de la lista y refrescar `GET /me/context`.
- 400 (ya no esta pendiente o vencio) o 404: la invitacion ya no es accionable (por ejemplo, la acepto o rechazo desde otro dispositivo, o la cancelaron): refrescar `GET /me/context`, que ya no la incluira.
- 403: la invitacion no pertenece al usuario de la sesion (por ejemplo, cambio de cuenta): refrescar el contexto.
- No hay push ni polling para estos cambios: el contexto se actualiza al refrescarlo (por ejemplo, al volver a la app).
- El listado administrativo (`GET /organizations/:organizationId/invitations`) puede devolver `status: "REJECTED"`. El frontend actual convierte los estados que no conoce en `unknown`, asi que no se rompe; mostrar "Rechazada" requiere agregar el valor en el frontend.

### Pendientes conocidos (organizations e invitaciones)
Registrados en el Prompt 51. Los dos primeros se corrigieron en el Prompt 55.
1. ~~Validacion del nombre al crear~~: corregido (Prompt 55). `POST /organizations` valida sobre el nombre recortado, con las mismas reglas que `PATCH`. Ver `POST /organizations`.
2. ~~Aceptacion concurrente de dos invitaciones distintas del mismo usuario a la misma organization (500 por el unique `user + organization`)~~: reproducido y corregido (Prompt 55). Ahora responde 409. Ver "Concurrencia de invitaciones".
3. Interfaz Flutter para renombrar la organization y rechazar invitaciones (y para mostrar `REJECTED` en el listado administrativo).
4. No existe `rejectedAt`: el momento del rechazo queda solo en `updatedAt` de la invitacion.
5. ~~Creacion concurrente de invitaciones duplicadas~~: reproducido y corregido (Prompt 55). Ver `POST /organizations/:organizationId/invitations`.
6. ~~Deadlock entre `DELETE /organizations/:organizationId` y una aceptacion~~: reproducido (deadlock real: 500 en la aceptacion o 409 en el DELETE) y corregido (Prompt 55) con el orden de locks. Ver `DELETE /organizations/:organizationId`, "Concurrencia".
7. (Prompt 55) Un `Origin` no permitido por CORS responde 500 `Internal server error` en lugar de un 4xx (ver "Rate limiting de autenticacion", nota de CORS). No se modifico.
8. (Prompt 56) La prueba "D1. two simultaneous invitations..." de `test/organization-consistency.e2e-spec.ts` exige las respuestas en el orden `[201, 409]` y falla de forma intermitente (2 de 5 corridas). El comportamiento correcto es exactamente un 201 y un 409 en cualquier orden, y se cumple (ver "Concurrencia de invitaciones"): es una expectativa de orden de la prueba, no un defecto del backend. Pendiente: ajustar la prueba para que compare sin depender del orden. Ni la prueba ni el codigo de invitaciones se modificaron.

### Push automaticas de eventos (Fase 8B)
- No crea endpoints nuevos: se disparan desde endpoints funcionales existentes.
- Regla de destinatarios (todos los eventos de Discussions): todos los dispositivos de usuarios activos (`isActive = true`) con Membership `ACTIVE` en la organization de la Discussion, de cualquier role. Coincide con quien puede leer la Discussion (cualquier Membership `ACTIVE`). No se limita a asignados, creador o participantes.
- Exclusiones: nunca se envia push al usuario actor que genero el evento (en ninguno de sus dispositivos).
- Dispositivos de sesiones revocadas o vencidas: no se usan, aunque el registro exista (por ejemplo, una sesion vencida por inactividad). Los registros historicos sin sesion (`session_id NULL`, de los JWT antiguos) tampoco (desde el Prompt 41). Se resuelve en la misma consulta de destinatarios. Ver "Sesiones y FCM".
- Memberships `SUSPENDED` o `LEFT`, memberships eliminadas, usuarios inactivos y miembros de otras organizations no reciben nada. La Membership se evalua al momento del envio: si cambia antes, ya no se envia; si cambia mientras Firebase entrega un envio en curso, ese push puede llegar.
- Un usuario miembro de varias organizations recibe los push de cada una, siempre con el `organizationId` de la organization del evento.
- Si un usuario no tiene devices, no se envia y no genera error.
- Infraestructura centralizada:
  - `VISIBLE`: incluye `notification { title, body }` + `data`.
  - `DATA_ONLY`: incluye solo `data` (sin `notification`).
  - Prioridad Android: `high` para visible y silent sync.
  - Se envia un mensaje por dispositivo (`sendEach`, en lotes de 500).

Contenido visible (privacidad):
- Todos los eventos `VISIBLE` de Discussions (y el push de prueba) usan exactamente el mismo `notification`:
```json
{
  "notification": {
    "title": "TeamFlow",
    "body": "Tenés una nueva notificación"
  }
}
```
- Motivo: con la app en segundo plano o cerrada, Android (y iOS) muestran `notification.title/body` sin pasar por la app, es decir antes de que Flutter valide JWT, usuario (`recipientUserId`) u organization. Ademas, despues de un logout sin conexion el token puede seguir registrado en el backend hasta que la app lo revoque.
- `notification` no incluye nombres de usuarios, titulos de Discussions, texto de mensajes, nombre de la organization, estado ni modules/components/tags. Tampoco se envian `imageUrl`, `android.notification`, `apns` ni `webpush`.
- El tipo de evento y los ids viajan solo en `data`, que el sistema operativo no muestra. La app obtiene el detalle con las rutas tenant al abrirse.
- Cambio respecto de la version anterior: el titulo y el cuerpo dependian del evento e incluian `{fullName}`, `{discussion.title}` y el estado visible (`Entrada`, `Revisión`, `Trabajando`, `Resuelto`). `data`, destinatarios y entrega no cambiaron.

Contrato de `data` (comun a todos los eventos de Discussions):

| Campo | Siempre | Descripcion |
| ----- | ------- | ----------- |
| `type` | si | Tipo de evento (`DISCUSSION_CREATED`, `DISCUSSION_MESSAGE`, `DISCUSSION_STATUS_CHANGED`, `DISCUSSION_ASSIGNMENT_CHANGED`, `DISCUSSION_MESSAGE_UPDATED`, `DISCUSSION_MESSAGE_DELETED`, `DISCUSSION_CONTEXT_CHANGED`). |
| `organizationId` | si | UUID de la organization de la Discussion. Es la misma organization usada para elegir destinatarios. |
| `discussionId` | si | UUID de la Discussion. |
| `recipientUserId` | si | UUID del usuario para el que se envio a ese dispositivo. |
| `messageId` | segun evento | Mensajes nuevos, editados y eliminados. |
| `messageType` | segun evento | Mensajes nuevos (`TEXT`, `IMAGE`, `AUDIO`, `VIDEO`, `FILE`). |
| `status` | segun evento | Cambio de estado. |

- Todos los valores son string no vacios. Si un evento tuviera un valor vacio, no se envia y se registra un error en el log.
- Los ids del push no otorgan acceso: la app debe abrir la Discussion con las rutas tenant (`/organizations/:organizationId/workspace/...`), que validan Membership `ACTIVE` y responden 403/404 como siempre. Uso esperado en la app: si `recipientUserId` no es el usuario de la sesion, ignorar el push; si `organizationId` no esta entre las organizations del usuario (`GET /me/context`), no navegar; si esta, activarla y abrir `discussionId`.
- El push de prueba (`POST /workspace/notifications/test`) es global: `type = TEST` + `recipientUserId`, sin `organizationId`.
- Cambio respecto de la version anterior: los payloads no incluian `organizationId` ni `recipientUserId`.

Eventos visibles implementados:

1) Discussion creada
- Trigger: `POST /organizations/:organizationId/workspace/discussions`
- Push:
```json
{
  "notification": {
    "title": "TeamFlow",
    "body": "Tenés una nueva notificación"
  },
  "data": {
    "type": "DISCUSSION_CREATED",
    "discussionId": "UUID"
  }
}
```
- Nota: crear discussion tambien crea mensaje inicial TEXT, pero se envia solo `DISCUSSION_CREATED` (sin push adicional de mensaje).

2) Mensaje nuevo (TEXT | IMAGE | AUDIO | VIDEO | FILE)
- Triggers:
  - `POST /organizations/:organizationId/workspace/discussions/:discussionId/messages`
  - `POST /organizations/:organizationId/workspace/discussions/:discussionId/messages/files`
- El contenido visible es el mismo para todos los `messageType`; el tipo viaja solo en `data.messageType`.
- Push:
```json
{
  "notification": {
    "title": "TeamFlow",
    "body": "Tenés una nueva notificación"
  },
  "data": {
    "type": "DISCUSSION_MESSAGE",
    "discussionId": "UUID",
    "messageId": "UUID",
    "messageType": "TEXT"
  }
}
```

3) Cambio de estado
- Trigger: `PATCH /organizations/:organizationId/workspace/discussions/:id/status`
- Push:
```json
{
  "notification": {
    "title": "TeamFlow",
    "body": "Tenés una nueva notificación"
  },
  "data": {
    "type": "DISCUSSION_STATUS_CHANGED",
    "discussionId": "UUID",
    "status": "IN_PROGRESS"
  }
}
```
- El nuevo estado viaja solo en `data.status` (valor del enum: `NEW`, `REVIEW`, `IN_PROGRESS`, `RESOLVED`); no se muestra en la notificacion.

4) Cambios de asignacion (asignar, reemplazar, desasignar)
- Triggers:
  - `POST /organizations/:organizationId/workspace/discussions/:id/assignments`
  - `PUT /organizations/:organizationId/workspace/discussions/:id/assignments`
  - `DELETE /organizations/:organizationId/workspace/discussions/:id/assignments/:developerUserId`
- Push:
```json
{
  "notification": {
    "title": "TeamFlow",
    "body": "Tenés una nueva notificación"
  },
  "data": {
    "type": "DISCUSSION_ASSIGNMENT_CHANGED",
    "discussionId": "UUID"
  }
}
```

Eventos silent sync implementados (data-only):

5) Mensaje editado
- Trigger: `PATCH /organizations/:organizationId/workspace/discussions/:discussionId/messages/:messageId`
- Condicion: solo si la edicion fue exitosa.
- Payload:
```json
{
  "data": {
    "type": "DISCUSSION_MESSAGE_UPDATED",
    "discussionId": "UUID",
    "messageId": "UUID"
  }
}
```

6) Mensaje eliminado
- Trigger: `DELETE /organizations/:organizationId/workspace/discussions/:discussionId/messages/:messageId`
- Condicion: se emite solo despues de eliminacion completa (Cloudinary si aplica + DB).
- Payload:
```json
{
  "data": {
    "type": "DISCUSSION_MESSAGE_DELETED",
    "discussionId": "UUID",
    "messageId": "UUID"
  }
}
```

7) Contexto de discussion actualizado (modules/components/tags)
- Triggers:
  - `POST /organizations/:organizationId/workspace/discussions/:id/modules`
  - `DELETE /organizations/:organizationId/workspace/discussions/:id/modules/:moduleId`
  - `POST /organizations/:organizationId/workspace/discussions/:id/components`
  - `DELETE /organizations/:organizationId/workspace/discussions/:id/components/:componentId`
  - `PATCH /organizations/:organizationId/workspace/discussions/:id` (cuando cambia `moduleIds` y/o `componentIds`, o siempre que se envia `tagIds`)
- Condicion: en los endpoints de relacion, solo cuando la relacion se agrega/quita. En el PATCH, cuando el set de modules/components cambia realmente; si se envia `tagIds`, se emite aunque el set de tags no cambie. Los endpoints `POST/DELETE .../discussions/:id/tags` no emiten silent sync.
- Payload:
```json
{
  "data": {
    "type": "DISCUSSION_CONTEXT_CHANGED",
    "discussionId": "UUID"
  }
}
```

Los ejemplos de payload de cada evento muestran los campos propios; ademas, todos llevan `organizationId` y `recipientUserId` (ver "Contrato de `data`").

Notas operativas:
- El envio push/silent sync no revierte operaciones funcionales (discussion, message, status, assignment o contexto) si Firebase falla.
- Entrega en segundo plano: el endpoint funcional responde sin esperar la consulta de destinatarios, el envio a Firebase ni la limpieza de tokens. Los errores se registran en el log (`Workspace push event=... failed code=...`).

Garantias de entrega (mecanismo actual, en memoria y sin cola persistente):
- **No garantiza la entrega ante una caida del proceso.** El envio arranca despues de confirmar la operacion y corre en memoria del proceso. Si el proceso termina antes de que Firebase acepte los mensajes, ese push se pierde sin reintento y no queda registro pendiente. Esto incluye: caida o `kill`, reinicio por deploy (Render envia `SIGTERM`; el backend no habilita `enableShutdownHooks` ni maneja la senal, asi que termina sin esperar envios en curso) y reinicios del modo watch en desarrollo. La ventana tipica es de unos cientos de ms por evento (1 consulta + llamada a Firebase).
- A lo sumo una vez por evento y dispositivo: no hay reintentos, tampoco ante errores transitorios de Firebase.
- "Aceptado por Firebase" (`successCount`) no significa "mostrado en el dispositivo": la entrega final depende de FCM y del dispositivo.
- El orden de llegada entre eventos de la misma Discussion no esta garantizado (Firebase tampoco lo garantiza).
- La operacion funcional (Discussion, mensaje, estado, asignacion, contexto) nunca se revierte por un fallo del push: el envio empieza despues de confirmada la escritura y sus errores no llegan a la respuesta HTTP.
- La app no debe depender del push para mantener datos correctos: los silent sync son una senal de refresco, y al abrir o volver a la app debe consultar la API.
- Costo por evento: 1 consulta (destinatarios + dispositivos + vigencia de su sesion), 1 llamada a Firebase por cada lote de hasta 500 dispositivos y, solo si hubo tokens invalidos, 1 `DELETE`.
- No se actualiza `lastReadAt` por enviar push; read/unread sigue independiente.

Manejo de errores de Firebase (por dispositivo):

| Codigo | Tratamiento |
| ------ | ----------- |
| `messaging/registration-token-not-registered`, `messaging/invalid-registration-token` | Token invalido: se elimina. |
| `messaging/invalid-argument`, `messaging/mismatched-credential` | Se elimina solo si otro mensaje del mismo envio fue aceptado (el payload y la credencial son validos, el problema es el token: formato invalido o token de otro proyecto Firebase). Si todos fallaron, se conserva. |
| `messaging/server-unavailable`, `messaging/internal-error`, `messaging/message-rate-exceeded`, `messaging/device-message-rate-exceeded`, `app/network-error`, `app/network-timeout` | Transitorio: se conserva. No se reintenta. |
| `app/invalid-credential`, `messaging/authentication-error`, `messaging/third-party-auth-error` | Configuracion: se conserva. |
| Cualquier otro | Se conserva. |

- La eliminacion borra el token solo si sigue perteneciendo al usuario para el que se envio: si en el medio se reasigno a otra cuenta, no se toca.
- Los fallos se registran agrupados por codigo, con un mensaje de ejemplo por codigo. Los logs nunca incluyen tokens.
- Si Firebase rechaza el envio completo (por ejemplo, credencial inexistente), no se elimina ningun token.
- `FCM_DEVICE_STALE_AFTER_DAYS` (opcional, entero positivo): las push automaticas omiten los dispositivos cuyo `lastSeenAt` es anterior a esa cantidad de dias. No borra registros y no aplica al push de prueba. Sin definir, no se filtra por antiguedad.

### Configuracion de Firebase Admin
- Variables:
  - `GOOGLE_APPLICATION_CREDENTIALS`: ruta absoluta al JSON de la service account del proyecto Firebase de la app (el mismo `project_id` que `google-services.json` / `firebase_options.dart` de Flutter). El archivo debe estar **fuera** de cualquier repositorio.
  - `FIREBASE_PROJECT_ID` (opcional): si no se define, se toma de la service account.
- `applicationDefault()` no valida la credencial al iniciar: el backend arranca igual y el error aparece en el primer envio (`ENOENT` o `app/invalid-credential`). Al iniciar se registra un error si `GOOGLE_APPLICATION_CREDENTIALS` apunta a un archivo inexistente (solo el nombre del archivo) y una advertencia si la variable no esta definida.
- Una service account de otro proyecto Firebase produce `messaging/mismatched-credential` en todos los envios; como fallan todos, no se borran tokens.
- Desarrollo local: definir la variable en `.env` (no versionado) apuntando al JSON local y reiniciar el backend. Probar con `POST /workspace/notifications/test` envia un push real a los dispositivos del usuario autenticado.
- Render: cargar el JSON como Secret File (Render lo monta en `/etc/secrets/<nombre-del-archivo>`) y definir `GOOGLE_APPLICATION_CREDENTIALS` con esa ruta. No subir el JSON a la imagen ni al repositorio.

## Tags

Rutas tenant: `/organizations/:organizationId/workspace/tags`. Aplica la misma regla de autorizacion que Modules y Components (ver "Workspace: catalogos tenant"): lectura para cualquier Membership `ACTIVE`, administracion solo para `OWNER` o `ADMIN` `ACTIVE`.

Unicidad: `(organizationId, normalizedName)`. `normalizedName` es el `name` recortado y pasado a minusculas, por lo que dos tags de la misma organization no pueden diferenciarse solo por mayusculas. Dos organizations distintas si pueden tener el mismo tag.

### GET /organizations/:organizationId/workspace/tags
- Auth: Membership ACTIVE
- Descripcion: Lista tags activas de la organization.

### GET /organizations/:organizationId/workspace/tags/all
- Auth: Membership ACTIVE
- Descripcion: Lista tags activas e inactivas de la organization.

### POST /organizations/:organizationId/workspace/tags
- Auth: Membership ACTIVE + OWNER/ADMIN
- Descripcion: Crea una tag en la organization de la ruta.
- Body:
```json
{
  "name": "Urgente"
}
```
- Errores:
  - 400 `name` vacio, mayor a 100 caracteres, o ya existente en esa organization segun `normalizedName`
  - 403 sin Membership `ACTIVE`, o con role `DEVELOPER` / `MEMBER`

### PATCH /organizations/:organizationId/workspace/tags/:id
- Auth: Membership ACTIVE + OWNER/ADMIN
- Descripcion: Renombra la tag. Actualiza `name` y `normalizedName`.
- Body:
```json
{
  "name": "Urgencia alta"
}
```
- Errores:
  - 400 `normalizedName` duplicado dentro de la misma organization
  - 403 role insuficiente
  - 404 tag inexistente en esa organization

### PATCH /organizations/:organizationId/workspace/tags/:id/active
- Auth: Membership ACTIVE + OWNER/ADMIN
- Descripcion: Activa o desactiva la tag. No existe DELETE fisico de tag.
- Body:
```json
{
  "active": false
}
```
- Errores: 403 role insuficiente; 404 tag inexistente en esa organization.

## Variables recomendadas para pruebas
- organizationId: UUID de una organization donde el usuario autenticado tiene Membership ACTIVE
- otherOrganizationId: UUID de otra organization, para probar aislamiento tenant
- moduleId: UUID valido de modules de esa organization
- componentId: UUID valido de components de esa organization
- discussionId: UUID valido de discussions de esa organization (se captura en Postman al crear la discussion)
- memberDiscussionId: UUID de una discussion creada por el usuario con role MEMBER (Postman)
- discussionsCursor: `pageInfo.nextCursor` de la primera pagina del listado de discussions (se captura en Postman; se usa para la pagina siguiente y para los casos de cursor rechazado)
- discussionsFirstPageId: id de la discussion de esa primera pagina, para comprobar que la pagina siguiente no la repite (Postman)
- otherComponentId: UUID de un component de otherOrganizationId, para probar aislamiento tenant de relaciones (Postman)
- tagId: UUID valido de tags de esa organization
- messageId: UUID valido de discussion_messages de esa discussion (se captura en Postman al crear el mensaje)
- discussionIdempotencyKey / idempotentDiscussionId: clave UUID v4 y discussion de las requests de idempotencia de la creacion (los genera Postman en cada corrida)
- messageIdempotencyKey / idempotentMessageId: clave UUID v4 y mensaje de las requests de idempotencia (los genera Postman en cada corrida)
- developerUserId: UUID de un user con Membership ACTIVE asignable en esa organization (role OWNER, ADMIN o DEVELOPER)
- deviceToken: FCM registration token de Android. Puede ser un valor de prueba (>= 10 caracteres) para registrar/reasignar/desregistrar; el push de prueba es real y tambien llega a los demas dispositivos registrados del usuario
- deviceId: id del registro de `deviceToken` (se captura en Postman al registrarlo; se usa para comprobar idempotencia y reasignacion)
- securityVerificationId: UUID de una security verification del usuario autenticado en esa organization (se captura en Postman al solicitar el codigo)
- securityVerificationCode: codigo de 6 digitos recibido por email; se completa a mano (Postman nunca lo recibe del backend)
- token / invitedUserToken / adminUserToken: Access Tokens de sesion de las tres credenciales principales (usuario principal OWNER, invitado y admin). Los escriben "Login and save token", "Login invited user and save token" y "Login admin user and save token" (carpeta "Auth", `POST /auth/session/login`). Se mantuvieron los nombres para no cambiar los cientos de requests que los usan.
- tokenRefreshToken + tokenExpiresAt, invitedUserRefreshToken + invitedUserTokenExpiresAt, adminUserRefreshToken + adminUserTokenExpiresAt: Refresh Token y vencimiento del Access Token de cada credencial principal.
- Renovacion automatica (pre-request de la coleccion): antes de cada request se mira la variable del header `Authorization` (`Bearer {{token}}`, `{{invitedUserToken}}` o `{{adminUserToken}}`). Si vence en menos de 60 s se llama una sola vez a `POST /auth/refresh` con el Refresh Token de ESA variable y se guardan juntos el Access Token, el Refresh Token nuevo y el vencimiento; las otras credenciales no se tocan. Un candado de 15 s (`credentialRenewalLock_<variable>`) evita usar el mismo Refresh Token dos veces si se lanzan requests en paralelo; ante un 429 se espera `Retry-After` (`credentialRenewalRetryAt_<variable>`) en lugar de reintentar en cada request; ante un 401 o un error de red se descarta el Refresh Token (pudo haberse consumido) y hay que volver a ejecutar el login de esa variable. Las variables de prueba de "Auth Sessions" (session*, secondSession*, logoutAll*) no se renuevan solas, porque esas requests prueban la rotacion explicitamente.
- Volver a ejecutar el login de una credencial principal la reemplaza y cierra la sesion anterior de esa variable. Los logins solo escriben variables de coleccion: borran de globals y del environment activo las copias que dejaba la version anterior de la coleccion (un valor del environment taparia al de la coleccion). No definir estas variables en un environment.
- userId: id del usuario principal (lo guarda su login).
- legacyJwt: JWT con el formato antiguo, para comprobar que se rechaza. Si esta vacio, la coleccion arma uno local con una firma ficticia (se rechaza por no tener `kid`, antes de verificar la firma). Se puede pegar uno real emitido por un backend anterior al Prompt 41: debe responder lo mismo.
- tokenBeforeRenewal / tokenRefreshTokenBeforeRenewal: temporales de las requests que prueban la renovacion automatica (carpeta "Auth"); se borran al terminar.
- logoutAllUserEmail / logoutAllUserPassword: usuario descartable que registra "Auth Sessions" en cada corrida para probar `POST /auth/logout-all` sin revocar `{{token}}`; logoutAllReloginAccessToken / logoutAllReloginRefreshToken: su sesion posterior, que se cierra en la misma carpeta.
- sessionAccessToken / sessionRefreshToken / sessionId: credenciales de la sesion creada por "Session login and save tokens" (carpeta "Auth Sessions"); el refresh las reemplaza por las nuevas
- previousSessionRefreshToken: Refresh Token ya rotado, para comprobar que no vuelve a emitir credenciales
- secondSessionAccessToken / secondSessionRefreshToken / secondSessionId: segunda sesion del mismo usuario (otro dispositivo), revocada con `DELETE /auth/sessions/:sessionId`
- logoutAllSession* / logoutAllOtherSession*: las dos sesiones del usuario descartable que revoca `POST /auth/logout-all`
- Los Refresh Tokens son secretos: no compartir exports de la coleccion ni del environment con valores reales

## Read State / Unread

- El estado `status` de la discussion (NEW, REVIEW, IN_PROGRESS, RESOLVED) representa flujo de trabajo global y no se usa para leido/no leido.
- El estado de lectura es por usuario y se guarda en `discussion_read_states` con `lastReadAt`.
- Si no existe read-state para una discussion+usuario, se interpreta como "nunca leida".
- `isUnread` se calcula comparando `lastReadAt` contra la ultima actividad de la discussion: `GREATEST(updatedAt, createdAt del ultimo mensaje o, si no hay mensajes, createdAt de la discussion)`. Es no leida si `lastReadAt` es anterior.
- Actividad nueva considerada en backend:
  - nuevo mensaje (TEXT, IMAGE, AUDIO, VIDEO, FILE);
  - cambios que modifican `updatedAt`: `title` o `type` (`PATCH .../discussions/:id`) y `status` (`PATCH .../discussions/:id/status`), solo cuando el valor realmente cambia.
- No generan actividad (no modifican `updatedAt`): asignaciones (`.../assignments`), cambios de contexto (modules/components/tags, por `PATCH` o por los endpoints de relaciones), editar o eliminar mensajes, y un `PATCH` sin cambios reales.
- Cambios propios: la actividad que genera un usuario no deja la discussion no leida para ese mismo usuario, sin ocultar actividad de terceros:
  - Crear una discussion deja al creador leido hasta `createdAt` de la discussion.
  - Cambiar `title`/`type`/`status` o enviar un mensaje mueve `lastReadAt` del autor hasta el instante de su propio cambio (`updatedAt` resultante o `createdAt` del mensaje), solo si el autor ya habia leido toda la actividad anterior a ese cambio. Si habia actividad de otros usuarios sin leer (mensajes o cambios), `lastReadAt` no se modifica y la discussion sigue no leida.
  - Si el autor nunca leyo la discussion (sin read-state), su cambio no crea uno.
  - Para el resto de los usuarios el cambio sigue siendo actividad nueva (no leida), como antes.
- `POST .../read` marca leido hasta la ultima actividad de la discussion (`lastReadAt` = esa actividad, sin retroceder un valor posterior), no hasta la hora del servidor de aplicacion.
- Todos los timestamps de lectura y actividad salen del reloj de PostgreSQL; un desfase del reloj del servidor de aplicacion no adelanta ni atrasa la lectura.
- Concurrencia: las escrituras que generan actividad (mensaje nuevo, cambio de `title`/`type`/`status`) se serializan por discussion con un bloqueo de su fila y toman su timestamp despues del bloqueo. Por eso un cambio propio o una lectura nunca marcan como leido un mensaje o cambio de otro usuario que se este escribiendo al mismo tiempo: ese mensaje queda con un timestamp posterior y sigue no leido. Las asignaciones, el contexto y la edicion o eliminacion de mensajes no toman ese bloqueo.
