import * as Schema from 'effect/Schema';
import 'effect/http-api';

export class BadRequestError extends Schema.TaggedError<BadRequestError>()(
  'BadRequestError',
  {
    code: Schema.tag('invalid_argument'),
    message: Schema.String,
  },
  { httpApiStatus: 400 },
) {}

export class UnauthorizedToolError extends Schema.TaggedError<UnauthorizedToolError>()(
  'UnauthorizedToolError',
  {
    code: Schema.tag('unauthorized'),
    message: Schema.String,
  },
  { httpApiStatus: 401 },
) {}

export class ForbiddenError extends Schema.TaggedError<ForbiddenError>()(
  'ForbiddenError',
  {
    code: Schema.tag('forbidden'),
    message: Schema.String,
  },
  { httpApiStatus: 403 },
) {}

export class RouterAgentRequiredError extends Schema.TaggedError<RouterAgentRequiredError>()(
  'RouterAgentRequiredError',
  {
    code: Schema.tag('router_agent_required'),
    message: Schema.String,
  },
  { httpApiStatus: 403 },
) {}

export class NotFoundError extends Schema.TaggedError<NotFoundError>()(
  'NotFoundError',
  {
    code: Schema.tag('not_found'),
    message: Schema.String,
  },
  { httpApiStatus: 404 },
) {}

export class ConflictError extends Schema.TaggedError<ConflictError>()(
  'ConflictError',
  {
    code: Schema.tag('conflict'),
    message: Schema.String,
  },
  { httpApiStatus: 409 },
) {}

export class DriverUnavailableError extends Schema.TaggedError<DriverUnavailableError>()(
  'DriverUnavailableError',
  {
    code: Schema.tag('driver_unavailable'),
    message: Schema.String,
  },
  { httpApiStatus: 409 },
) {}

export type AmadeusApiError =
  | BadRequestError
  | UnauthorizedToolError
  | ForbiddenError
  | RouterAgentRequiredError
  | NotFoundError
  | ConflictError
  | DriverUnavailableError;
