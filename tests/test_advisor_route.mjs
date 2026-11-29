// Fishing friend slice 1c-3 (server/advisor/route.ts): the plain-code model router.
// Unset ADVISOR_FAST_MODEL keeps one model for every turn; set, simple questions go fast and
// photos, planning, several asks and confusion go to ADVISOR_MODEL.
import test from 'node:test';
import assert from 'node:assert/strict';
import {routeModel, LONG_MESSAGE} from '../server/advisor/route.ts';
import {advisorSettings} from '../server/advisor/settings.ts';

const ROUTED = advisorSettings({ADVISOR_MODEL: 'big-model', ADVISOR_FAST_MODEL: 'fast-model'});
const pick = (text, media = 0, settings = ROUTED) => routeModel(settings, {text, media});

test('without ADVISOR_FAST_MODEL (or the same name as ADVISOR_MODEL) every turn uses ADVISOR_MODEL', () => {
  for (const settings of [advisorSettings(), advisorSettings({ADVISOR_FAST_MODEL: 'has space'}), advisorSettings({ADVISOR_MODEL: 'm1', ADVISOR_FAST_MODEL: 'm1'})])
    for (const [text, media] of [['hi', 0], ['plan my weekend trip', 0], ['', 1], ['wrong?? again?', 0]])
      assert.deepEqual(pick(text, media, settings), {model: settings.model, route: 'single', reason: 'no_fast_model'}, `${text}/${media}`);
});

test('simple one-part questions go to the fast model', () => {
  for (const text of ['hi', 'any lingcod around the rock?', 'can I go out tomorrow?', 'what is the limit on lingcod', 'how big is the swell', '¿hay lingcod hoy?', 'thanks!'])
    assert.deepEqual(pick(text), {model: 'fast-model', route: 'fast', reason: 'simple'}, text);
});

test('a photo goes to the larger model, caption or not', () => {
  assert.deepEqual(pick('', 1), {model: 'big-model', route: 'strong', reason: 'photo'});
  assert.equal(pick('what is this fish', 2).reason, 'photo');
});

test('multi-day or trip planning goes to the larger model (English and Spanish)', () => {
  for (const text of ['help me plan a trip', 'game plan for saturday', 'best day this week for rockfish', 'what about the weekend',
    'next few days look ok?', 'which day should I go', 'next week any good', 'quiero planear un viaje', '¿qué día es mejor?', 'el fin de semana', 'la próxima semana'])
    assert.equal(pick(text).reason, 'planning', text);
});

test('comparing two days goes to the larger model; one day stays fast (English and Spanish)', () => {
  for (const text of ['Should I go out Monday or Tuesday?', '¿Salgo el lunes o el martes?', 'today or tomorrow?', 'saturday or Sunday',
    '¿hoy o mañana?', 'Mañana o el sábado', 'tonight vs tomorrow', 'viernes o sábado para rocoteros', 'Mondays and Tuesdays'])
    assert.equal(pick(text).reason, 'planning', text);
  for (const text of ['can I go out Monday?', '¿Salgo el lunes?', 'how is it today', 'Saturday, saturdays and SATURDAY?',
    '¿hay pesca hoy por la mañana?', '¿mañana por la mañana?', '¿sábado o sabado?', 'someday or sunday'])
    assert.deepEqual(pick(text), {model: 'fast-model', route: 'fast', reason: 'simple'}, `${text}: one day only`);
});

test('several questions or a long message go to the larger model', () => {
  assert.equal(pick('is it windy? and where are the lings?').reason, 'multi_part');
  assert.equal(pick('¿hace viento? ¿y dónde hay lingcod?').reason, 'multi_part');
  assert.equal(pick('x'.repeat(LONG_MESSAGE + 1)).reason, 'multi_part');
  assert.equal(pick('x'.repeat(LONG_MESSAGE)).reason, 'simple', 'the limit itself is still one ask');
  assert.equal(pick('  any lingcod?  ').reason, 'simple', 'surrounding space does not count');
});

test('a complaint or confusion goes to the larger model', () => {
  for (const text of ["that's wrong", 'that makes no sense', "I don't understand", 'im confused', 'what do you mean', 'no entiendo', 'eso está mal',
    'I don’t understand', 'that’s not it', 'doesn’t make sense', 'I donʼt get it'])
    assert.equal(pick(text).reason, 'confusion', text);
  for (const text of ['wrongly', 'planet', 'tripod', 'weekendish']) assert.equal(pick(text).reason, 'simple', `${text}: whole words only`);
});
