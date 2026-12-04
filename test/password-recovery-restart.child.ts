/**
 * Proceso hijo de `password-recovery-restart.e2e-spec.ts`: levanta la aplicacion (AuthModule) contra el
 * PostgreSQL AISLADO de la prueba, con un proveedor de email SIMULADO controlado por IPC. El test lo
 * mata en distintos momentos para simular reinicios. No lee `.env` ni envia emails reales.
 *
 * Mensajes del padre: `{ type: 'behaviors', list }` (comportamiento de los proximos envios),
 * `{ type: 'continue' }` (libera los envios en `accept-then-wait`) y `{ type: 'sigterm' }` (emula la
 * señal: con listeners corre el apagado de Nest; sin ellos termina como la accion por defecto).
 */
import { ConsoleLogger, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { join } from 'path';
import { AuthModule } from '../src/auth/auth.module';
import { GlobalHttpExceptionFilter } from '../src/filters/global-http-exception.filter';
import { MailDeliveryError, MailService, SendMailParams } from '../src/mail/mail.service';

type Behavior = 'ok' | 'fail' | 'slow' | 'hang-before-accept' | 'accept-then-hang' | 'accept-then-wait';

const DB_URL = process.env.P49_RESTART_DB_URL ?? '';
const { hostname } = new URL(DB_URL);
if (!['localhost', '127.0.0.1', '[::1]', '::1'].includes(hostname)) {
	throw new Error(`Refusing to run against non-local host "${hostname}"`);
}

const send = (message: Record<string, unknown>) => process.send?.(message);
const behaviors: Behavior[] = [];
const waiting: Array<() => void> = [];
const never = () => new Promise<void>(() => undefined);

process.on('message', (message: { type: string; list?: Behavior[] }) => {
	if (message.type === 'behaviors') behaviors.push(...(message.list ?? []));
	if (message.type === 'continue') waiting.splice(0).forEach((resolve) => resolve());
	if (message.type === 'sigterm') {
		if (process.listenerCount('SIGTERM') > 0) process.emit('SIGTERM' as NodeJS.Signals, 'SIGTERM');
		else process.exit(143);
	}
});

const mail = {
	async sendMail(params: SendMailParams): Promise<void> {
		const behavior = behaviors.shift() ?? 'ok';
		const code = /código de recuperación es: (\d{6})/.exec(params.textContent)?.[1];
		const accepted = () => send({ type: 'mail-accepted', to: params.to.email, code });
		send({ type: 'mail-attempt', to: params.to.email, behavior });
		switch (behavior) {
			case 'hang-before-accept':
				return never();
			case 'fail':
				throw new MailDeliveryError('Email provider rejected the email');
			case 'accept-then-hang':
				accepted();
				return never();
			case 'accept-then-wait':
				accepted();
				await new Promise<void>((resolve) => waiting.push(resolve));
				return;
			case 'slow':
				await new Promise((resolve) => setTimeout(resolve, 1500));
				accepted();
				return;
			default:
				accepted();
		}
	},
};

async function main() {
	const moduleRef = await Test.createTestingModule({
		imports: [
			ConfigModule.forRoot({ ignoreEnvFile: true, isGlobal: true }),
			TypeOrmModule.forRoot({
				type: 'postgres',
				url: DB_URL,
				autoLoadEntities: true,
				entities: [join(__dirname, '..', 'src', '**', '*.entity.ts')],
				synchronize: true,
			}),
			AuthModule,
		],
	})
		.overrideProvider(MailService)
		.useValue(mail)
		.compile();

	const logger = new ConsoleLogger();
	logger.setLogLevels(['error', 'warn']);
	const app = moduleRef.createNestApplication({ logger });
	app.getHttpAdapter().getInstance().set('trust proxy', 'loopback');
	app.setGlobalPrefix('api/v1');
	app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }));
	app.useGlobalFilters(new GlobalHttpExceptionFilter());
	/// Igual que `main.ts`, salvo que la prueba pida reproducir el comportamiento sin hooks.
	if (process.env.P49_SHUTDOWN_HOOKS !== '0') app.enableShutdownHooks();
	await app.listen(0, '127.0.0.1');
	send({ type: 'ready', url: await app.getUrl() });
}

main().catch((error: unknown) => {
	console.error(error);
	process.exit(1);
});
