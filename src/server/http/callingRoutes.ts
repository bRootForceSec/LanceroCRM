import type { FastifyInstance } from 'fastify';
import * as z from 'zod/v4';
import type { DB } from '../db/connection.js';
import { voidCall } from '../domain/calls.js';
import { loadCallingSettings, loadOutcomeOverrides, saveCallingSettings, saveOutcomeOverrides } from '../domain/callingSettings.js';
import { SHORTCUT_ACTIONS } from '../../shared/callingSettings.js';
import { rebuildLeadState } from '../domain/leadState.js';
import { parseList } from '../domain/groupFilter.js';
import { callbacksDue } from '../domain/callList.js';
import { appointmentsOnDay } from '../domain/appointments.js';
import { loadButtons, saveButtons } from '../domain/buttons.js';
import { loadRules, loadTagShortcuts, previewRule, ruleRuns, runRuleById, saveRules, saveTagShortcuts } from '../domain/rules.js';

const idParam = z.object({ id: z.string().max(64) });

export function registerCallingRoutes(app: FastifyInstance, deps: { db: DB }) {
  const { db } = deps;

  // ---------- settings for the Calling screen ----------
  app.get('/api/settings/calling', async () => ({
    settings: loadCallingSettings(db),
    actions: SHORTCUT_ACTIONS,
  }));

  app.put('/api/settings/calling', async (req) => {
    const before = loadCallingSettings(db);
    const saved = saveCallingSettings(db, req.body);
    // A new retry gap or follow-up plan changes when leads come back.
    if (saved.retry_gap_minutes !== before.retry_gap_minutes || JSON.stringify(saved.follow_ups) !== JSON.stringify(before.follow_ups)) rebuildLeadState(db);
    return { settings: saved, actions: SHORTCUT_ACTIONS };
  });

  // ---------- your outcome names and buttons ----------
  app.get('/api/settings/outcomes', async () => ({ overrides: loadOutcomeOverrides(db) }));
  app.put('/api/settings/outcomes', async (req) => {
    const b = z.object({ overrides: z.unknown() }).parse(req.body);
    return { overrides: saveOutcomeOverrides(db, b.overrides) };
  });

  // ---------- your Calling screen buttons (shared/buttons.ts) ----------
  app.get('/api/buttons', async () => ({ buttons: loadButtons(db) }));
  app.put('/api/buttons', async (req) => ({ buttons: saveButtons(db, z.object({ buttons: z.unknown() }).parse(req.body).buttons) }));

  // ---------- rules (shared/rules.ts) ----------
  app.get('/api/rules', async () => ({ rules: loadRules(db) }));
  app.put('/api/rules', async (req) => ({ rules: saveRules(db, z.object({ rules: z.unknown() }).parse(req.body).rules) }));
  // What a rule (as edited, not yet saved) would do now. Changes nothing.
  // Tag shortcuts (take a tag off by itself; only one of a group at a time): each writes rules.
  app.get('/api/tag-shortcuts', async () => loadTagShortcuts(db));
  app.put('/api/tag-shortcuts', async (req) => saveTagShortcuts(db, req.body));
  app.post('/api/rules/preview', async (req) => previewRule(db, z.object({ rule: z.unknown() }).parse(req.body).rule));
  app.post('/api/rules/:id/run', async (req) => runRuleById(db, idParam.parse(req.params).id, false));
  app.get('/api/rules/runs', async (req) => {
    const q = z.object({ rule_id: z.string().max(64).optional(), all: z.enum(['1', '0']).optional() }).parse(req.query);
    return { runs: ruleRuns(db, { ruleId: q.rule_id, all: q.all === '1' }) };
  });

  // ---------- undo ----------
  app.post('/api/calls/:id/void', async (req) => {
    const { id } = idParam.parse(req.params);
    const b = z.object({ reason: z.string().max(500).nullish() }).parse(req.body ?? {});
    return voidCall(db, id, b.reason);
  });

  // ---------- agenda: callbacks, and the appointments of one day ----------
  app.get('/api/agenda', async (req) => {
    const q = z.object({
      from: z.string().max(40),
      to: z.string().max(40),
      counties: z.string().max(4000).optional(),
      area_codes: z.string().max(400).optional(),
      /** YYYY-MM-DD in your time: also send that day's appointments. */
      day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    }).parse(req.query);
    return {
      callbacks: callbacksDue(db, q.to, { counties: parseList(q.counties), areaCodes: parseList(q.area_codes) }),
      appointments: q.day ? appointmentsOnDay(db, q.day) : [],
    };
  });
}
