/**
 * Reinicios del proceso durante `POST /auth/password-recovery/request` (Prompt 49, auditoria de
 * entrega). Cada escenario levanta la aplicacion en un proceso hijo (`password-recovery-restart.child.ts`)
 * contra un PostgreSQL REAL y AISLADO, la mata en un momento preciso (SIGKILL: sin hooks, las
 * transacciones abiertas se deshacen al cortarse su conexion) o le envia un SIGTERM emulado, y la vuelve
 * a levantar sobre la misma base para comprobar que queda persistido y como se recupera el usuario.
 *
 * Requiere `AUTH_SESSIONS_TEST_DATABASE_URL` (base local descartable: el esquema `public` se recrea).
 * Sin la variable la suite se omite; con un host que no sea local, falla sin conectarse. El proveedor de
 * email es simulado: no sale ningun email real.
 *
 *   AUTH_SESSIONS_TEST_DATABASE_URL=postgres://... npx jest --config test/jest-e2e.json --runInBand test/password-recovery-restart
 */
import * as bcrypt from 'bcrypt';
import { ChildProcess, spawn } from 'child_process';
import { randomUUID } from 'crypto';
import { join } from 'path';
import { Client } from 'pg';
import * as request from 'supertest';

const DB_URL = process.env.AUTH_SESSIONS_TEST_DATABASE_URL;
const describeWithDb = DB_URL ? describe : describe.skip;

const API = '/api/v1';
const PASSWORD = 'Passw0rdP49';
const INVALID_CODE = 'Invalid or expired recovery code';
const REQUESTED_BODY = {
	ok: true,
	message: 'If the email belongs to an active account, a recovery code will be sent to it',
};
const PROMOTE = '%UPDATE password_recovery_codes SET status = $2, updated_at = now()%';
const ADVISORY = '%pg_advisory_xact_lock%';

jest.setTimeout(240_000);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface ChildMessage {
	type: string;
	to?: string;
	code?: string;
	url?: string;
	behavior?: string;
}

interface AppProcess {
	proc: ChildProcess;
	url: string;
	messages: ChildMessage[];
	exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

describeWithDb('Password recovery across process restarts (child processes, isolated PostgreSQL)', () => {
	let db: Client;
	let observer: Client;
	let current: AppProcess | undefined;
	const logs: string[] = [];
	const codes = new Set<string>();
	const emails = new Set<string>();
	let ipCounter = 0;

	function startApp(env: Record<string, string> = {}): Promise<AppProcess> {
		const childEnv: NodeJS.ProcessEnv = {
			...process.env,
			P49_RESTART_DB_URL: DB_URL,
			JWT_SECRET_KEY: 'p49-restart-jwt-secret',
			SECURITY_VERIFICATION_SECRET: 'p49-restart-code-secret',
			TZ: 'UTC',
			TS_NODE_PROJECT: join(__dirname, '..', 'tsconfig.json'),
			...env,
		};
		delete childEnv.DATABASE_URL;
		delete childEnv.BREVO_API_KEY;
		delete childEnv.GOOGLE_APPLICATION_CREDENTIALS;

		const proc = spawn(
			process.execPath,
			[
				'-r',
				require.resolve('ts-node/register/transpile-only'),
				'-r',
				require.resolve('tsconfig-paths/register'),
				join(__dirname, 'password-recovery-restart.child.ts'),
			],
			{ cwd: join(__dirname, '..'), env: childEnv, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] },
		);
		proc.stdout?.on('data', (chunk) => logs.push(String(chunk)));
		proc.stderr?.on('data', (chunk) => logs.push(String(chunk)));
		const messages: ChildMessage[] = [];
		const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
			proc.on('exit', (code, signal) => resolve({ code, signal })),
		);

		return new Promise((resolve, reject) => {
			proc.on('message', (message: ChildMessage) => {
				messages.push(message);
				if (message.code) codes.add(message.code);
				if (message.type === 'ready') resolve({ proc, url: message.url!, messages, exited });
			});
			void exited.then(({ code }) => reject(new Error(`Child exited before ready (code ${code}): ${logs.slice(-5).join('')}`)));
		});
	}

