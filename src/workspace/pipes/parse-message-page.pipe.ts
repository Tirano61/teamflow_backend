import { ArgumentMetadata, Injectable, ParseIntPipe } from '@nestjs/common';
import { LATEST_MESSAGES_PAGE, MessagePage } from '../services/discussion-message.service';

/** Numero de pagina, con la misma validacion que `ParseIntPipe`, o `last`. */
@Injectable()
export class ParseMessagePagePipe extends ParseIntPipe {
	async transform(value: string, metadata: ArgumentMetadata): Promise<any> {
		if (value === LATEST_MESSAGES_PAGE) return LATEST_MESSAGES_PAGE satisfies MessagePage;
		return super.transform(value, metadata);
	}
}
