import test from 'node:test';
import assert from 'node:assert/strict';
import { MENUS, menuParaPlano } from '../src/menus.js';
import { PLANOS } from '../src/plans.js';

test('o menu inicial do Free cabe nos limites do plano', () => {
  for (const [tipo, menu] of Object.entries(MENUS)) {
    const m = menuParaPlano(menu, PLANOS.free);
    assert.ok(m.length >= 1, tipo);
    assert.ok(m.length <= PLANOS.free.produtos, tipo);
    assert.ok(new Set(m.map((p) => p.cat)).size <= PLANOS.free.categorias, tipo);
    for (const p of m.filter((x) => x.custom)) {
      assert.ok(p.ings.length <= PLANOS.free.ingredientes, tipo);
      assert.equal(p.preco, p.ings.reduce((s, g) => s + g.preco * g.qty, 0), tipo);
      assert.ok(p.ings.some((g) => g.min > 0 || g.qty > 0), tipo); // continua a ser um prato montável
    }
  }
});
test('planos sem limites recebem o menu completo', () => {
  for (const menu of Object.values(MENUS)) assert.equal(menuParaPlano(menu, PLANOS.pro).length, menu.length);
});
