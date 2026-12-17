import { inferirVisual } from './visual.js';

// [id, nome, preço, quantidade inicial, máximo, mínimo]. O desenho (v) deduz-se do nome.
const I = (a) => a.map(([id, nome, preco, qty, max, min]) => ({ id, nome, v: inferirVisual(nome), preco, qty, max, min: min || 0 }));
const P = (id, nome, cat, preco, desc, x) => ({ id, nome, cat, preco, desc, ativo: true, ...x });

export const TIPOS = { hamburgaria: 'Hamburgaria', pizzaria: 'Pizzaria', cafetaria: 'Cafetaria', restaurante: 'Restaurante' };
export const fmt = (n) => Number(n).toLocaleString('pt-PT') + ' MT';

export const MENUS = {
  hamburgaria: [
    P('p1', 'Hambúrguer completo', 'Hambúrgueres', 100, 'Pão, carne, queijo, alface, tomate e molho', { custom: true, ings: I([['pao', 'Pão', 15, 1, 1], ['carne', 'Carne', 45, 1, 3, 1], ['queijo', 'Queijo', 15, 1, 3], ['alface', 'Alface', 5, 1, 2], ['tomate', 'Tomate', 5, 1, 2], ['molho', 'Molho', 15, 1, 2], ['bacon', 'Bacon', 25, 0, 2], ['ovo', 'Ovo', 15, 0, 1]]) }),
    P('p2', 'Hambúrguer duplo', 'Hambúrgueres', 145, 'Carne a dobrar, queijo e molho da casa'),
    P('p3', 'Frango crocante', 'Hambúrgueres', 110, 'Frango panado, alface e maionese'),
    P('p4', 'Batata frita', 'Acompanhamentos', 50, 'Porção média'),
    P('p5', 'Sumo natural', 'Bebidas', 50, '330 ml, fruta do dia'),
    P('p6', 'Coca-Cola 330 ml', 'Bebidas', 40, 'Lata'),
  ],
  pizzaria: [
    P('p1', 'Pizza à tua maneira', 'Pizzas', 150, 'Massa, molho e mozzarella. Acrescenta o que quiseres', { custom: true, ings: I([['massa', 'Massa', 80, 1, 1, 1], ['molho', 'Molho de tomate', 20, 1, 1, 1], ['mozz', 'Mozzarella', 50, 1, 2], ['frango', 'Frango', 45, 0, 2], ['fiambre', 'Fiambre', 35, 0, 2], ['cogu', 'Cogumelos', 30, 0, 2]]) }),
    P('p2', 'Pizza Margherita', 'Pizzas', 180, 'Tomate, mozzarella e manjericão'),
    P('p3', 'Lasanha de carne', 'Massas', 230, 'Porção individual'),
    P('p4', 'Pão de alho', 'Entradas', 70, 'Quatro fatias'),
    P('p5', 'Sumo natural', 'Bebidas', 50, '330 ml, fruta do dia'),
    P('p6', 'Tiramisu', 'Sobremesas', 95, 'Porção individual'),
  ],
  cafetaria: [
    P('p1', 'Café à tua maneira', 'Cafés', 50, 'Espresso e leite vaporizado. Acrescenta extras', { custom: true, ings: I([['esp', 'Espresso', 35, 1, 3, 1], ['leite', 'Leite vaporizado', 15, 1, 1], ['chant', 'Chantilly', 15, 0, 1], ['cara', 'Caramelo', 10, 0, 2]]) }),
    P('p2', 'Cappuccino', 'Cafés', 65, 'Espresso, leite e espuma'),
    P('p3', 'Chá de limão', 'Chás', 40, 'Chá preto com limão'),
    P('p4', 'Croissant simples', 'Pastelaria', 45, 'Fresco do dia'),
    P('p5', 'Pastel de nata', 'Pastelaria', 35, 'Unidade'),
    P('p6', 'Tosta mista', 'Lanches', 85, 'Fiambre e queijo'),
  ],
  restaurante: [
    P('p1', 'Prato à tua maneira', 'Pratos do dia', 260, 'Frango grelhado, arroz e batata frita', { custom: true, ings: I([['fr', 'Frango grelhado', 180, 1, 1, 1], ['arroz', 'Arroz', 40, 1, 1], ['bat', 'Batata frita', 40, 1, 1], ['salada', 'Salada', 30, 0, 1], ['matapa', 'Matapa', 55, 0, 1]]) }),
    P('p2', 'Frango à zambeziana', 'Pratos do dia', 380, 'Frango em molho de coco'),
    P('p3', 'Camarão grelhado', 'Pratos do dia', 650, 'Seis camarões com arroz'),
    P('p4', 'Matapa com arroz', 'Tradicionais', 220, 'Folhas de mandioca e amendoim'),
    P('p5', 'Cerveja 2M', 'Bebidas', 65, 'Garrafa 340 ml'),
    P('p6', 'Pudim', 'Sobremesas', 80, 'Porção individual'),
  ],
};


// Menu inicial que cabe nos limites do plano (produtos, categorias, ingredientes por produto).
// Antes o registo criava 6 produtos em várias categorias mesmo no Free (5 produtos, 1 categoria, 2 ingredientes):
// a conta nascia acima do limite, sem poder adicionar nada nem editar o produto personalizável.
const prioridade = (g) => (g.min > 0 ? 0 : g.qty > 0 ? 1 : 2); // obrigatórios primeiro, depois os incluídos, depois os extras
function reduzirIngs(p, n) {
  const fica = new Set([...p.ings].sort((a, b) => prioridade(a) - prioridade(b)).slice(0, n));
  const ings = p.ings.filter((g) => fica.has(g));
  return { ...p, ings, preco: ings.reduce((s, g) => s + g.preco * g.qty, 0) };
}
export function menuParaPlano(menu, plano) {
  const out = [], cats = new Set();
  for (const p of menu) {
    if (plano.produtos != null && out.length >= plano.produtos) break;
    if (plano.categorias != null && !cats.has(p.cat) && cats.size >= plano.categorias) continue;
    cats.add(p.cat);
    out.push(p.custom && Array.isArray(p.ings) && plano.ingredientes != null && p.ings.length > plano.ingredientes ? reduzirIngs(p, plano.ingredientes) : p);
  }
  return out;
}
