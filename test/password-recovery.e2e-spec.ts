/**
 * Integracion de `POST /auth/password-recovery/request` y `POST /auth/password-recovery/reset`
 * (Prompt 49) contra un PostgreSQL REAL y AISLADO, con un proveedor de email SIMULADO.
 *
 * Requiere `AUTH_SESSIONS_TEST_DATABASE_URL` apuntando a una base local descartable. La base se recrea
 * (`dropSchema`), igual que en las demas suites que usan la variable: correrlas de a una
 * (`--runInBand`). Sin la variable la suite se omite; con un host que no sea local, falla sin
 * conectarse: nunca corre contra Neon. No lee `.env`, reemplaza `MailService` (no sale ningun email
 * real) y no inicializa Firebase.
 *
 *   AUTH_SESSIONS_TEST_DATABASE_URL=postgres://... npx jest --config test/jest-e2e.json test/password-recovery
 */
import { ConsoleLogger, INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ThrottlerStorage } from '@nestjs/throttler';
import * as bcrypt from 'bcrypt';
import { randomUUID } from 'crypto';
import { join } from 'path';
import { Client } from 'pg';
import * as request from 'supertest';
import { DataSource } from 'typeorm';
import { AuthModule } from '../src/auth/auth.module';
import { User } from '../src/auth/entities/user.entity';
import { hashPassword } from '../src/auth/helpers/password-hashing';
import { hashRefreshToken } from '../src/auth/helpers/refresh-token';
import {
	derivePasswordRecoveryCodeKey,
	hashPasswordRecoveryCode,
} from '../src/auth/helpers/password-recovery-code';
import { AuthSessionsService } from '../src/auth/services/auth-sessions.service';
import { PasswordRecoveryService } from '../src/auth/services/password-recovery.service';
import { GlobalHttpExceptionFilter } from '../src/filters/global-http-exception.filter';
import { MailDeliveryError, MailService, SendMailParams } from '../src/mail/mail.service';
import { MeModule } from '../src/me/me.module';
import { OrganizationsModule } from '../src/organizations/organizations.module';
import { SecurityVerificationsModule } from '../src/security_verifications/security-verifications.module';

const DB_URL = process.env.AUTH_SESSIONS_TEST_DATABASE_URL;
const describeWithDb = DB_URL ? describe : describe.skip;

const JWT_SECRET = `p49-test-secret-${randomUUID()}`;
const CODE_SECRET = `p49-code-secret-${randomUUID()}`;
const PASSWORD = 'Passw0rdP49';
const API = '/api/v1';
const ERROR_KEYS = ['statusCode', 'error', 'message', 'timestamp', 'path'];

const REQUESTED_BODY = {
	ok: true,
	message: 'If the email belongs to an active account, a recovery code will be sent to it',
};
const RESET_BODY = { ok: true, message: 'Password reset successfully. Sign in with the new password' };
const INVALID_CODE = 'Invalid or expired recovery code';
const NEW_PASSWORD_MUST_DIFFER = 'New password must be different from the current password';
const RATE_LIMITED = 'Too many attempts, please try again later';

jest.setTimeout(120_000);

