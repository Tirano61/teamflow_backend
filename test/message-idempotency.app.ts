/**
 * Aplicacion de `message-idempotency.e2e-spec.ts`. La usan el propio test y, ejecutado como proceso
 * hijo (`fork`), las instancias que se matan y reinician de verdad: dentro de un mismo proceso las
 * apps comparten el singleton de `passport`. Solo se conecta a una base local, no lee `.env` y
 * reemplaza Firebase y Cloudinary por dobles sin red.
 */
import { ConsoleLogger, INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { randomUUID } from 'crypto';
import type { Message, SendResponse } from 'firebase-admin/messaging';
import { join } from 'path';
import { AuthModule } from '../src/auth/auth.module';
import { CloudinaryService } from '../src/cloudinary/cloudinary.service';
import { buildCorsOptions } from '../src/config/cors.config';
import { GlobalHttpExceptionFilter } from '../src/filters/global-http-exception.filter';
import { FirebaseMessagingService } from '../src/firebase/firebase-messaging.service';
import { OrganizationsModule } from '../src/organizations/organizations.module';
import { WorkspaceModule } from '../src/workspace/workspace.module';

export function assertLocalDatabase(url: string): void {
	const { hostname } = new URL(url);
	if (!['localhost', '127.0.0.1', '[::1]', '::1'].includes(hostname)) {
		throw new Error(`Refusing to run destructive tests against non-local host "${hostname}"`);
	}
}

export interface ExternalDoubles {
	onPush: (messages: Message[]) => void;
	upload: (options: { buffer: Buffer; resourceType: string }) => Promise<{ publicId: string }>;
	remove: (publicId: string) => string;
}

export async function startIdempotencyApp(
	databaseUrl: string,
	external: ExternalDoubles,
	dropSchema = false,
): Promise<INestApplication> {
	assertLocalDatabase(databaseUrl);
	const firebase = Object.assign(Object.create(FirebaseMessagingService.prototype), {
		sendEachInBatches: (messages: Message[]): Promise<SendResponse[]> => {
			external.onPush(messages);
			return Promise.resolve(messages.map(() => ({ success: true, messageId: `msg-${randomUUID()}` }) as SendResponse));
		},
		sendToDevice: () => Promise.reject(new Error('Real push sending is not allowed in tests')),
	}) as FirebaseMessagingService;
	const cloudinary = {
		async uploadDiscussionAttachment(options: { buffer: Buffer; resourceType: string }) {
			const { publicId } = await external.upload(options);
			return {
				url: `https://files.test/${publicId}`,
				publicId,
				bytes: options.buffer.length,
				resourceType: options.resourceType,
			};
		},
		deleteAsset: (publicId: string) => Promise.resolve({ result: external.remove(publicId) }),
	};

	const moduleRef = await Test.createTestingModule({
		imports: [
			ConfigModule.forRoot({ ignoreEnvFile: true, isGlobal: true }),
			TypeOrmModule.forRoot({
				type: 'postgres',
				url: databaseUrl,
				autoLoadEntities: true,
				entities: [join(__dirname, '..', 'src', '**', '*.entity.ts')],
				synchronize: true,
				dropSchema,
			}),
			AuthModule,
			WorkspaceModule,
			OrganizationsModule,
		],
	})
		.overrideProvider(FirebaseMessagingService)
		.useValue(firebase)
		.overrideProvider(CloudinaryService)
		.useValue(cloudinary)
		.compile();

	const app = moduleRef.createNestApplication({ logger: new ConsoleLogger() });
	app.enableCors(buildCorsOptions());
	app.setGlobalPrefix('api/v1');
	app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }));
	app.useGlobalFilters(new GlobalHttpExceptionFilter());
	await app.listen(0, '127.0.0.1');
	return app;
}

/** Proceso hijo: informa por IPC su URL, los push y las subidas. */
async function runAsChild(): Promise<void> {
	const app = await startIdempotencyApp(process.env.P60_CHILD_DB_URL ?? '', {
		onPush: (messages) => process.send?.({ type: 'push', count: messages.length }),
		upload: () => {
			process.send?.({ type: 'upload' });
			return Promise.resolve({ publicId: `workspace/${randomUUID()}` });
		},
		remove: () => 'ok',
	});
	process.send?.({ type: 'ready', url: await app.getUrl() });
}

if (require.main === module) {
	process.on('disconnect', () => process.exit(0));
	runAsChild().catch((error) => {
		console.error(error);
		process.exit(1);
	});
}
