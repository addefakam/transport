// Transport provider survey API (city-wide census of transport providers).
import { Router } from 'express';
import { audit } from '../audit.js';
import { can, requirePerm } from '../security.js';
import { bad } from '../util.js';
import * as S from '../services/surveys.js';

const id = (req) => {
  const n = Number(req.params.id);
  if (!Number.isInteger(n) || n < 1) throw bad('VALIDATION', 'invalid id');
  return n;
};
const VIEW = ['survey.view.all', 'survey.view.own'];

export function surveyRoutes(ctx) {
  const r = Router();

  r.get('/surveys/meta', requirePerm('survey.create', ...VIEW), async (req, res) => {
    res.json({ ...S.SURVEY_META, ...(await S.surveyAreas(ctx)) });
  });

  r.post('/surveys', requirePerm('survey.create'), async (req, res) => res.status(201).json(await S.createSurvey(ctx, req.user, req.body || {}, req.ip)));

  r.get('/surveys', requirePerm(...VIEW), async (req, res) => {
    const f = { ...req.query };
    if (!can(req.user.role, 'survey.view.all')) f.surveyor_id = req.user.id; // surveyors see their own records
    res.json(await S.listSurveys(ctx, f));
  });

  r.get('/surveys/stats', requirePerm('survey.stats'), async (req, res) => res.json(await S.surveyStats(ctx, req.query)));

  r.get('/surveys/export.csv', requirePerm('survey.view.all'), async (req, res) => {
    const csv = await S.surveysCsv(ctx, req.query);
    await audit(ctx, req.user, 'survey.export', 'survey', null, { filters: req.query }, req.ip);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="qorannoo-geejjibaa.csv"');
    res.send(csv);
  });

  r.get('/surveys/:id', requirePerm(...VIEW), async (req, res) => res.json(await S.getSurvey(ctx, id(req), req.user)));
  r.put('/surveys/:id', requirePerm('survey.create', 'survey.manage'), async (req, res) => res.json(await S.updateSurvey(ctx, req.user, id(req), req.body || {}, req.ip)));
  r.post('/surveys/:id/status', requirePerm('survey.manage'), async (req, res) =>
    res.json(await S.setSurveyStatus(ctx, req.user, id(req), req.body?.status, req.body?.note, req.ip)));

  return r;
}