function assertLocalDatabase(url: string): void {
	const { hostname } = new URL(url);
	if (!['localhost', '127.0.0.1', '[::1]', '::1'].includes(hostname)) {
		throw new Error(`Refusing to run destructive tests against non-local host "${hostname}"`);
	}
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/// Proveedor simulado: registra los envios, puede fallar o quedar retenido hasta `release()`.
class FakeMailService {
	readonly sent: SendMailParams[] = [];
	attempts = 0;
	failNext = 0;
	/// Los proximos N envios se "entregan" (quedan en `sent`) pero la respuesta del proveedor se demora
	/// hasta `releaseAccepted()`: Brevo acepto el email y el backend todavia no lo sabe.
	acceptThenHold = 0;
	private readonly heldAccepted: Array<() => void> = [];
	private gate?: Promise<void>;
	private openGate?: () => void;

	releaseAccepted(): void {
		this.heldAccepted.splice(0).forEach((resolve) => resolve());
	}

	hold(): void {
		this.gate = new Promise((resolve) => (this.openGate = resolve));
	}

	release(): void {
		this.openGate?.();
		this.gate = undefined;
	}

	async sendMail(params: SendMailParams): Promise<void> {
		this.attempts++;
		if (this.acceptThenHold > 0) {
			this.acceptThenHold--;
			this.sent.push(params);
			await new Promise<void>((resolve) => this.heldAccepted.push(resolve));
			return;
		}
		if (this.gate) await this.gate;
		if (this.failNext > 0) {
			this.failNext--;
			throw new MailDeliveryError('Email provider rejected the email');
		}
		this.sent.push(params);
	}

	sentTo(email: string): SendMailParams[] {
		return this.sent.filter((mail) => mail.to.email === email);
	}
}

describeWithDb('Password recovery by email (integration, isolated PostgreSQL, simulated Brevo)', () => {
	let app: INestApplication;
	let baseUrl: string;
	let dataSource: DataSource;
	let sessions: AuthSessionsService;
	let recovery: PasswordRecoveryService;
	let throttlerStorage: { storage: Map<string, unknown>; hitExpirations?: Map<string, unknown> };
	const mail = new FakeMailService();

	/// Todo secreto usado o emitido; al final se verifica que nada aparezca en logs ni respuestas.
	const secrets = new Set<string>();
	const codes = new Set<string>();
	const emails = new Set<string>();
	const capturedLogs: string[] = [];
	const recoveryResponses: string[] = [];
	/// Ninguna promesa del procesamiento en segundo plano puede quedar rechazada sin manejo.
	const unhandledRejections: unknown[] = [];
	const onUnhandledRejection = (reason: unknown) => unhandledRejections.push(reason);
	const originalStdout = process.stdout.write.bind(process.stdout);
	const originalStderr = process.stderr.write.bind(process.stderr);

	let ipCounter = 0;
	/// Cada test usa su propia IP (via `X-Forwarded-For` con `trust proxy` de loopback) para no
	/// compartir los cupos en memoria por IP.
	let testIp = '';
	const nextIp = () => `10.49.${Math.floor(++ipCounter / 250)}.${(ipCounter % 250) + 1}`;

	const http = () => request(baseUrl);

	interface TestUser {
		id: string;
		email: string;
		password: string;
	}

	interface Login {
		accessToken: string;
		refreshToken: string;
		sessionId: string;
	}

	function newPassword(label: string): string {
		const value = `N3w${label.replace(/[^A-Za-z]/g, '')}${randomUUID().slice(0, 6)}`;
		secrets.add(value);
		return value;
	}

	async function createUser(label: string, options: { isActive?: boolean; password?: string } = {}): Promise<TestUser> {
		const password = options.password ?? PASSWORD;
		const email = `${label}-${randomUUID().slice(0, 8)}@p49.test`;
		const repository = dataSource.getRepository(User);
		const user = await repository.save(
			repository.create({
				email,
				password: await hashPassword(password),
				fullName: `P49 ${label}`,
				isActive: options.isActive ?? true,
			}),
		);
		secrets.add(password);
		emails.add(email);
		return { id: user.id, email, password };
	}

	function track(login: Login): Login {
		secrets.add(login.accessToken);
		secrets.add(login.refreshToken);
		secrets.add(hashRefreshToken(login.refreshToken));
		return login;
	}

	async function newSession(user: TestUser): Promise<Login> {
		return track(await sessions.createSession(user.id, undefined));
	}

	const record = (response: request.Response) => {
		recoveryResponses.push(JSON.stringify(response.body ?? null));
		return response;
	};

	const requestRecovery = async (body: unknown, ip = testIp) =>
		record(
			await http()
				.post(`${API}/auth/password-recovery/request`)
				.set('X-Forwarded-For', ip)
				.send(body as object),
		);

	const reset = async (body: unknown, ip = testIp) =>
		record(
			await http()
				.post(`${API}/auth/password-recovery/reset`)
				.set('X-Forwarded-For', ip)
				.send(body as object),
		);

	/// supertest no envia la request hasta `.then()`: esto la inicia ya, para que quede bloqueada.
	const start = (run: () => Promise<request.Response>) =>
		new Promise<request.Response>((resolve, reject) => run().then(resolve, reject));

	/// Solicita y devuelve el codigo que llego al email simulado.
	async function requestCode(user: TestUser): Promise<string> {
		const before = mail.sentTo(user.email).length;
		const response = await requestRecovery({ email: user.email });
		expect(response.status).toBe(202);
		await recovery.waitForPendingRequests();
		const delivered = mail.sentTo(user.email);
		expect(delivered).toHaveLength(before + 1);
		return codeFrom(delivered[delivered.length - 1]);
	}

	function codeFrom(params: SendMailParams): string {
		const match = /código de recuperación es: (\d{6})/.exec(params.textContent);
		if (!match) throw new Error('No code in the simulated email');
		codes.add(match[1]);
		return match[1];
	}

	const wrongCode = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, '0');

	async function codeRows(userId: string) {
		return dataSource.query(
			`SELECT id, user_id, status, code_hash, failed_attempts, max_attempts, expires_at, consumed_at,
				invalidated_at, created_at
			FROM password_recovery_codes WHERE user_id = $1 ORDER BY created_at ASC`,
			[userId],
		);
	}

	/// Simula que paso el tiempo: corre hacia atras las fechas de los codigos del usuario.
	async function ageCodes(userId: string, seconds: number) {
		await dataSource.query(
			`UPDATE password_recovery_codes
			SET created_at = created_at - ($2::int * interval '1 second'),
				expires_at = expires_at - ($2::int * interval '1 second')
			WHERE user_id = $1`,
			[userId, seconds],
		);
	}

	async function userRow(userId: string) {
		const rows = await dataSource.query(
			'SELECT id, email, password, "fullName", roles, "isActive", updated_at FROM users WHERE id = $1',
			[userId],
		);
		secrets.add(rows[0].password);
		return rows[0];
	}

	async function activeSessionCount(userId: string): Promise<number> {
		const rows = await dataSource.query(
			`SELECT count(*)::int AS c FROM auth_sessions
			WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > now() AND absolute_expires_at > now()`,
			[userId],
		);
		return rows[0].c;
	}

	async function sessionRow(sessionId: string) {
		const rows = await dataSource.query(
			'SELECT id, revoked_at, revoked_reason FROM auth_sessions WHERE id = $1',
			[sessionId],
		);
		return rows[0];
	}

	async function insertDevice(userId: string, sessionId: string | null): Promise<string> {
		const token = `fcm-p49-${randomUUID()}`;
		await dataSource.query(
			`INSERT INTO user_devices (user_id, session_id, fcm_token, platform, last_seen_at)
			VALUES ($1, $2, $3, 'ANDROID', now())`,
			[userId, sessionId, token],
		);
		return token;
	}

	async function deviceExists(token: string): Promise<boolean> {
		const rows = await dataSource.query('SELECT 1 FROM user_devices WHERE fcm_token = $1', [token]);
		return rows.length > 0;
	}

	const validate = (token: string) => http().get(`${API}/auth/validate`).set('Authorization', `Bearer ${token}`);

	async function refresh(refreshToken: string) {
		const response = await http().post(`${API}/auth/refresh`).set('X-Forwarded-For', testIp).send({ refreshToken });
		if (response.status === 200) track(response.body);
		return response;
	}

	async function loginStatus(user: TestUser, password: string): Promise<number> {
		const response = await http()
			.post(`${API}/auth/session/login`)
			.set('X-Forwarded-For', testIp)
			.send({ email: user.email, password });
		if (response.status === 201) track(response.body);
		return response.status;
	}

	function resetRateLimits(): void {
		throttlerStorage.storage.clear();
		throttlerStorage.hitExpirations?.clear();
	}

	const expectErrorBody = (response: request.Response, status: number, message?: string) => {
		expect(response.status).toBe(status);
		expect(Object.keys(response.body).sort()).toEqual([...ERROR_KEYS].sort());
		if (message !== undefined) expect(response.body.message).toBe(message);
	};

	/// Cuerpo de error sin los campos que cambian en cada request.
	const comparable = (response: request.Response) => {
		const rest: Record<string, unknown> = { ...(response.body ?? {}) };
		delete rest.timestamp;
		return { status: response.status, body: rest, headers: response.headers['retry-after'] ?? null };
	};

	beforeAll(async () => {
		assertLocalDatabase(DB_URL!);
		process.on('unhandledRejection', onUnhandledRejection);

		process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => {
			capturedLogs.push(String(chunk));
			return (originalStdout as (...args: unknown[]) => boolean)(chunk, ...rest);
		}) as typeof process.stdout.write;
		process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => {
			capturedLogs.push(String(chunk));
			return (originalStderr as (...args: unknown[]) => boolean)(chunk, ...rest);
		}) as typeof process.stderr.write;

		process.env.TZ = 'UTC';
		process.env.JWT_SECRET_KEY = JWT_SECRET;
		process.env.SECURITY_VERIFICATION_SECRET = CODE_SECRET;
		delete process.env.DATABASE_URL;
		delete process.env.BREVO_API_KEY;
		delete process.env.GOOGLE_APPLICATION_CREDENTIALS;

		const moduleRef = await Test.createTestingModule({
			imports: [
				ConfigModule.forRoot({ ignoreEnvFile: true, isGlobal: true }),
				TypeOrmModule.forRoot({
					type: 'postgres',
					url: DB_URL,
					autoLoadEntities: true,
					entities: [join(__dirname, '..', 'src', '**', '*.entity.ts')],
					synchronize: true,
					dropSchema: true,
					extra: { max: 20 },
				}),
				AuthModule,
				OrganizationsModule,
				MeModule,
				SecurityVerificationsModule,
			],
		})
			.overrideProvider(MailService)
			.useValue(mail)
			.compile();

		const logger = new ConsoleLogger();
		logger.setLogLevels(['error', 'warn']);
		app = moduleRef.createNestApplication({ logger });
		/// Solo en la prueba: el proxy es el propio cliente (loopback) y fija la IP de cada request.
		app.getHttpAdapter().getInstance().set('trust proxy', 'loopback');
		app.setGlobalPrefix('api/v1');
		app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }));
		app.useGlobalFilters(new GlobalHttpExceptionFilter());
		await app.listen(0, '127.0.0.1');
		baseUrl = await app.getUrl();

		dataSource = app.get(DataSource);
		sessions = app.get(AuthSessionsService);
		recovery = app.get(PasswordRecoveryService);
		throttlerStorage = app.get(ThrottlerStorage);
	});

	beforeEach(() => {
		resetRateLimits();
		testIp = nextIp();
		mail.release();
		mail.failNext = 0;
	});

	afterEach(async () => {
		mail.release();
		mail.acceptThenHold = 0;
		mail.releaseAccepted();
		await recovery?.waitForPendingRequests();
	});

	afterAll(async () => {
		process.off('unhandledRejection', onUnhandledRejection);
		await app?.close();
		process.stdout.write = originalStdout;
		process.stderr.write = originalStderr;
	});

	describe('POST /auth/password-recovery/request', () => {
		it('1/4/5. an active account gets one 6-digit code by email, stored only as a bound HMAC', async () => {
			const user = await createUser('request-existing');
			const response = await requestRecovery({ email: user.email });
			expect(response.status).toBe(202);
			expect(response.body).toEqual(REQUESTED_BODY);
			await recovery.waitForPendingRequests();

			const delivered = mail.sentTo(user.email);
			expect(delivered).toHaveLength(1);
			const [email] = delivered;
			const code = codeFrom(email);
			expect(code).toMatch(/^\d{6}$/);
			expect(email.to).toEqual({ email: user.email, name: 'P49 request-existing' });
			expect(email.subject).toContain('TeamFlow');
			expect(email.subject).not.toContain(code);
			expect(email.textContent).toContain('TeamFlow');
			expect(email.textContent).toContain('10 minutos');
			expect(email.textContent).toMatch(/Si no solicitaste recuperar tu cuenta, ignorá este mensaje/);
			expect(email.htmlContent).toContain(code);
			/// Sin contraseñas, tokens, enlaces ni datos de organizaciones.
			for (const content of [email.textContent, email.htmlContent]) {
				expect(content).not.toContain(user.password);
				expect(content).not.toMatch(/https?:\/\/|tfrt_|eyJ|organizaci/i);
			}

			const rows = await codeRows(user.id);
			expect(rows).toHaveLength(1);
			const [row] = rows;
			expect(row.status).toBe('PENDING');
			expect(row.failed_attempts).toBe(0);
			expect(row.max_attempts).toBe(5);
			const ttl = row.expires_at.getTime() - row.created_at.getTime();
			expect(ttl).toBe(10 * 60 * 1000);
			/// HMAC ligado a la fila y al usuario con la clave derivada; nunca el codigo en claro.
			expect(row.code_hash).toMatch(/^[0-9a-f]{64}$/);
			expect(row.code_hash).not.toContain(code);
			expect(row.code_hash).toBe(
				hashPasswordRecoveryCode(derivePasswordRecoveryCodeKey(CODE_SECRET), { id: row.id, userId: user.id }, code),
			);
			const serialized = JSON.stringify(await dataSource.query('SELECT * FROM password_recovery_codes WHERE id = $1', [row.id]));
			expect(serialized).not.toContain(`"${code}"`);
			expect(serialized).not.toContain(user.email);
			/// La solicitud no crea cuentas ni sesiones.
			expect(await activeSessionCount(user.id)).toBe(0);
		});

		it('2/3/26. unknown, inactive and malformed-but-valid emails get the identical answer and nothing is sent', async () => {
			const active = await createUser('enum-active');
			const inactive = await createUser('enum-inactive', { isActive: false });
			const unknown = `unknown-${randomUUID().slice(0, 8)}@p49.test`;
			emails.add(unknown);
			const usersBefore = await dataSource.query('SELECT count(*)::int AS c FROM users');

			const responses = [
				await requestRecovery({ email: active.email }),
				await requestRecovery({ email: unknown }),
				await requestRecovery({ email: inactive.email }),
				/// Normalizado igual que el login.
				await requestRecovery({ email: `  ${active.email.toUpperCase()}  ` }),
			];
			for (const response of responses) {
				expect(response.status).toBe(202);
				expect(response.body).toEqual(REQUESTED_BODY);
				expect(Object.keys(response.headers)).not.toContain('retry-after');
			}
			await recovery.waitForPendingRequests();

			expect(mail.sentTo(active.email)).toHaveLength(1);
			codeFrom(mail.sentTo(active.email)[0]);
			expect(mail.sentTo(unknown)).toHaveLength(0);
			expect(mail.sentTo(inactive.email)).toHaveLength(0);
			expect(await codeRows(inactive.id)).toHaveLength(0);
			expect(await dataSource.query('SELECT count(*)::int AS c FROM users')).toEqual(usersBefore);
		});

		it('26. the answer never waits for the account lookup nor the email provider', async () => {
			const user = await createUser('no-wait');
			const locker = new Client({ connectionString: DB_URL });
			await locker.connect();
			const attemptsBefore = mail.attempts;
			mail.hold();
			try {
				/// Con la tabla users bloqueada la busqueda de la cuenta no puede avanzar: si la respuesta
				/// dependiera de ella, no llegaria.
				await locker.query('BEGIN');
				await locker.query('LOCK TABLE users IN ACCESS EXCLUSIVE MODE');
				const existing = await requestRecovery({ email: user.email });
				const missing = await requestRecovery({ email: `ghost-${randomUUID().slice(0, 8)}@p49.test` });
				expect(existing.status).toBe(202);
				expect(comparable(existing)).toEqual(comparable(missing));
				expect(mail.attempts).toBe(attemptsBefore);
			} finally {
				await locker.query('ROLLBACK');
				await locker.end();
			}
			/// Liberada la base, el envio empieza recien ahora y queda retenido por el proveedor.
			for (let i = 0; i < 200 && mail.attempts === attemptsBefore; i++) await sleep(25);
			expect(mail.attempts).toBe(attemptsBefore + 1);
			expect(mail.sentTo(user.email)).toHaveLength(0);
			mail.release();
			await recovery.waitForPendingRequests();
			expect(mail.sentTo(user.email)).toHaveLength(1);
			codeFrom(mail.sentTo(user.email)[0]);
		});

		it('rejects malformed bodies with 400 before any lookup', async () => {
			const invalid: unknown[] = [
				{},
				{ email: '' },
				{ email: 'not-an-email' },
				{ email: 123 },
				{ email: ['a@p49.test'] },
				{ email: `${'a'.repeat(320)}@p49.test` },
				{ email: 'a@p49.test', userId: randomUUID() },
				{ email: 'a@p49.test', code: '123456' },
			];
			for (const body of invalid) {
				resetRateLimits();
				expectErrorBody(await requestRecovery(body), 400);
			}
			await recovery.waitForPendingRequests();
			expect(mail.sent.filter((m) => m.to.email === 'a@p49.test')).toHaveLength(0);
		});

		it('10. a new code replaces the previous one; requests inside the 60 s cooldown are ignored', async () => {
			const user = await createUser('resend');
			const first = await requestCode(user);

			/// Dentro del cooldown: misma respuesta, sin email y el primer codigo sigue valido.
			const ignored = await requestRecovery({ email: user.email });
			expect(ignored.status).toBe(202);
			expect(ignored.body).toEqual(REQUESTED_BODY);
			await recovery.waitForPendingRequests();
			expect(mail.sentTo(user.email)).toHaveLength(1);
			expect((await codeRows(user.id)).map((r: { status: string }) => r.status)).toEqual(['PENDING']);

			await ageCodes(user.id, 61);
			const second = await requestCode(user);
			const rows = await codeRows(user.id);
			expect(rows.map((r: { status: string }) => r.status)).toEqual(['SUPERSEDED', 'PENDING']);
			expect(rows[0].invalidated_at).not.toBeNull();

			if (first !== second) expectErrorBody(await reset({ email: user.email, code: first, newPassword: newPassword('resend') }), 400, INVALID_CODE);
			expect((await reset({ email: user.email, code: second, newPassword: newPassword('resend') })).body).toEqual(RESET_BODY);
		});

		it('12. per-account limits live in the database: 5 codes per hour survive a restart of the in-memory limits', async () => {
			const user = await createUser('account-quota');
			for (let i = 0; i < 5; i++) {
				resetRateLimits();
				await requestCode(user);
				await ageCodes(user.id, 61);
			}
			/// Sexta solicitud dentro de la hora: los contadores en memoria se reinician (como tras un
			/// reinicio del proceso) pero el cupo en la base la descarta en silencio.
			resetRateLimits();
			const response = await requestRecovery({ email: user.email });
			expect(response.status).toBe(202);
			expect(response.body).toEqual(REQUESTED_BODY);
			await recovery.waitForPendingRequests();
			expect(mail.sentTo(user.email)).toHaveLength(5);
			expect(await codeRows(user.id)).toHaveLength(5);

			/// Pasada la hora vuelve a emitir.
			await ageCodes(user.id, 3600);
			resetRateLimits();
			await requestCode(user);

			/// Cupo de 24 h: 10 codigos.
			const daily = await createUser('account-quota-daily');
			for (let i = 0; i < 10; i++) {
				resetRateLimits();
				await requestCode(daily);
				await ageCodes(daily.id, i % 5 === 4 ? 3601 : 61);
			}
			resetRateLimits();
			await requestRecovery({ email: daily.email });
			await recovery.waitForPendingRequests();
			expect(mail.sentTo(daily.email)).toHaveLength(10);
			const logs = capturedLogs.join('');
			expect(logs).toContain('Password recovery request ignored: per-account limit reached');
		});

		it('12. limits requests per email in memory (5 / 1 h) from different IPs, existing or not', async () => {
			const user = await createUser('email-limit');
			const unknown = `email-limit-${randomUUID().slice(0, 8)}@p49.test`;
			for (const email of [user.email, unknown]) {
				const statuses: number[] = [];
				let limited: request.Response | undefined;
				for (let i = 0; i < 6; i++) {
					const response = await requestRecovery({ email }, nextIp());
					statuses.push(response.status);
					if (response.status === 429) limited = response;
				}
				expect(statuses).toEqual([202, 202, 202, 202, 202, 429]);
				expectErrorBody(limited!, 429, RATE_LIMITED);
				expect(Number(limited!.headers['retry-after'])).toBeGreaterThan(0);
			}
			await recovery.waitForPendingRequests();
			/// Solo el primero envio email (el resto cayo en el cooldown por cuenta).
			expect(mail.sentTo(user.email)).toHaveLength(1);
			codeFrom(mail.sentTo(user.email)[0]);
		});

		it('11. limits requests per IP (5 / 1 min) across different emails', async () => {
			const statuses: number[] = [];
			let limited: request.Response | undefined;
			for (let i = 0; i < 6; i++) {
				const response = await requestRecovery({ email: `ip-limit-${i}-${randomUUID().slice(0, 6)}@p49.test` });
				statuses.push(response.status);
				if (response.status === 429) limited = response;
			}
			expect(statuses).toEqual([202, 202, 202, 202, 202, 429]);
			expectErrorBody(limited!, 429, RATE_LIMITED);
			expect(Number(limited!.headers['retry-after'])).toBeGreaterThan(0);
			/// Otra IP no comparte el cupo.
			expect((await requestRecovery({ email: 'other-ip@p49.test' }, nextIp())).status).toBe(202);
		});

		it('13. a provider failure never leaves a usable code and keeps the previous one valid', async () => {
			const user = await createUser('brevo-failure');
			const previous = await requestCode(user);
			await ageCodes(user.id, 61);

			mail.failNext = 1;
			const response = await requestRecovery({ email: user.email });
			expect(response.status).toBe(202);
			expect(response.body).toEqual(REQUESTED_BODY);
			await recovery.waitForPendingRequests();

			const rows = await codeRows(user.id);
			expect(rows.map((r: { status: string }) => r.status)).toEqual(['PENDING', 'DELIVERY_FAILED']);
			expect(rows[1].invalidated_at).not.toBeNull();
			/// El codigo fallido cuenta para el cooldown: un reintento inmediato no envia nada.
			await requestRecovery({ email: user.email });
			await recovery.waitForPendingRequests();
			expect(mail.sentTo(user.email)).toHaveLength(1);
			expect(capturedLogs.join('')).toContain('Password recovery email could not be delivered: the code was invalidated');

			/// El codigo anterior sigue sirviendo.
			expect((await reset({ email: user.email, code: previous, newPassword: newPassword('brevo') })).body).toEqual(RESET_BODY);
		});

		it('13. an email accepted by the provider while the code was being sent does not survive a reset in between', async () => {
			const user = await createUser('sending-reset');
			const first = await requestCode(user);
			await ageCodes(user.id, 61);

			mail.hold();
			await requestRecovery({ email: user.email });
			for (let i = 0; i < 100 && (await codeRows(user.id)).length < 2; i++) await sleep(20);
			expect((await codeRows(user.id)).map((r: { status: string }) => r.status)).toEqual(['PENDING', 'SENDING']);

			/// Mientras el segundo se envia, el primero se usa: el segundo ya no se activa.
			expect((await reset({ email: user.email, code: first, newPassword: newPassword('sending') })).body).toEqual(RESET_BODY);
			mail.release();
			await recovery.waitForPendingRequests();
			const second = codeFrom(mail.sentTo(user.email)[1]);
			expect((await codeRows(user.id)).map((r: { status: string }) => r.status)).toEqual(['CONSUMED', 'SUPERSEDED']);
			expectErrorBody(await reset({ email: user.email, code: second, newPassword: newPassword('sending') }), 400, INVALID_CODE);
		});
	});

	describe('POST /auth/password-recovery/reset', () => {
		it('14/17/18/19/20/21/28. resets the password, revokes every session, refresh token and FCM device, and issues nothing', async () => {
			const user = await createUser('reset-ok');
			const sessionA = await newSession(user);
			const sessionB = await newSession(user);
			const deviceA = await insertDevice(user.id, sessionA.sessionId);
			const deviceB = await insertDevice(user.id, sessionB.sessionId);
			const legacyDevice = await insertDevice(user.id, null);
			const bystander = await createUser('reset-bystander');
			const bystanderSession = await newSession(bystander);
			const bystanderBefore = await userRow(bystander.id);
			const before = await userRow(user.id);

			const code = await requestCode(user);
			const replacement = newPassword('reset-ok');
			const response = await reset({ email: user.email, code, newPassword: replacement });
			expect(response.status).toBe(200);
			expect(response.body).toEqual(RESET_BODY);
			expect(Object.keys(response.headers)).not.toContain('set-cookie');

			const after = await userRow(user.id);
			expect(after.password).not.toBe(before.password);
			expect(await bcrypt.compare(replacement, after.password)).toBe(true);
			expect(after.updated_at.getTime()).toBeGreaterThanOrEqual(before.updated_at.getTime());
			expect(after.email).toBe(before.email);
			expect(after.roles).toEqual(before.roles);

			/// 17/18: sesiones revocadas, Access y Refresh Tokens inutilizables.
			expect(await activeSessionCount(user.id)).toBe(0);
			for (const session of [sessionA, sessionB]) {
				expect((await sessionRow(session.sessionId)).revoked_reason).toBe('PASSWORD_CHANGED');
				expect((await validate(session.accessToken)).status).toBe(401);
				expect((await refresh(session.refreshToken)).status).toBe(401);
			}
			/// 19: dispositivos de esas sesiones borrados; el historico sin sesion no.
			expect(await deviceExists(deviceA)).toBe(false);
			expect(await deviceExists(deviceB)).toBe(false);
			expect(await deviceExists(legacyDevice)).toBe(true);

			/// 20/21: login solo con la nueva.
			expect(await loginStatus(user, user.password)).toBe(401);
			expect(await loginStatus(user, replacement)).toBe(201);

			/// Codigo consumido.
			const rows = await codeRows(user.id);
			expect(rows[0].status).toBe('CONSUMED');
			expect(rows[0].consumed_at).not.toBeNull();

			/// Otros usuarios intactos.
			expect(await userRow(bystander.id)).toEqual(bystanderBefore);
			expect((await validate(bystanderSession.accessToken)).status).toBe(200);
		});

		it('8. a consumed code cannot be used twice', async () => {
			const user = await createUser('reuse');
			const code = await requestCode(user);
			expect((await reset({ email: user.email, code, newPassword: newPassword('reuse-a') })).status).toBe(200);
			const hash = (await userRow(user.id)).password;
			expectErrorBody(await reset({ email: user.email, code, newPassword: newPassword('reuse-b') }), 400, INVALID_CODE);
			expect((await userRow(user.id)).password).toBe(hash);
		});

		it('7/9. wrong codes count; the fifth locks the code even for the right one', async () => {
			const user = await createUser('attempts');
			const code = await requestCode(user);
			const before = await userRow(user.id);

			expectErrorBody(await reset({ email: user.email, code: wrongCode(code), newPassword: newPassword('a') }), 400, INVALID_CODE);
			expect((await codeRows(user.id))[0].failed_attempts).toBe(1);

			/// Despues de un fallo el codigo correcto todavia sirve.
			const other = await createUser('attempts-recover');
			const otherCode = await requestCode(other);
			expectErrorBody(await reset({ email: other.email, code: wrongCode(otherCode), newPassword: newPassword('b') }), 400, INVALID_CODE);
			expect((await reset({ email: other.email, code: otherCode, newPassword: newPassword('b') })).status).toBe(200);

			for (let i = 2; i <= 5; i++) {
				expectErrorBody(await reset({ email: user.email, code: wrongCode(code), newPassword: newPassword('a') }), 400, INVALID_CODE);
			}
			const [row] = await codeRows(user.id);
			expect(row.status).toBe('LOCKED');
			expect(row.failed_attempts).toBe(5);
			expect(row.invalidated_at).not.toBeNull();

			expectErrorBody(await reset({ email: user.email, code, newPassword: newPassword('a') }), 400, INVALID_CODE);
			expect(await userRow(user.id)).toEqual(before);
			/// Un codigo nuevo vuelve a habilitar el reset.
			await ageCodes(user.id, 61);
			const fresh = await requestCode(user);
			expect((await reset({ email: user.email, code: fresh, newPassword: newPassword('a') })).status).toBe(200);
		});

		it('6. an expired code is rejected and marked EXPIRED', async () => {
			const user = await createUser('expired');
			const code = await requestCode(user);
			await dataSource.query(`UPDATE password_recovery_codes SET expires_at = now() - interval '1 second' WHERE user_id = $1`, [user.id]);
			const before = await userRow(user.id);

			expectErrorBody(await reset({ email: user.email, code, newPassword: newPassword('expired') }), 400, INVALID_CODE);
			const [row] = await codeRows(user.id);
			expect(row.status).toBe('EXPIRED');
			expect(row.failed_attempts).toBe(0);
			expect(await userRow(user.id)).toEqual(before);
		});

		it('15. applies the shared password rules and rejects malformed bodies without touching the code', async () => {
			const user = await createUser('rules');
			const code = await requestCode(user);
			const invalid: unknown[] = [
				{ email: user.email, code, newPassword: 'short' },
				{ email: user.email, code, newPassword: 'alllowercase1' },
				{ email: user.email, code, newPassword: 'NoDigitsOrSymbols' },
				{ email: user.email, code, newPassword: `Aa1${'x'.repeat(50)}` },
				{ email: user.email, code, newPassword: 12345678 },
				{ email: user.email, code: '12345', newPassword: newPassword('rules') },
				{ email: user.email, code: '1234567', newPassword: newPassword('rules') },
				{ email: user.email, code: 'abcdef', newPassword: newPassword('rules') },
				{ email: user.email, code: 123456, newPassword: newPassword('rules') },
				{ email: 'not-an-email', code, newPassword: newPassword('rules') },
				{ code, newPassword: newPassword('rules') },
				{ email: user.email, code, newPassword: newPassword('rules'), userId: user.id },
			];
			for (const body of invalid) {
				resetRateLimits();
				expectErrorBody(await reset(body), 400);
			}
			const [row] = await codeRows(user.id);
			expect(row.status).toBe('PENDING');
			expect(row.failed_attempts).toBe(0);
			resetRateLimits();
			expect((await reset({ email: user.email, code, newPassword: newPassword('rules') })).status).toBe(200);
		});

		it('16. rejects the current password after a valid code, without consuming the code', async () => {
			const user = await createUser('same');
			const session = await newSession(user);
			const code = await requestCode(user);

			/// Sin el codigo correcto no se revela si la contraseña propuesta es la vigente.
			expectErrorBody(await reset({ email: user.email, code: wrongCode(code), newPassword: user.password }), 400, INVALID_CODE);
			expectErrorBody(await reset({ email: user.email, code, newPassword: user.password }), 400, NEW_PASSWORD_MUST_DIFFER);
			const [row] = await codeRows(user.id);
			expect(row.status).toBe('PENDING');
			expect(row.failed_attempts).toBe(1);
			expect((await validate(session.accessToken)).status).toBe(200);

			expect((await reset({ email: user.email, code, newPassword: newPassword('same') })).status).toBe(200);
		});

		it('26. every rejection looks the same: unknown email, inactive account, no code, wrong code', async () => {
			const withCode = await createUser('enum-reset-code');
			const code = await requestCode(withCode);
			const withoutCode = await createUser('enum-reset-nocode');
			const inactive = await createUser('enum-reset-inactive', { isActive: false });
			const body = (email: string) => ({ email, code: wrongCode(code), newPassword: newPassword('enum') });

			const responses = [
				await reset(body(withCode.email)),
				await reset(body(withoutCode.email)),
				await reset(body(inactive.email)),
				await reset(body(`ghost-${randomUUID().slice(0, 8)}@p49.test`)),
			];
			const shapes = responses.map((response) => {
				const shape = comparable(response);
				return { ...shape, body: { ...shape.body, path: undefined } };
			});
			for (const shape of shapes) expect(shape).toEqual(shapes[0]);
			expectErrorBody(responses[0], 400, INVALID_CODE);
		});

		it('a deactivated account cannot use a code issued while it was active', async () => {
			const user = await createUser('deactivated');
			const code = await requestCode(user);
			await dataSource.query('UPDATE users SET "isActive" = false WHERE id = $1', [user.id]);
			const before = await userRow(user.id);
			expectErrorBody(await reset({ email: user.email, code, newPassword: newPassword('deactivated') }), 400, INVALID_CODE);
			expect(await userRow(user.id)).toEqual(before);
		});

		it('11/12. limits resets per IP (10 / 1 min) and per email (10 / 15 min)', async () => {
			const user = await createUser('reset-rate');
			const code = await requestCode(user);
			/// Por email, desde IPs distintas (no consume el codigo: sus intentos van a otra cuenta).
			const target = `reset-rate-${randomUUID().slice(0, 8)}@p49.test`;
			const statuses: number[] = [];
			for (let i = 0; i < 11; i++) {
				statuses.push((await reset({ email: target, code: '000000', newPassword: newPassword('rate') }, nextIp())).status);
			}
			expect(statuses).toEqual([...Array(10).fill(400), 429]);

			/// Por IP con emails distintos.
			const ip = nextIp();
			for (let i = 0; i < 10; i++) {
				expect((await reset({ email: `ip-${i}-${randomUUID().slice(0, 6)}@p49.test`, code: '000000', newPassword: newPassword('rate') }, ip)).status).toBe(400);
			}
			const limited = await reset({ email: user.email, code, newPassword: newPassword('rate') }, ip);
			expectErrorBody(limited, 429, RATE_LIMITED);
			expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
			expect((await codeRows(user.id))[0].status).toBe('PENDING');
		});
	});

	describe('Concurrency (real PostgreSQL transactions)', () => {
		let observer: Client;
		let locker: Client;

		beforeEach(async () => {
			observer = new Client({ connectionString: DB_URL });
			locker = new Client({ connectionString: DB_URL });
			await observer.connect();
			await locker.connect();
		});

		afterEach(async () => {
			await locker.query('ROLLBACK').catch(() => undefined);
			await locker.end();
			await observer.end();
		});

		async function waitForBlockedStatements(pattern: string, expected: number) {
			for (let i = 0; i < 300; i++) {
				const { rows } = await observer.query(
					`SELECT count(*)::int AS c FROM pg_stat_activity
					WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE $1`,
					[pattern],
				);
				if (rows[0].c >= expected) return rows[0].c;
				await sleep(50);
			}
			const { rows: activity } = await observer.query(
				`SELECT state, wait_event_type, wait_event, left(query, 80) AS q FROM pg_stat_activity WHERE datname = current_database()`,
			);
			throw new Error(`Expected ${expected} statements blocked on ${pattern}: ${JSON.stringify(activity)}`);
		}

		const CODE_LOCK = '%FROM password_recovery_codes%FOR UPDATE%';
		const USER_LOCK = '%FROM users WHERE id = $1 FOR UPDATE%';
		const REVOKE = '%UPDATE auth_sessions SET revoked_at%';
		const ROTATE = '%UPDATE auth_sessions AS s%';
		const LOGIN_INSERT = '%WITH stale AS%';
		const CHANGE_UPDATE = '%UPDATE "users"%';
		const ADVISORY = '%pg_advisory_xact_lock%';

		it('22. two simultaneous resets with the same code: exactly one wins', async () => {
			const user = await createUser('race-reset');
			const code = await requestCode(user);
			const [row] = await codeRows(user.id);
			const passwordA = newPassword('race-a');
			const passwordB = newPassword('race-b');

			await locker.query('BEGIN');
			await locker.query('SELECT id FROM password_recovery_codes WHERE id = $1 FOR UPDATE', [row.id]);
			const pending = [
				start(() => reset({ email: user.email, code, newPassword: passwordA })),
				start(() => reset({ email: user.email, code, newPassword: passwordB })),
			];
			expect(await waitForBlockedStatements(CODE_LOCK, 2)).toBe(2);
			await locker.query('COMMIT');
			const responses = await Promise.all(pending);

			const winners = responses.filter((r) => r.status === 200);
			expect(winners).toHaveLength(1);
			expectErrorBody(responses.find((r) => r.status !== 200)!, 400, INVALID_CODE);
			const winnerPassword = responses[0].status === 200 ? passwordA : passwordB;
			const loserPassword = winnerPassword === passwordA ? passwordB : passwordA;
			const hash = (await userRow(user.id)).password;
			expect(await bcrypt.compare(winnerPassword, hash)).toBe(true);
			expect(await bcrypt.compare(loserPassword, hash)).toBe(false);
			expect((await codeRows(user.id))[0].status).toBe('CONSUMED');
		});

		it('22. many simultaneous wrong guesses cannot evaluate more than 5 codes', async () => {
			const user = await createUser('race-guesses');
			const code = await requestCode(user);
			const guesses = Array.from({ length: 9 }, (_, i) => String((Number(code) + i + 1) % 1_000_000).padStart(6, '0'));
			const responses = await Promise.all(
				[...guesses, code].map((guess, i) => reset({ email: user.email, code: guess, newPassword: newPassword(`g${i}`) }, nextIp())),
			);
			const [row] = await codeRows(user.id);
			if (row.status === 'CONSUMED') {
				/// El correcto llego antes del quinto fallo.
				expect(responses.filter((r) => r.status === 200)).toHaveLength(1);
				expect(row.failed_attempts).toBeLessThan(5);
			} else {
				expect(row.status).toBe('LOCKED');
				expect(row.failed_attempts).toBe(5);
				expect(responses.filter((r) => r.status === 200)).toHaveLength(0);
			}
		});

		it('two simultaneous requests for the same account issue a single code (in process and across instances)', async () => {
			const user = await createUser('race-request');
			mail.hold();
			const responses = await Promise.all([
				requestRecovery({ email: user.email }, nextIp()),
				requestRecovery({ email: user.email }, nextIp()),
				requestRecovery({ email: ` ${user.email.toUpperCase()}`, }, nextIp()),
			]);
			for (const response of responses) expect(response.body).toEqual(REQUESTED_BODY);
			mail.release();
			await recovery.waitForPendingRequests();
			expect(mail.sentTo(user.email)).toHaveLength(1);
			codeFrom(mail.sentTo(user.email)[0]);
			expect(await codeRows(user.id)).toHaveLength(1);

			/// Sin la deduplicacion del proceso (dos instancias): el advisory lock serializa la emision.
			const other = await createUser('race-request-instances');
			await locker.query('BEGIN');
			await locker.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [49_001, other.id]);
			const processRequest = (recovery as unknown as { processRequest(email: string): Promise<void> }).processRequest.bind(recovery);
			const jobs = [processRequest(other.email), processRequest(other.email)];
			expect(await waitForBlockedStatements(ADVISORY, 2)).toBe(2);
			await locker.query('COMMIT');
			await Promise.all(jobs);
			expect(mail.sentTo(other.email)).toHaveLength(1);
			codeFrom(mail.sentTo(other.email)[0]);
			expect((await codeRows(other.id)).map((r: { status: string }) => r.status)).toEqual(['PENDING']);
		});

		it('a code that expires while the reset waits for its lock is rejected', async () => {
			const user = await createUser('race-expiry');
			const code = await requestCode(user);
			const [row] = await codeRows(user.id);
			await locker.query('BEGIN');
			await locker.query(`UPDATE password_recovery_codes SET expires_at = now() WHERE id = $1`, [row.id]);
			const pending = start(() => reset({ email: user.email, code, newPassword: newPassword('expiry') }));
			await waitForBlockedStatements(CODE_LOCK, 1);
			await locker.query('COMMIT');
			expectErrorBody(await pending, 400, INVALID_CODE);
			expect((await codeRows(user.id))[0].status).toBe('EXPIRED');
			expect(await loginStatus(user, user.password)).toBe(201);
		});

		it('23. a login with the old password racing the reset never leaves a session', async () => {
			/// a) El reset ya cambio la contraseña y espera para revocar: el login espera y no crea sesion.
			const user = await createUser('race-login-after');
			const existing = await newSession(user);
			const code = await requestCode(user);
			await locker.query('BEGIN');
			await locker.query('SELECT id FROM auth_sessions WHERE id = $1 FOR UPDATE', [existing.sessionId]);
			const pendingReset = start(() => reset({ email: user.email, code, newPassword: newPassword('login-after') }));
			await waitForBlockedStatements(REVOKE, 1);
			const pendingLogin = start(() =>
				http().post(`${API}/auth/session/login`).set('X-Forwarded-For', testIp).send({ email: user.email, password: user.password }),
			);
			await waitForBlockedStatements(LOGIN_INSERT, 1);
			await locker.query('COMMIT');
			const [resetResponse, loginResponse] = await Promise.all([pendingReset, pendingLogin]);
			expect(resetResponse.status).toBe(200);
			expectErrorBody(loginResponse, 401, 'Credentials are not valid');
			expect(loginResponse.body.accessToken).toBeUndefined();
			expect(await activeSessionCount(user.id)).toBe(0);

			/// b) El login inserta su sesion antes de que el reset tome los locks: el reset la revoca.
			const other = await createUser('race-login-before');
			const otherCode = await requestCode(other);
			const [row] = await codeRows(other.id);
			await locker.query('BEGIN');
			await locker.query('SELECT id FROM password_recovery_codes WHERE id = $1 FOR UPDATE', [row.id]);
			const pendingOtherReset = start(() => reset({ email: other.email, code: otherCode, newPassword: newPassword('login-before') }));
			await waitForBlockedStatements(CODE_LOCK, 1);
			const early = await http().post(`${API}/auth/session/login`).set('X-Forwarded-For', testIp).send({ email: other.email, password: other.password });
			expect(early.status).toBe(201);
			track(early.body);
			await locker.query('COMMIT');
			expect((await pendingOtherReset).status).toBe(200);
			expect((await sessionRow(early.body.sessionId)).revoked_reason).toBe('PASSWORD_CHANGED');
			expect((await validate(early.body.accessToken)).status).toBe(401);
			expect((await refresh(early.body.refreshToken)).status).toBe(401);
			expect(await activeSessionCount(other.id)).toBe(0);
		});

		it('24. a refresh racing the reset never leaves a usable session', async () => {
			for (const order of ['refresh-first', 'reset-first']) {
				resetRateLimits();
				const user = await createUser(`race-refresh-${order}`);
				const session = await newSession(user);
				const code = await requestCode(user);

				await locker.query('BEGIN');
				await locker.query('SELECT id FROM auth_sessions WHERE id = $1 FOR UPDATE', [session.sessionId]);
				const startReset = () => start(() => reset({ email: user.email, code, newPassword: newPassword(order) }));
				let refreshPromise: Promise<request.Response>;
				let resetPromise: Promise<request.Response>;
				if (order === 'refresh-first') {
					refreshPromise = start(() => refresh(session.refreshToken));
					await waitForBlockedStatements(ROTATE, 1);
					resetPromise = startReset();
					await waitForBlockedStatements(REVOKE, 1);
				} else {
					resetPromise = startReset();
					await waitForBlockedStatements(REVOKE, 1);
					refreshPromise = start(() => refresh(session.refreshToken));
					await waitForBlockedStatements(ROTATE, 1);
				}
				await locker.query('COMMIT');
				const [refreshResponse, resetResponse] = await Promise.all([refreshPromise, resetPromise]);

				expect(resetResponse.status).toBe(200);
				expect(refreshResponse.status).toBe(order === 'refresh-first' ? 200 : 401);
				if (refreshResponse.status === 200) {
					expect((await validate(refreshResponse.body.accessToken)).status).toBe(401);
					expect((await refresh(refreshResponse.body.refreshToken)).status).toBe(401);
				}
				expect((await refresh(session.refreshToken)).status).toBe(401);
				expect(await activeSessionCount(user.id)).toBe(0);
			}
		});

		it('7. a reset racing the authenticated password change ends with the later one and no sessions', async () => {
			for (const order of ['reset-first', 'change-first']) {
				resetRateLimits();
				const user = await createUser(`race-change-${order}`);
				const session = await newSession(user);
				const code = await requestCode(user);
				const viaReset = newPassword(`${order}-reset`);
				const viaChange = newPassword(`${order}-change`);

				await locker.query('BEGIN');
				await locker.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [user.id]);
				const startReset = () => start(() => reset({ email: user.email, code, newPassword: viaReset }));
				const startChange = () =>
					start(async () =>
						http()
							.post(`${API}/me/password`)
							.set('Authorization', `Bearer ${session.accessToken}`)
							.set('X-Forwarded-For', testIp)
							.send({ currentPassword: user.password, newPassword: viaChange }),
					);
				let resetPromise: Promise<request.Response>;
				let changePromise: Promise<request.Response>;
				if (order === 'reset-first') {
					resetPromise = startReset();
					await waitForBlockedStatements(USER_LOCK, 1);
					changePromise = startChange();
					await waitForBlockedStatements(CHANGE_UPDATE, 1);
				} else {
					changePromise = startChange();
					await waitForBlockedStatements(CHANGE_UPDATE, 1);
					resetPromise = startReset();
					await waitForBlockedStatements(USER_LOCK, 1);
				}
				await locker.query('COMMIT');
				const [resetResponse, changeResponse] = await Promise.all([resetPromise, changePromise]);

				/// El reset siempre gana (es el codigo del dueño del email); el cambio que llega despues
				/// encuentra su sesion revocada.
				expect(resetResponse.status).toBe(200);
				if (order === 'reset-first') expectErrorBody(changeResponse, 401, 'Token not valid');
				else expect(changeResponse.status).toBe(200);
				const hash = (await userRow(user.id)).password;
				expect(await bcrypt.compare(viaReset, hash)).toBe(true);
				expect(await bcrypt.compare(viaChange, hash)).toBe(false);
				expect(await activeSessionCount(user.id)).toBe(0);
				expect(await loginStatus(user, user.password)).toBe(401);
				expect(await loginStatus(user, viaChange)).toBe(401);
				expect(await loginStatus(user, viaReset)).toBe(201);
			}
		});
	});

	describe('Failures', () => {
		it('25. a database failure inside the reset transaction rolls everything back', async () => {
			const failures = [
				{ table: 'user_devices', event: 'DELETE' },
				{ table: 'auth_sessions', event: 'UPDATE' },
				{ table: 'password_recovery_codes', event: 'UPDATE' },
			];
			for (const failure of failures) {
				resetRateLimits();
				const user = await createUser(`rollback-${failure.table}`);
				const session = await newSession(user);
				const device = await insertDevice(user.id, session.sessionId);
				const code = await requestCode(user);
				const before = await userRow(user.id);
				const replacement = newPassword('rollback');

				await dataSource.query(`CREATE OR REPLACE FUNCTION p49_fail() RETURNS trigger LANGUAGE plpgsql AS $$
					BEGIN RAISE EXCEPTION 'p49 forced failure'; END $$`);
				await dataSource.query(
					`CREATE TRIGGER p49_fail BEFORE ${failure.event} ON ${failure.table} FOR EACH ROW EXECUTE FUNCTION p49_fail()`,
				);
				let response: request.Response;
				try {
					response = await reset({ email: user.email, code, newPassword: replacement });
				} finally {
					await dataSource.query(`DROP TRIGGER p49_fail ON ${failure.table}`);
					await dataSource.query('DROP FUNCTION p49_fail()');
				}

				expectErrorBody(response, 500, 'Internal server error');
				expect(await userRow(user.id)).toEqual(before);
				const [row] = await codeRows(user.id);
				expect(row.status).toBe('PENDING');
				expect(row.failed_attempts).toBe(0);
				expect(await activeSessionCount(user.id)).toBe(1);
				expect(await deviceExists(device)).toBe(true);
				expect((await validate(session.accessToken)).status).toBe(200);
				expect(await loginStatus(user, replacement)).toBe(401);

				/// Reintento sin fallas: funciona con el mismo codigo.
				expect((await reset({ email: user.email, code, newPassword: replacement })).status).toBe(200);
				expect(await activeSessionCount(user.id)).toBe(0);
			}
		});

		it('a database failure while issuing a code sends nothing and leaves no code', async () => {
			const user = await createUser('issue-failure');
			await dataSource.query(`CREATE OR REPLACE FUNCTION p49_fail() RETURNS trigger LANGUAGE plpgsql AS $$
				BEGIN RAISE EXCEPTION 'p49 forced issue failure'; END $$`);
			await dataSource.query('CREATE TRIGGER p49_fail BEFORE INSERT ON password_recovery_codes FOR EACH ROW EXECUTE FUNCTION p49_fail()');
			try {
				const response = await requestRecovery({ email: user.email });
				expect(response.status).toBe(202);
				expect(response.body).toEqual(REQUESTED_BODY);
				await recovery.waitForPendingRequests();
			} finally {
				await dataSource.query('DROP TRIGGER p49_fail ON password_recovery_codes');
				await dataSource.query('DROP FUNCTION p49_fail()');
			}
			expect(mail.sentTo(user.email)).toHaveLength(0);
			expect(await codeRows(user.id)).toHaveLength(0);
			expect(capturedLogs.join('')).toContain('Password recovery request failed');
			/// Sin cooldown consumido: el siguiente intento funciona.
			await requestCode(user);
		});
	});

	describe('Delivery after the 202 (audit)', () => {
		let observer: Client;
		let locker: Client;

		beforeEach(async () => {
			observer = new Client({ connectionString: DB_URL });
			locker = new Client({ connectionString: DB_URL });
			await observer.connect();
			await locker.connect();
		});

		afterEach(async () => {
			await locker.query('ROLLBACK').catch(() => undefined);
			await locker.end();
			await observer.end();
		});

		async function blockedPid(pattern: string): Promise<number> {
			for (let i = 0; i < 300; i++) {
				const { rows } = await observer.query(
					`SELECT pid FROM pg_stat_activity
					WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE $1`,
					[pattern],
				);
				if (rows.length) return rows[0].pid as number;
				await sleep(50);
			}
			throw new Error(`No statement blocked on ${pattern}`);
		}

		/// Corta la conexion de la base de una sentencia bloqueada: la base "se pierde" a mitad de la
		/// operacion y PostgreSQL deshace su transaccion, igual que si el proceso muriera.
		async function dropConnectionOf(pattern: string): Promise<void> {
			const pid = await blockedPid(pattern);
			await observer.query('SELECT pg_terminate_backend($1)', [pid]);
		}

		async function waitForMails(email: string, count: number): Promise<void> {
			for (let i = 0; i < 200 && mail.sentTo(email).length < count; i++) await sleep(25);
			expect(mail.sentTo(email)).toHaveLength(count);
		}

		const statuses = async (userId: string) => (await codeRows(userId)).map((r: { status: string }) => r.status);

		it('1. a code still in SENDING cannot be used, even if the email already arrived', async () => {
			const user = await createUser('audit-sending');
			mail.acceptThenHold = 1;
			await requestRecovery({ email: user.email });
			await waitForMails(user.email, 1);
			const code = codeFrom(mail.sentTo(user.email)[0]);
			expect(await statuses(user.id)).toEqual(['SENDING']);

			expectErrorBody(await reset({ email: user.email, code, newPassword: newPassword('sending') }), 400, INVALID_CODE);
			const [row] = await codeRows(user.id);
			expect(row.status).toBe('SENDING');
			expect(row.failed_attempts).toBe(0);

			/// Brevo confirma: recien ahora el codigo se activa y sirve.
			mail.releaseAccepted();
			await recovery.waitForPendingRequests();
			expect(await statuses(user.id)).toEqual(['PENDING']);
			expect((await reset({ email: user.email, code, newPassword: newPassword('sending') })).body).toEqual(RESET_BODY);
		});

		it('5. a late provider answer never reactivates a code replaced by a newer one', async () => {
			const user = await createUser('audit-late');
			mail.acceptThenHold = 1;
			await requestRecovery({ email: user.email });
			await waitForMails(user.email, 1);
			const older = codeFrom(mail.sentTo(user.email)[0]);

			/// Paso el cooldown mientras Brevo no respondia y otra instancia (sin la deduplicacion de
			/// este proceso) emitio y entrego un codigo nuevo.
			await ageCodes(user.id, 61);
			await (recovery as unknown as { processRequest(email: string): Promise<void> }).processRequest(user.email);
			const newer = codeFrom(mail.sentTo(user.email)[1]);

			/// Llega tarde la respuesta del primer envio.
			mail.releaseAccepted();
			await recovery.waitForPendingRequests();

			expect(await statuses(user.id)).toEqual(['SUPERSEDED', 'PENDING']);
			if (older !== newer) {
				expectErrorBody(await reset({ email: user.email, code: older, newPassword: newPassword('late') }), 400, INVALID_CODE);
			}
			expect((await reset({ email: user.email, code: newer, newPassword: newPassword('late') })).body).toEqual(RESET_BODY);
		});

		it('losing the database before the code is created leaves nothing, logs it and does not block a new request', async () => {
			const user = await createUser('audit-db-before');
			const logsBefore = capturedLogs.length;
			await locker.query('BEGIN');
			await locker.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [49_001, user.id]);
			expect((await requestRecovery({ email: user.email })).body).toEqual(REQUESTED_BODY);
			await dropConnectionOf('%pg_advisory_xact_lock%');
			await locker.query('COMMIT');
			await recovery.waitForPendingRequests();

			expect(await codeRows(user.id)).toHaveLength(0);
			expect(mail.sentTo(user.email)).toHaveLength(0);
			expect(capturedLogs.slice(logsBefore).join('')).toContain('Password recovery request failed');
			/// Sin cooldown consumido: una solicitud inmediata funciona.
			const code = await requestCode(user);
			expect((await reset({ email: user.email, code, newPassword: newPassword('db-before') })).status).toBe(200);
		});

		it('7. losing the database while activating keeps the previous code valid and the new one unusable', async () => {
			const user = await createUser('audit-db-activation');
			const previous = await requestCode(user);
			await ageCodes(user.id, 61);

			mail.acceptThenHold = 1;
			await requestRecovery({ email: user.email });
			await waitForMails(user.email, 2);
			const interrupted = codeFrom(mail.sentTo(user.email)[1]);
			const [, sendingRow] = await codeRows(user.id);
			expect(sendingRow.status).toBe('SENDING');

			/// La activacion ya invalido el codigo anterior dentro de su transaccion cuando se corta la base.
			await locker.query('BEGIN');
			await locker.query('SELECT id FROM password_recovery_codes WHERE id = $1 FOR UPDATE', [sendingRow.id]);
			mail.releaseAccepted();
			await dropConnectionOf('%UPDATE password_recovery_codes SET status = $2, updated_at = now()%');
			await locker.query('COMMIT');
			await recovery.waitForPendingRequests();

			/// Se deshizo todo: el anterior sigue PENDING y el nuevo quedo SENDING.
			expect(await statuses(user.id)).toEqual(['PENDING', 'SENDING']);
			if (interrupted !== previous) {
				expectErrorBody(await reset({ email: user.email, code: interrupted, newPassword: newPassword('act') }), 400, INVALID_CODE);
			}
			expect((await reset({ email: user.email, code: previous, newPassword: newPassword('act') })).body).toEqual(RESET_BODY);
		});

		it('7. stale codes left by interrupted requests are superseded and eventually cleaned up', async () => {
			const user = await createUser('audit-stale');
			const insert = (status: string, ageSeconds: number) =>
				dataSource.query(
					`INSERT INTO password_recovery_codes (id, user_id, status, code_hash, max_attempts, expires_at, created_at)
					VALUES ($1, $2, $3, $4, 5, now() - ($5::int * interval '1 second') + interval '10 minutes',
						now() - ($5::int * interval '1 second'))`,
					[randomUUID(), user.id, status, randomUUID().replace(/-/g, '').repeat(2), ageSeconds],
				);
			/// Un SENDING de un proceso que murio hace 2 minutos y filas de hace 31 dias.
			await insert('SENDING', 120);
			await insert('SENDING', 31 * 24 * 3600);
			await insert('PENDING', 31 * 24 * 3600 + 5);
			await insert('CONSUMED', 31 * 24 * 3600 + 10);

			const code = await requestCode(user);
			expect(await statuses(user.id)).toEqual(['SUPERSEDED', 'PENDING']);
			expect((await reset({ email: user.email, code, newPassword: newPassword('stale') })).status).toBe(200);
		});

		it('organization deletion codes do not work for password recovery, and recovery codes do not verify deletions', async () => {
			const user = await createUser('audit-org-code');
			const session = await newSession(user);
			const created = await http()
				.post(`${API}/organizations`)
				.set('Authorization', `Bearer ${session.accessToken}`)
				.send({ name: 'P49 audit organization' });
			expect(created.status).toBe(201);
			const organizationId: string = created.body.id ?? created.body.organization?.id;
			const requested = await http()
				.post(`${API}/organizations/${organizationId}/security-verifications`)
				.set('Authorization', `Bearer ${session.accessToken}`)
				.send({ purpose: 'DELETE_ORGANIZATION' });
			expect(requested.status).toBe(201);
			const verificationEmail = mail.sentTo(user.email).find((m) => /código de verificación es: \d{6}/.test(m.textContent))!;
			const deletionCode = /código de verificación es: (\d{6})/.exec(verificationEmail.textContent)![1];
			codes.add(deletionCode);

			/// Sin codigo de recuperacion: el codigo de eliminacion no sirve.
			expectErrorBody(await reset({ email: user.email, code: deletionCode, newPassword: newPassword('org') }), 400, INVALID_CODE);

			const recoveryCode = await requestCode(user);
			if (recoveryCode === deletionCode) return;
			/// Con un codigo de recuperacion vigente: el de eliminacion cuenta como incorrecto.
			expectErrorBody(await reset({ email: user.email, code: deletionCode, newPassword: newPassword('org') }), 400, INVALID_CODE);
			expect((await codeRows(user.id))[0].failed_attempts).toBe(1);

			const verify = (code: string) =>
				http()
					.post(`${API}/organizations/${organizationId}/security-verifications/${requested.body.verificationId}/verify`)
					.set('Authorization', `Bearer ${session.accessToken}`)
					.send({ code });
			expectErrorBody(await verify(recoveryCode), 400, 'Invalid verification code');
			expect((await verify(deletionCode)).status).toBe(201);
			expect((await reset({ email: user.email, code: recoveryCode, newPassword: newPassword('org') })).status).toBe(200);
		});

		it('a 429 for the email limit looks the same for existing and unknown accounts', async () => {
			const user = await createUser('audit-429');
			const unknown = `audit-429-${randomUUID().slice(0, 8)}@p49.test`;
			const limited: request.Response[] = [];
			for (const email of [user.email, unknown]) {
				let last: request.Response | undefined;
				for (let i = 0; i < 6; i++) last = await requestRecovery({ email }, nextIp());
				limited.push(last!);
			}
			const shape = (response: request.Response) => {
				const body: Record<string, unknown> = { ...response.body };
				delete body.timestamp;
				return { status: response.status, body, retryAfter: Number(response.headers['retry-after']) > 0 };
			};
			expect(shape(limited[0])).toEqual(shape(limited[1]));
			expect(limited[0].status).toBe(429);
			await recovery.waitForPendingRequests();
			codeFrom(mail.sentTo(user.email)[0]);
		});
	});


	describe('Secrets', () => {
		it('27/28. no code, email, password, hash or token appears in the logs; no token appears in the responses', () => {
			const logs = capturedLogs.join('');
			expect(logs).toContain('p49 forced failure');
			expect(unhandledRejections).toEqual([]);
			expect(codes.size).toBeGreaterThan(20);
			for (const code of codes) {
				expect(logs).not.toMatch(new RegExp(`(^|\\D)${code}(\\D|$)`));
			}
			for (const email of emails) expect(logs.includes(email)).toBe(false);
			const responses = recoveryResponses.join('\n');
			for (const secret of secrets) {
				expect(logs.includes(secret)).toBe(false);
				expect(responses.includes(secret)).toBe(false);
			}
			expect(logs).not.toMatch(/\$2[aby]\$\d{2}\$/);
			expect(responses).not.toMatch(/\$2[aby]\$\d{2}\$/);
			expect(responses).not.toMatch(/tfrt_|eyJ[A-Za-z0-9_-]{4,}\./);
			expect(responses).not.toMatch(/accessToken|refreshToken|sessionId|"password"|codeHash|code_hash/);
			/// Las respuestas del reset nunca contienen el codigo.
			for (const code of codes) expect(responses).not.toMatch(new RegExp(`(^|\\D)${code}(\\D|$)`));
		});
	});
});
