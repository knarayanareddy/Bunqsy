import type { FastifyRequest } from 'fastify';

// WeakMap keeps raw request bytes out of shared request typings and avoids
// leaking them into logs/serialisation.
const rawBodies = new WeakMap<FastifyRequest, string>();

export function setRawBody(req: FastifyRequest, body: string): void {
  rawBodies.set(req, body);
}

export function getRawBody(req: FastifyRequest): string | undefined {
  return rawBodies.get(req);
}
