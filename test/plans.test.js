import test from 'node:test';
import assert from 'node:assert/strict';
import { estadoPlano, inicioDoDia, horaLocal, janela } from '../src/plans.js';

test('plano pago sem prazo está expirado', () => {
  assert.equal(estadoPlano({ plano: 'pro', planoExpira: null }).expirado, true);
  assert.equal(estadoPlano({ plano: 'pro', planoExpira: new Date(Date.now() + 1e6) }).expirado, false);
  assert.equal(estadoPlano({ plano: 'free' }).expirado, false);
});
test('plano desconhecido cai para free', () => {
  assert.equal(estadoPlano({ plano: 'xyz' }).id, 'free');
});
test('início do dia em Maputo (UTC+2)', () => {
  const d = inicioDoDia('Africa/Maputo', new Date('2026-12-15T10:00:00Z'));
  assert.equal(d.toISOString(), '2026-12-14T22:00:00.000Z');
});
test('hora local e janela', () => {
  assert.equal(horaLocal('Africa/Maputo', new Date('2026-12-15T10:00:00Z')), 12);
  const { plano } = estadoPlano({ plano: 'free' });
  assert.deepEqual(janela({}, plano), [6, 12]);
});
