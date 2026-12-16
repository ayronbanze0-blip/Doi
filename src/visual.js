// Aparência dos ingredientes e montagem dos itens do pedido. Funções puras (sem base de dados), testadas em test/visual.test.js.
//
// Cada ingrediente de um produto personalizável tem um «desenho» (v): é o que permite ao ecrã do cliente,
// ao painel e à cozinha mostrarem uma ilustração do pedido que acompanha cada escolha.
// Produtos antigos não têm v: deduz-se do nome na leitura (comVisual), sem alterar a base de dados.

export const VISUAIS = [
  'pao', 'carne', 'queijo', 'alface', 'tomate', 'molho', 'bacon', 'ovo', 'cebola', 'picles', // hambúrguer
  'massa', 'mozz', 'frango', 'fiambre', 'cogu', 'azeitona', 'pimento', // pizza
  'esp', 'leite', 'chant', 'cara', // café
  'arroz', 'bat', 'salada', 'matapa', 'peixe', 'camarao', // prato
  'outro',
];

// Primeira regra que encontrar o texto (sem acentos, minúsculas) ganha; a ordem importa (ex.: «molho de tomate» é molho).
const REGRAS = [
  ['mozz', /mozz|mussarela|mozarela/], ['queijo', /queijo|cheddar|gouda|emmental|parmes/],
  ['molho', /\b(molho|maionese|ketchup|mostarda|barbecue|bbq|piri)/], ['pao', /\b(pao|bun|brioche)\b/],
  ['carne', /\b(carne|hamburguer|bife|patty|vaca|picanha)\b/], ['bacon', /bacon|toucinho/], ['ovo', /\bovos?\b/],
  ['alface', /alface|rucula|espinafre/], ['tomate', /tomate/], ['cebola', /cebola/], ['picles', /picles|pepino|pickle/],
  ['massa', /\bmassa\b/], ['frango', /frango|galinha/], ['fiambre', /fiambre|presunto|salame|chourico|pepperoni/],
  ['cogu', /cogumelo|champignon/], ['azeitona', /azeitona/], ['pimento', /pimento|pimentao/],
  ['esp', /espresso|\bcafe\b|\bbica\b/], ['leite', /\bleite\b/], ['chant', /chantilly|natas|\bcreme\b/], ['cara', /caramelo|calda|chocolate|\bmel\b/],
  ['arroz', /arroz/], ['bat', /batata/], ['salada', /salada|legumes/], ['matapa', /matapa|couve|mandioca|feijao/],
  ['camarao', /camarao|gamba|lagosta/], ['peixe', /peixe|tilapia|bacalhau|salmao/],
];
const limpo = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

export function inferirVisual(nome) {
  const t = limpo(nome);
  return REGRAS.find(([, re]) => re.test(t))?.[0] || 'outro';
}

// Garante que cada ingrediente tem um desenho válido (os que já o têm ficam como estão).
export const comVisual = (ings) => (Array.isArray(ings) ? ings.map((g) => ({ ...g, v: VISUAIS.includes(g?.v) ? g.v : inferirVisual(g?.nome) })) : ings ?? null);

// Que ilustração usar para o produto: deduz-se do conjunto de ingredientes.
export function estiloDe(ings) {
  const vs = new Set((ings || []).map((g) => g.v || inferirVisual(g.nome)));
  const tem = (...l) => l.some((x) => vs.has(x));
  if (tem('pao')) return 'burger';
  if (tem('massa') && tem('mozz')) return 'pizza';
  if (tem('esp', 'leite', 'chant', 'cara') && !tem('arroz', 'bat', 'frango', 'peixe', 'camarao', 'salada', 'matapa', 'carne', 'massa')) return 'cafe';
  return 'prato';
}

const txt = (v, n) => String(v || '').trim().slice(0, n);

// Valida e normaliza os ingredientes que o dono envia. Mantém o id de cada ingrediente (o carrinho do cliente depende dele)
// e só gera um novo para os que chegam sem id ou com id repetido.
export function montarIngs(arr) {
  if (!Array.isArray(arr) || !arr.length || arr.length > 20) return { erro: 'Adiciona pelo menos um ingrediente.' };
  const vistos = new Set();
  const ids = arr.map((g) => { const id = String(g?.id ?? ''); if (/^[a-z][a-z0-9]{0,23}$/.test(id) && !vistos.has(id)) { vistos.add(id); return id; } return null; });
  let n = 0;
  const novoId = () => { while (vistos.has('i' + n)) n++; vistos.add('i' + n); return 'i' + n; };
  const ings = arr.map((g, k) => {
    const max = Math.max(1, Math.min(10, parseInt(g.max) || 1)), min = Math.max(0, Math.min(max, parseInt(g.min) || 0)), nome = txt(g.nome, 40);
    return { id: ids[k] || novoId(), nome, v: VISUAIS.includes(g.v) ? g.v : inferirVisual(nome), preco: Math.max(0, Math.round(Number(g.preco) || 0)), qty: Math.max(min, Math.min(max, parseInt(g.qty) || 0)), min, max };
  });
  if (ings.some((g) => !g.nome)) return { erro: 'Dá um nome a cada ingrediente.' };
  return { ings, preco: ings.reduce((a, g) => a + g.preco * g.qty, 0) };
}

// Produto como o cliente o vê: ingredientes com desenho e o estilo da ilustração.
export const produtoPublico = (p) => {
  const ings = p.custom ? comVisual(p.ings) : null;
  return { ...p, ings, estilo: ings ? estiloDe(ings) : null };
};

// Um item do pedido. O preço é sempre recalculado aqui (nunca se confia no cliente).
// Para produtos personalizáveis devolve também: det (o que leva), mods (o que mudou face à receita) e viz (para desenhar o pedido na cozinha).
export function montarItem(p, it) {
  const qty = Math.min(10, Math.max(1, parseInt(it?.qty) || 1));
  if (!(p.custom && Array.isArray(p.ings))) return { nome: p.nome, preco: p.preco, qty };
  const ings = comVisual(p.ings);
  const q = (g) => Math.min(g.max, Math.max(g.min, parseInt(it?.ings?.[g.id] ?? g.qty) || 0));
  const preco = ings.reduce((s, g) => s + g.preco * q(g), 0);
  const det = ings.filter((g) => q(g) > 0).map((g) => `${q(g)}× ${g.nome}`);
  const mods = ings.flatMap((g) => { const d = q(g) - g.qty; return !d ? [] : q(g) === 0 ? [`sem ${g.nome}`] : [`${d > 0 ? '+' : '−'}${Math.abs(d)} ${g.nome}`]; });
  const viz = ings.filter((g) => q(g) > 0).map((g) => [g.v, q(g)]);
  return { nome: p.nome, preco, qty, det, mods, viz, estilo: estiloDe(ings) };
}
