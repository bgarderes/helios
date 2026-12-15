import type { Session } from './auth.ts';

declare module 'fastify' {
  interface FastifyRequest {
    session: Session | null;
  }
}
