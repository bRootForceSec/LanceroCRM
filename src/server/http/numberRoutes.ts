import type { FastifyInstance } from 'fastify';
import * as z from 'zod/v4';
import type { DB } from '../db/connection.js';
import { DomainError } from '../core/errors.js';
import { ArmorClient, SpamTextWatcher, type TextsTo, startSpamCheck, confirmSpamCheck, spamCheckResults, spamChecks } from '../domain/spamCheck.js';
import { listNumbers, addNumber, updateNumber, numberStats, numberChecks, recordNumberCheck } from '../domain/numbers.js';

// Caller ID numbers: the list, how each is doing, and the reputation checks.

const idParam = z.object({ id: z.string().max(64) });

export function registerNumberRoutes(app: FastifyInstance, deps: { db: DB; armor?: ArmorClient; texts: TextsTo }) {
  const { db } = deps;
  const armor = deps.armor ?? new ArmorClient();
  const watcher = new SpamTextWatcher(db, armor, deps.texts, app.log);
  app.addHook('onClose', async () => watcher.stop());

  // ---------- caller ID numbers ----------
  app.get('/api/numbers', async () => listNumbers(db));

  app.post('/api/numbers', async (req) => {
    const b = z.object({ number: z.string().max(40), label: z.string().max(60).nullish(), notes: z.string().max(1000).nullish() }).parse(req.body);
    return addNumber(db, b);
  });

  app.post('/api/numbers/:id', async (req) => {
    const { id } = z.object({ id: z.string().max(64) }).parse(req.params);
    const b = z.object({
      label: z.string().max(60).nullish(),
      status: z.enum(['active', 'standby', 'retired']).optional(),
      retire_reason: z.string().max(500).nullish(),
      reputation_status: z.enum(['unchecked', 'clear', 'flagged', 'investigating']).optional(),
      notes: z.string().max(1000).nullish(),
    }).parse(req.body);
    updateNumber(db, id, b);
    return { ok: true };
  });

  // ---------- caller ID numbers ----------
  app.get('/api/numbers/stats', async (req) => {
    const q = z.object({ today_from: z.string().max(40) }).parse(req.query);
    if (Number.isNaN(Date.parse(q.today_from))) throw new DomainError('bad date');
    return numberStats(db, q.today_from);
  });
  app.get('/api/numbers/:id/checks', async (req) => numberChecks(db, idParam.parse(req.params).id));
  app.post('/api/numbers/:id/checks', async (req) => {
    const { id } = idParam.parse(req.params);
    const b = z
      .object({
        item: z.string().max(60),
        checked_on: z.string().max(10).nullable(),
        result: z.enum(['ok', 'problem']).nullish(),
        note: z.string().max(1000).nullish(),
      })
      .parse(req.body);
    return recordNumberCheck(db, id, { ...b, result: b.result ?? null });
  });

  // ---------- ARMOR's free spam check (domain/spamCheck.ts) ----------
  app.get('/api/numbers/spam-checks', async () => spamChecks(db));
  // By text (the code is read for you) unless you ask for the call.
  app.post('/api/numbers/:id/spam-check/start', async (req) => {
    const { id } = idParam.parse(req.params);
    const { method } = z.object({ method: z.enum(['sms', 'call']).default('sms') }).parse(req.body ?? {});
    if (method === 'sms') return watcher.start(id);
    watcher.clear(id);
    req.log.info({ numberId: id }, 'ARMOR spam check: calling the number with a code');
    return startSpamCheck(db, armor, id);
  });
  app.post('/api/numbers/:id/spam-check/confirm', async (req) => {
    const { id } = idParam.parse(req.params);
    const { code } = z.object({ code: z.string().regex(/^\d{4,8}$/, 'enter the 4-8 digit code') }).parse(req.body);
    watcher.clear(id);
    const check = await confirmSpamCheck(db, armor, id, code);
    req.log.info({ numberId: id, setId: check.set_id }, 'ARMOR spam check started');
    return check;
  });
  app.get('/api/numbers/:id/spam-check', async (req) => {
    const { id } = idParam.parse(req.params);
    const text = watcher.status(id);
    const r = await spamCheckResults(db, armor, id);
    if (r.reputation) req.log.info({ numberId: id, verdict: r.check?.verdict, reputation: r.reputation }, 'ARMOR spam check finished');
    return { ...r, text };
  });
}
