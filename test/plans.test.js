import test from 'node:test';
import assert from 'node:assert/strict';
import { PLANOS, estadoPlano, inicioDoDia, horaLocal, janela } from '../src/plans.js';
import { gerarCodigo, ALFABETO } from '../src/codigo.js';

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
  assert.deepEqual(janela({}, plano), [9, 12]);
});

test('Business fica oculto até haver várias filiais; Anual é Pro por 12 meses', () => {
  assert.equal(PLANOS.business.visivel, false);
  assert.equal(PLANOS.anual.periodo, 12);
  for (const k of ['pedidosDia', 'produtos', 'categorias', 'historicoDias', 'funcionarios', 'estatisticas', 'relatorios', 'pausa', 'marca', 'cozinha']) assert.equal(PLANOS.anual[k], PLANOS.pro[k], k);
  const visiveis = Object.entries(PLANOS).filter(([, p]) => p.visivel !== false).map(([k]) => k);
  assert.deepEqual(visiveis, ['free', 'basico', 'pro', 'anual']);
});
test('só os planos Pro e Anual têm identidade do cardápio', () => {
  assert.deepEqual(Object.entries(PLANOS).filter(([, p]) => p.marca).map(([k]) => k), ['pro', 'business', 'anual']);
});
test('plano anual expirado não dá marca nem loja aberta', () => {
  assert.equal(estadoPlano({ plano: 'anual', planoExpira: new Date(Date.now() - 1e3) }).expirado, true);
  assert.equal(estadoPlano({ plano: 'anual', planoExpira: new Date(Date.now() + 1e9) }).expirado, false);
});
test('código de pedido de ativação: XXX-XXX sem caracteres ambíguos', () => {
  for (let i = 0; i < 500; i++) assert.match(gerarCodigo(), /^[A-HJKMNP-Z2-9]{3}-[A-HJKMNP-Z2-9]{3}$/);
  assert.equal(gerarCodigo(() => 0), 'AAA-AAA');
  assert.ok(!/[01OIL]/.test(ALFABETO));
});
