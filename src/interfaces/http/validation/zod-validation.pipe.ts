import type { ArgumentMetadata, PipeTransform } from '@nestjs/common';
import type { z } from 'zod';
import { RequestValidationError, type ValidationIssue } from '../errors/http-errors';

/**
 * Validates (and transforms, e.g. money into Money) one route argument with a
 * zod schema. Failures become 400 VALIDATION_ERROR with one entry per problem;
 * `path` is the dotted field path, or the argument name for scalar arguments.
 */
export class ZodValidationPipe<T> implements PipeTransform<unknown, T> {
  constructor(private readonly schema: z.ZodType<T>) {}

  transform(value: unknown, metadata: ArgumentMetadata): T {
    const root = metadata.data ?? metadata.type;
    if (value === undefined && metadata.type === 'body') {
      throw new RequestValidationError([{ path: root, message: 'a JSON object body is required' }]);
    }
    const result = this.schema.safeParse(value);
    if (result.success) return result.data;
    throw new RequestValidationError(result.error.issues.flatMap((issue) => toValidationIssues(issue, root)));
  }
}

function toValidationIssues(issue: z.core.$ZodIssue, root: string): ValidationIssue[] {
  const path = issue.path.map((segment) => String(segment)).join('.');
  if (issue.code === 'unrecognized_keys') {
    return issue.keys.map((key) => ({ path: path === '' ? key : `${path}.${key}`, message: 'unknown field' }));
  }
  return [{ path: path === '' ? root : path, message: issue.message }];
}
