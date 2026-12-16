import test from 'node:test';
import assert from 'node:assert/strict';
import { VISUAIS, inferirVisual, comVisual, estiloDe, montarIngs, montarItem, produtoPublico } from '../src/visual.js';
import { MENUS } from '../src/menus.js';

test('o desenho deduz-se do nome, com ou sem acentos', () => {
  const casos = { 'Pão': 'pao', 'Hambúrguer': 'carne', 'Queijo cheddar': 'queijo', 'Molho de tomate': 'molho', 'Tomate': 'tomate', 'Mozzarella': 'mozz', 'Cogumelos': 'cogu', 'Leite vaporizado': 'leite', 'Batata frita': 'bat', 'Camarão': 'camarao', 'Matapa': 'matapa', 'Sushi': 'outro', '': 'outro' };
  for (const [nome, v] of Object.entries(casos)) assert.equal(inferirVisual(nome), v, nome);
});

test('todos os desenhos que as regras devolvem existem na lista', () => {
  for (const nome of ['pão', 'carne', 'bacon', 'ovo', 'cebola', 'picles', 'massa', 'frango', 'fiambre', 'azeitona', 'pimento', 'espresso', 'chantilly', 'caramelo', 'arroz', 'salada', 'peixe']) assert.ok(VISUAIS.includes(inferirVisual(nome)), nome);
});

test('comVisual preenche só o que falta e ignora valores inválidos', () => {
  const r = comVisual([{ nome: 'Pão' }, { nome: 'Carne', v: 'queijo' }, { nome: 'Algo', v: 'inventado' }]);
  assert.deepEqual(r.map((g) => g.v), ['pao', 'queijo', 'outro']);
  assert.equal(comVisual(null), null);
});

test('estilo da ilustração por ingredientes', () => {
  const de = (...vs) => estiloDe(vs.map((v) => ({ v })));
  assert.equal(de('pao', 'carne'), 'burger');
  assert.equal(de('massa', 'molho', 'mozz', 'frango'), 'pizza');
  assert.equal(de('esp', 'leite', 'chant'), 'cafe');
  assert.equal(de('frango', 'arroz', 'bat'), 'prato');
  assert.equal(de('massa', 'carne'), 'prato');
  assert.equal(de(), 'prato');
});

test('os menus de origem têm desenho em todos os ingredientes e o estilo certo', () => {
  const est = { hamburgaria: 'burger', pizzaria: 'pizza', cafetaria: 'cafe', restaurante: 'prato' };
  for (const [tipo, lista] of Object.entries(MENUS)) {
    const p = lista.find((x) => x.custom);
    assert.ok(p.ings.every((g) => VISUAIS.includes(g.v) && g.v !== 'outro'), tipo);
    assert.equal(estiloDe(p.ings), est[tipo], tipo);
  }
});

test('montarIngs mantém ids e desenhos, gera ids só quando faltam e limita valores', () => {
  const r = montarIngs([{ id: 'pao', nome: 'Pão', preco: 15, qty: 1, max: 1 }, { nome: 'Carne', v: 'carne', preco: 45, qty: 1, min: 1, max: 3 }, { id: 'pao', nome: 'Pão extra', preco: 5, qty: 0, max: 99 }]);
  assert.deepEqual(r.ings.map((g) => g.id), ['pao', 'i0', 'i1']);
  assert.deepEqual(r.ings.map((g) => g.v), ['pao', 'carne', 'pao']);
  assert.equal(r.ings[2].max, 10);
  assert.equal(r.preco, 60);
});

test('montarIngs recusa listas inválidas e ingredientes sem nome', () => {
  assert.ok(montarIngs([]).erro);
  assert.ok(montarIngs('x').erro);
  assert.ok(montarIngs([{ nome: ' ', preco: 1, qty: 1, max: 1 }]).erro);
  assert.ok(montarIngs(Array.from({ length: 21 }, (_, i) => ({ nome: 'x' + i }))).erro);
});

const burger = { id: 'p1', nome: 'Hambúrguer completo', preco: 100, custom: true, ings: MENUS.hamburgaria[0].ings };

test('o servidor recalcula o preço do item personalizado e ignora o que o cliente diz', () => {
  const it = montarItem(burger, { qty: 2, preco: 1, ings: { carne: 3, queijo: 0, bacon: 2, ovo: 5, pao: 0, alface: 99 } });
  // pão 15 (mínimo 0 mas pedido 0 → 0) · carne 3×45 · queijo 0 · alface máx 2×5 · tomate 1×5 · molho 1×15 · bacon 2×25 · ovo máx 1×15
  assert.equal(it.preco, 0 + 135 + 0 + 10 + 5 + 15 + 50 + 15);
  assert.equal(it.qty, 2);
  assert.ok(!('ings' in it));
});

test('sem escolhas devolve a receita original', () => {
  const it = montarItem(burger, {});
  assert.equal(it.preco, 100);
  assert.deepEqual(it.mods, []);
  assert.equal(it.estilo, 'burger');
  assert.deepEqual(it.viz.map(([v]) => v), ['pao', 'carne', 'queijo', 'alface', 'tomate', 'molho']);
});

test('mods descreve só o que mudou face à receita', () => {
  const it = montarItem(burger, { ings: { carne: 2, alface: 0, bacon: 1 } });
  assert.deepEqual(it.mods, ['+1 Carne', 'sem Alface', '+1 Bacon']);
  assert.ok(it.det.includes('2× Carne') && !it.det.some((d) => d.includes('Alface')));
  assert.deepEqual(it.viz.find(([v]) => v === 'carne'), ['carne', 2]);
});

test('a quantidade do item fica entre 1 e 10 e produtos simples não levam desenho', () => {
  assert.equal(montarItem({ nome: 'Sumo', preco: 50 }, { qty: 99 }).qty, 10);
  assert.equal(montarItem({ nome: 'Sumo', preco: 50 }, { qty: -4 }).qty, 1);
  assert.deepEqual(montarItem({ nome: 'Sumo', preco: 50 }, { qty: 1 }), { nome: 'Sumo', preco: 50, qty: 1 });
});

test('produtoPublico acrescenta o estilo só aos personalizáveis', () => {
  assert.equal(produtoPublico(burger).estilo, 'burger');
  assert.equal(produtoPublico({ nome: 'Sumo', custom: false, ings: null }).estilo, null);
});
