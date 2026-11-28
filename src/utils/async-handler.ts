import type { NextFunction, Request, RequestHandler, Response } from 'express';

type AsyncRequestHandler = (request: Request, response: Response, next: NextFunction) => Promise<void>;

/**
 * Adapt an async handler for Express 4, which ignores returned promises: a rejection is
 * passed to `next(error)` instead of becoming an unhandled rejection that leaves the
 * request hanging.
 */
export function asyncHandler(handler: AsyncRequestHandler): RequestHandler {
  return (request, response, next) => {
    handler(request, response, next).catch(next);
  };
}
