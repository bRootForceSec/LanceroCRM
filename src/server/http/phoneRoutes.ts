import type { FastifyInstance } from 'fastify';
import * as z from 'zod/v4';
import type { DB } from '../db/connection.js';
import { phoneDiagnostics, type Phone } from '../domain/phone.js';

// Calling from the computer (domain/phone.ts): your Twilio keys and TwiML App, the browser phone's token, each dial
// placed and what happened on it, and Diagnostics. Nothing here is reachable from outside: Twilio is only ever
// called out to, never in.

export function registerPhoneRoutes(app: FastifyInstance, deps: { db: DB; phone: Phone }) {
  const { db, phone } = deps;
  const idParam = z.object({ id: z.string().max(64) });

  app.get('/api/phone', async () => phone.status());
  app.put('/api/phone/keys', async (req) => phone.saveKeys(req.body));
  app.delete('/api/phone/keys', async () => phone.clearKeys());
  app.put('/api/phone/settings', async (req) => phone.saveSettings(req.body));
  app.post('/api/phone/check', async () => phone.check());

  /** `fresh`: the Calling screen just opened, so any dial left open from before has ended. */
  app.post('/api/phone/token', async (req) => {
    const b = z.object({ fresh: z.boolean().default(false) }).parse(req.body ?? {});
    return phone.token(b.fresh);
  });

  app.post('/api/phone/dials', async (req) => phone.startDial(req.body));
  app.post('/api/phone/dials/:id/events', async (req) => phone.dialEvent(idParam.parse(req.params).id, req.body));

  app.get('/api/phone/diagnostics', async () => ({ dials: phoneDiagnostics(db) }));
  app.post('/api/phone/reconcile', async () => ({ confirmed: await phone.reconcile() }));
}
