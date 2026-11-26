import { Injectable, type NestMiddleware } from '@nestjs/common';
import { UnsupportedMediaTypeError } from '../errors/http-errors';
import { type HttpRequest, type HttpResponse, headerValue } from '../http-types';

/**
 * The API only speaks JSON: a request that carries a body in any other media
 * type (form data, text, ...) is refused with 415 instead of being parsed
 * differently or silently ignored.
 */
@Injectable()
export class JsonBodyMiddleware implements NestMiddleware<HttpRequest, HttpResponse> {
  use(request: HttpRequest, _response: HttpResponse, next: (error?: unknown) => void): void {
    if (hasBody(request) && !isJson(headerValue(request.headers['content-type']))) {
      throw new UnsupportedMediaTypeError();
    }
    next();
  }
}

function hasBody(request: HttpRequest): boolean {
  const length = request.headers['content-length'];
  return request.headers['transfer-encoding'] !== undefined || (length !== undefined && length !== '0');
}

function isJson(contentType: string | undefined): boolean {
  const mediaType = contentType?.split(';', 1)[0]?.trim().toLowerCase();
  return mediaType === 'application/json';
}
