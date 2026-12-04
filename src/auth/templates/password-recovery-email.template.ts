export interface PasswordRecoveryEmailParams {
	recipientName: string;
	code: string;
	expiresInMinutes: number;
}

export interface PasswordRecoveryEmailContent {
	subject: string;
	htmlContent: string;
	textContent: string;
}

function escapeHtml(value: string): string {
	return value
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}

/**
 * Email con el codigo de recuperacion de contraseña. El codigo no va en el asunto para que no quede
 * expuesto en notificaciones o previews. No incluye enlaces, contraseñas, tokens ni datos de
 * organizaciones.
 */
export function buildPasswordRecoveryEmail(params: PasswordRecoveryEmailParams): PasswordRecoveryEmailContent {
	const greetingName = params.recipientName.trim();
	const subject = 'TeamFlow: código para recuperar tu contraseña';

	const textContent = [
		greetingName ? `Hola ${greetingName},` : 'Hola,',
		'',
		'Recibimos una solicitud para recuperar la contraseña de tu cuenta de TeamFlow.',
		'',
		`Tu código de recuperación es: ${params.code}`,
		'',
		`El código vence en ${params.expiresInMinutes} minutos y solo puede usarse una vez.`,
		'No compartas este código con nadie. TeamFlow nunca te lo va a pedir por otro medio.',
		'',
		'Si no solicitaste recuperar tu cuenta, ignorá este mensaje: tu contraseña no cambia sin el código.',
		'',
		'TeamFlow',
	].join('\n');

	const htmlContent = `<!doctype html>
<html lang="es">
<body style="margin:0;padding:24px;background:#f4f5f7;font-family:Arial,Helvetica,sans-serif;color:#1f2933;">
	<div style="max-width:480px;margin:0 auto;background:#ffffff;border-radius:8px;padding:24px;">
		<p style="margin:0 0 16px;font-weight:bold;">TeamFlow</p>
		<p style="margin:0 0 16px;">${greetingName ? `Hola ${escapeHtml(greetingName)},` : 'Hola,'}</p>
		<p style="margin:0 0 16px;">Recibimos una solicitud para recuperar la contraseña de tu cuenta de TeamFlow.</p>
		<p style="margin:0 0 8px;">Tu código de recuperación es:</p>
		<p style="margin:0 0 16px;font-size:28px;font-weight:bold;letter-spacing:6px;">${escapeHtml(params.code)}</p>
		<p style="margin:0 0 16px;">El código vence en ${params.expiresInMinutes} minutos y solo puede usarse una vez. No compartas este código con nadie.</p>
		<p style="margin:0;color:#52606d;font-size:13px;">Si no solicitaste recuperar tu cuenta, ignorá este mensaje: tu contraseña no cambia sin el código.</p>
	</div>
</body>
</html>`;

	return { subject, htmlContent, textContent };
}
