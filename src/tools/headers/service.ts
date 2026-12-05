import type { RequestHeadersService } from '../../headers/headers-service';
import { createToolServiceToken } from '../service-resolver';

export const headersService = createToolServiceToken<RequestHeadersService>('headers');
