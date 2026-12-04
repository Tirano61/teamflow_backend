import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MailDeliveryError, MailService } from './mail.service';

describe('MailService (Brevo) failures', () => {
	const params = {
		to: { email: 'person@p49.test', name: 'Person' },
		subject: 'Subject',
		htmlContent: '<p>123456</p>',
		textContent: 'Tu código de recuperación es: 123456',
	};
	const config = (values: Record<string, string>) =>
		({ get: (key: string) => values[key] }) as unknown as ConfigService;
	const configured = config({ BREVO_API_KEY: 'fake-key', MAIL_FROM_EMAIL: 'noreply@p49.test' });
	const originalFetch = global.fetch;
	let logged: string[];

	beforeEach(() => {
		logged = [];
		jest.spyOn(Logger.prototype, 'error').mockImplementation((message: unknown) => {
			logged.push(String(message));
		});
	});

	afterEach(() => {
		global.fetch = originalFetch;
		jest.restoreAllMocks();
	});

	it('gives up when Brevo answers later than the timeout and never logs the recipient or the content', async () => {
		/// El timeout real es de 10 s; aca se acorta para no esperarlo.
		const shortSignal = AbortSignal.timeout(50);
		const timeoutSpy = jest.spyOn(AbortSignal, 'timeout').mockReturnValue(shortSignal);
		let receivedSignal: AbortSignal | undefined;
		global.fetch = jest.fn((_url: unknown, init?: RequestInit) => {
			receivedSignal = init?.signal ?? undefined;
			/// Brevo nunca responde: solo el abort termina la espera. `fetch` rechaza con un error
			/// `TimeoutError`; se crea en este realm porque la DOMException de Node no es `instanceof Error`
			/// dentro del sandbox de Jest.
			return new Promise<Response>((_resolve, reject) =>
				init?.signal?.addEventListener('abort', () =>
					reject(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })),
				),
			);
		}) as unknown as typeof fetch;

		const startedAt = Date.now();
		await expect(new MailService(configured).sendMail(params)).rejects.toBeInstanceOf(MailDeliveryError);
		expect(Date.now() - startedAt).toBeLessThan(5_000);
		expect(timeoutSpy).toHaveBeenCalledWith(10_000);
		expect(receivedSignal?.aborted).toBe(true);
		expect(logged).toEqual(['Brevo request failed (TimeoutError)']);
		expect(logged.join('')).not.toMatch(/person@p49\.test|123456/);
	});

	it('reports a rejection by Brevo without the recipient or the content', async () => {
		global.fetch = jest.fn(() =>
			Promise.resolve(new Response(JSON.stringify({ code: 'unauthorized', message: 'Key not found' }), { status: 401 })),
		) as unknown as typeof fetch;

		await expect(new MailService(configured).sendMail(params)).rejects.toBeInstanceOf(MailDeliveryError);
		expect(logged).toEqual(['Brevo rejected the email (status 401: unauthorized - Key not found)']);
	});

	it('fails without calling Brevo when it is not configured', async () => {
		global.fetch = jest.fn() as unknown as typeof fetch;
		await expect(new MailService(config({})).sendMail(params)).rejects.toBeInstanceOf(MailDeliveryError);
		expect(global.fetch).not.toHaveBeenCalled();
	});
});