	async function restart(env: Record<string, string> = {}): Promise<AppProcess> {
		current = await startApp(env);
		return current;
	}

	/// Corte abrupto: equivale a un crash, un SIGKILL o el reinicio del watcher en Windows.
	async function kill(app: AppProcess) {
		app.proc.kill('SIGKILL');
		await app.exited;
	}

	async function waitForMessage(app: AppProcess, predicate: (message: ChildMessage) => boolean, timeoutMs = 20_000) {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			const found = app.messages.find(predicate);
			if (found) return found;
			await sleep(20);
		}
		throw new Error(`Timed out waiting for a child message: ${JSON.stringify(app.messages)}`);
	}

	async function waitForBlocked(pattern: string): Promise<void> {
		for (let i = 0; i < 400; i++) {
			const { rows } = await observer.query(
				`SELECT count(*)::int AS c FROM pg_stat_activity
				WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE $1`,
				[pattern],
			);
			if (rows[0].c > 0) return;
			await sleep(25);
		}
		throw new Error(`No statement blocked on ${pattern}`);
	}

	async function createUser(label: string) {
		const email = `${label}-${randomUUID().slice(0, 8)}@p49.test`;
		const { rows } = await db.query(
			'INSERT INTO users (email, password, "fullName") VALUES ($1, $2, $3) RETURNING id',
			[email, await bcrypt.hash(PASSWORD, 10), `P49 ${label}`],
		);
		emails.add(email);
		return { id: rows[0].id as string, email };
	}

	const nextIp = () => `10.149.${Math.floor(++ipCounter / 250)}.${(ipCounter % 250) + 1}`;

	const requestRecovery = (app: AppProcess, email: string) =>
		request(app.url).post(`${API}/auth/password-recovery/request`).set('X-Forwarded-For', nextIp()).send({ email });

	const reset = (app: AppProcess, email: string, code: string) =>
		request(app.url)
			.post(`${API}/auth/password-recovery/reset`)
			.set('X-Forwarded-For', nextIp())
			.send({ email, code, newPassword: `N3wP49${randomUUID().slice(0, 6)}` });

	const statuses = async (userId: string): Promise<string[]> =>
		(await db.query('SELECT status FROM password_recovery_codes WHERE user_id = $1 ORDER BY created_at', [userId])).rows.map(
			(row: { status: string }) => row.status,
		);

	const ageCodes = (userId: string, seconds: number) =>
		db.query(
			`UPDATE password_recovery_codes
			SET created_at = created_at - ($2::int * interval '1 second'), expires_at = expires_at - ($2::int * interval '1 second')
			WHERE user_id = $1`,
			[userId, seconds],
		);

	const accepted = (app: AppProcess, email: string, index = 0) =>
		waitForMessage(app, (m) => m.type === 'mail-accepted' && m.to === email && app.messages.filter((x) => x.type === 'mail-accepted' && x.to === email).indexOf(m) === index);

	/// La recuperacion despues de cualquier corte: (si hace falta) esperar el cooldown, pedir otro codigo y usarlo.
	async function recoverWithNewCode(app: AppProcess, user: { id: string; email: string }, ageSeconds = 61) {
		if (ageSeconds) await ageCodes(user.id, ageSeconds);
		expect((await requestRecovery(app, user.email)).body).toEqual(REQUESTED_BODY);
		const { code } = await accepted(app, user.email);
		for (let i = 0; i < 100 && (await statuses(user.id)).slice(-1)[0] !== 'PENDING'; i++) await sleep(20);
		expect((await reset(app, user.email, code!)).status).toBe(200);
	}

	beforeAll(async () => {
		const { hostname } = new URL(DB_URL!);
		if (!['localhost', '127.0.0.1', '[::1]', '::1'].includes(hostname)) {
			throw new Error(`Refusing to run destructive tests against non-local host "${hostname}"`);
		}
		db = new Client({ connectionString: DB_URL });
		observer = new Client({ connectionString: DB_URL });
		await db.connect();
		await observer.connect();
		await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
		await restart();
	});

	afterAll(async () => {
		if (current && current.proc.exitCode === null) await kill(current);
		await observer?.end();
		await db?.end();
	});

	it('0. without shutdown hooks (as before this change) a SIGTERM cuts the email in progress', async () => {
		await kill(current!);
		const app = await restart({ P49_SHUTDOWN_HOOKS: '0' });
		const user = await createUser('restart-nohooks');
		app.proc.send({ type: 'behaviors', list: ['slow'] });
		await requestRecovery(app, user.email);
		await waitForMessage(app, (m) => m.type === 'mail-attempt' && m.to === user.email);
		app.proc.send({ type: 'sigterm' });
		await app.exited;

		expect(app.messages.some((m) => m.type === 'mail-accepted' && m.to === user.email)).toBe(false);
		expect(await statuses(user.id)).toEqual(['SENDING']);
		await recoverWithNewCode(await restart(), user);
	});

	it('6. with shutdown hooks a SIGTERM waits for the email in progress and activates its code', async () => {
		const app = current!;
		const user = await createUser('restart-drain');
		app.proc.send({ type: 'behaviors', list: ['slow'] });
		await requestRecovery(app, user.email);
		await waitForMessage(app, (m) => m.type === 'mail-attempt' && m.to === user.email);
		app.proc.send({ type: 'sigterm' });
		await app.exited;

		const { code } = await accepted(app, user.email);
		expect(await statuses(user.id)).toEqual(['PENDING']);
		const next = await restart();
		expect((await reset(next, user.email, code!)).status).toBe(200);
	});

	it('6. the shutdown waits at most 15 s for a stuck email; the stuck code never activates', async () => {
		const app = current!;
		const user = await createUser('restart-drain-limit');
		app.proc.send({ type: 'behaviors', list: ['hang-before-accept'] });
		await requestRecovery(app, user.email);
		await waitForMessage(app, (m) => m.type === 'mail-attempt' && m.to === user.email);
		const startedAt = Date.now();
		app.proc.send({ type: 'sigterm' });
		await app.exited;
		const elapsed = Date.now() - startedAt;

		expect(elapsed).toBeGreaterThanOrEqual(14_500);
		expect(elapsed).toBeLessThan(25_000);
		expect(logs.join('')).toContain('Shutting down with 1 password recovery request(s) still in progress');
		expect(await statuses(user.id)).toEqual(['SENDING']);
		await recoverWithNewCode(await restart(), user);
	});

	it('1. killed before the code is created: nothing persists and the user can ask again right away', async () => {
		const app = current!;
		const user = await createUser('restart-before');
		const locker = new Client({ connectionString: DB_URL });
		await locker.connect();
		try {
			await locker.query('BEGIN');
			await locker.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [49_001, user.id]);
			expect((await requestRecovery(app, user.email)).body).toEqual(REQUESTED_BODY);
			await waitForBlocked(ADVISORY);
			await kill(app);
		} finally {
			await locker.query('COMMIT');
			await locker.end();
		}

		expect(await statuses(user.id)).toEqual([]);
		expect(app.messages.some((m) => m.type === 'mail-attempt' && m.to === user.email)).toBe(false);
		await recoverWithNewCode(await restart(), user, 0);
	});

	it('2. killed after the SENDING row, before Brevo got the email: the cooldown applies, then a new code works', async () => {
		const app = current!;
		const user = await createUser('restart-sending');
		app.proc.send({ type: 'behaviors', list: ['hang-before-accept'] });
		await requestRecovery(app, user.email);
		await waitForMessage(app, (m) => m.type === 'mail-attempt' && m.to === user.email);
		await kill(app);
		expect(await statuses(user.id)).toEqual(['SENDING']);

		/// Despues del reinicio, dentro del cooldown: misma respuesta y ningun envio.
		const next = await restart();
		expect((await requestRecovery(next, user.email)).body).toEqual(REQUESTED_BODY);
		await sleep(1500);
		expect(next.messages.some((m) => m.type === 'mail-attempt' && m.to === user.email)).toBe(false);
		expect(await statuses(user.id)).toEqual(['SENDING']);

		await recoverWithNewCode(next, user);
		expect(await statuses(user.id)).toEqual(['SUPERSEDED', 'CONSUMED']);
	});

	it('3. killed while Brevo accepted the email (answer lost): that code never works; a new one does', async () => {
		const app = current!;
		const user = await createUser('restart-accepted');
		app.proc.send({ type: 'behaviors', list: ['accept-then-hang'] });
		await requestRecovery(app, user.email);
		const { code: lost } = await accepted(app, user.email);
		await kill(app);
		expect(await statuses(user.id)).toEqual(['SENDING']);

		const next = await restart();
		const rejected = await reset(next, user.email, lost!);
		expect(rejected.status).toBe(400);
		expect(rejected.body.message).toBe(INVALID_CODE);
		await recoverWithNewCode(next, user);
		expect(await statuses(user.id)).toEqual(['SUPERSEDED', 'CONSUMED']);
	});

	it('4. killed inside the activation: the transaction rolls back and the previous code stays valid', async () => {
		const app = current!;
		const user = await createUser('restart-activation');
		expect((await requestRecovery(app, user.email)).body).toEqual(REQUESTED_BODY);
		const { code: previous } = await accepted(app, user.email, 0);
		for (let i = 0; i < 100 && (await statuses(user.id))[0] !== 'PENDING'; i++) await sleep(20);
		await ageCodes(user.id, 61);

		app.proc.send({ type: 'behaviors', list: ['accept-then-wait'] });
		await requestRecovery(app, user.email);
		const { code: interrupted } = await accepted(app, user.email, 1);
		const { rows } = await db.query(`SELECT id FROM password_recovery_codes WHERE user_id = $1 AND status = 'SENDING'`, [user.id]);
		const locker = new Client({ connectionString: DB_URL });
		await locker.connect();
		try {
			await locker.query('BEGIN');
			await locker.query('SELECT id FROM password_recovery_codes WHERE id = $1 FOR UPDATE', [rows[0].id]);
			app.proc.send({ type: 'continue' });
			/// La activacion ya invalido el codigo anterior y espera para activar el nuevo.
			await waitForBlocked(PROMOTE);
			await kill(app);
		} finally {
			await locker.query('ROLLBACK');
			await locker.end();
		}

		expect(await statuses(user.id)).toEqual(['PENDING', 'SENDING']);
		const next = await restart();
		if (interrupted !== previous) expect((await reset(next, user.email, interrupted!)).status).toBe(400);
		expect((await reset(next, user.email, previous!)).status).toBe(200);
	});

	it('5. killed after the activation: the code survives the restart, and so does the per-account cooldown', async () => {
		const app = current!;
		const user = await createUser('restart-after');
		await requestRecovery(app, user.email);
		const { code } = await accepted(app, user.email);
		for (let i = 0; i < 100 && (await statuses(user.id))[0] !== 'PENDING'; i++) await sleep(20);
		await kill(app);

		const next = await restart();
		expect(await statuses(user.id)).toEqual(['PENDING']);
		/// El cooldown (en la base) sigue vigente aunque los limites en memoria se perdieron.
		expect((await requestRecovery(next, user.email)).body).toEqual(REQUESTED_BODY);
		await sleep(1500);
		expect(next.messages.some((m) => m.type === 'mail-attempt' && m.to === user.email)).toBe(false);
		expect((await reset(next, user.email, code!)).status).toBe(200);
	});

	it('no code or email appears in the logs of any process', () => {
		const text = logs.join('');
		expect(codes.size).toBeGreaterThan(8);
		for (const code of codes) expect(text).not.toMatch(new RegExp(`(^|\\D)${code}(\\D|$)`));
		for (const email of emails) expect(text.includes(email)).toBe(false);
	});
});
