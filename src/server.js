import http from 'node:http';
import express from 'express';
import { Server } from 'socket.io';
import cors from 'cors';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { PrismaClient } from '@prisma/client';
import { MENUS } from './menus.js';
import { PLANOS, estadoPlano, inicioDoDia, horaLocal, janela, MS_DIA } from './plans.js';

const prisma = new PrismaClient();
const app = express();
const secret = process.env.JWT_SECRET || (process.env.NODE_ENV === 'production' ? null : 'dev-only');
if (!secret) throw new Error('JWT_SECRET em falta');

const origins = (process.env.CORS_ORIGIN || 'http://localhost:3000,https://bazare-s-1.onrender.com').split(',').map((s) => s.trim().replace(/\/$/, '')).filter(Boolean);
app.set('trust proxy', 1);
app.use(cors({ origin: origins }));
app.use(express.json({ limit: '50kb' }));

const txt = (v, n) => String(v || '').trim().slice(0, n);
const bad = (res, erro, status = 400) => res.status(status).json({ erro });
const sign = (u) => jwt.sign({ id: u.id, nome: u.nome, restaurante: u.restaurante, tipo: u.tipo }, secret, { expiresIn: '7d' });
const auth = (req, res, next) => {
  try { req.user = jwt.verify((req.headers.authorization || '').replace(/^Bearer /, ''), secret); next(); }
  catch { bad(res, 'Sem sessão.', 401); }
};
// Limite simples em memória (suficiente para uma instância)
const hits = new Map();
const recent = (k, ms) => (hits.get(k) || []).filter((t) => Date.now() - t < ms);
const mark = (k, ms) => hits.set(k, [...recent(k, ms), Date.now()]);

// ---------- Planos e limites (sempre validados aqui, nunca só no ecrã) ----------
const pedidosHoje = (u) => prisma.pedido.count({ where: { userId: u.id, createdAt: { gte: inicioDoDia(u.tz) } } });
// Devolve o motivo pelo qual a loja não aceita pedidos agora, ou null se aceita.
async function motivoFechada(u) {
  const { plano, expirado } = estadoPlano(u);
  if (expirado) return 'Este restaurante não está a aceitar pedidos de momento.';
  if (u.pausado && plano.pausa) return 'Os pedidos estão em pausa. Tenta daqui a pouco.';
  const [a, f] = janela(u, plano), h = horaLocal(u.tz);
  if (!(h >= a && h < f)) return `Fora do horário de pedidos (${a}h–${f}h).`;
  if (plano.pedidosDia != null && (await pedidosHoje(u)) >= plano.pedidosDia) return 'Este restaurante atingiu o limite de pedidos de hoje. Volta amanhã.';
  return null;
}
const uso = (v, max) => ({ v, max, pct: max ? Math.round((v / max) * 100) : 0 });

app.get('/health', (_, res) => res.json({ ok: true }));

// ---------- doI Live (Socket.IO) ----------
// Sala do restaurante (r:<id>) só com token válido; sala de cada pedido (c:<chave>) para o cliente que o fez.
// O servidor HTTP continua a ser a fonte da verdade: os eventos só avisam, e o cliente refaz a leitura se falhar algum.
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: origins } });
io.on('connection', (socket) => {
  try { const u = jwt.verify(String(socket.handshake.auth?.token || ''), secret); socket.join('r:' + u.id); } catch { /* cliente anónimo */ }
  socket.on('seguir', (chaves) => {
    if (!Array.isArray(chaves)) return;
    chaves.slice(0, 5).forEach((c) => { c = String(c); if (c.length >= 8 && c.length <= 64) socket.join('c:' + c); });
  });
});
// Staff recebe o pedido completo; o cliente só o estado.
const emitPedido = (evento, p) => {
  io.to('r:' + p.userId).emit(evento, p);
  if (p.chave) io.to('c:' + p.chave).emit('pedido:estado', { id: p.id, chave: p.chave, estado: p.estado });
};

// ---------- Autenticação ----------
app.post('/auth/registo', async (req, res) => {
  const b = req.body || {};
  if (recent('r:' + req.ip, 864e5).length >= 5) return bad(res, 'Demasiadas contas criadas a partir deste dispositivo. Tenta amanhã.', 429);
  const nome = txt(b.nome, 60), restaurante = txt(b.restaurante, 60), email = txt(b.email, 120).toLowerCase(), tipo = String(b.tipo), senha = String(b.senha || '');
  if (!nome || !restaurante || !/^\S+@\S+\.\S+$/.test(email)) return bad(res, 'Preenche o nome, o restaurante e um email válido.');
  if (!MENUS[tipo]) return bad(res, 'Escolhe o tipo de negócio.');
  if (senha.length < 8) return bad(res, 'A palavra-passe precisa de pelo menos 8 caracteres.');
  if (await prisma.user.findUnique({ where: { email } })) return bad(res, 'Já existe uma conta com este email. Entra em vez de criar.', 409);
  mark('r:' + req.ip, 864e5);
  const u = await prisma.user.create({
    data: {
      nome, email, restaurante, tipo, hash: await bcrypt.hash(senha, 10),
      produtos: { create: MENUS[tipo].map((p) => ({ nome: p.nome, cat: p.cat, preco: p.preco, descr: p.desc, custom: !!p.custom, ings: p.ings ?? undefined })) },
    },
  });
  res.json({ token: sign(u) });
});

app.post('/auth/login', async (req, res) => {
  const email = txt(req.body?.email, 120).toLowerCase(), k = 'l:' + email;
  if (recent(k, 6e5).length >= 5) return bad(res, 'Demasiadas tentativas. Espera alguns minutos e tenta de novo.', 429);
  const u = await prisma.user.findUnique({ where: { email } });
  if (!u || !(await bcrypt.compare(String(req.body?.senha || ''), u.hash))) { mark(k, 6e5); return bad(res, 'Email ou palavra-passe incorrectos.', 401); }
  res.json({ token: sign(u) });
});

app.get('/auth/me', auth, (req, res) => res.json({ id: req.user.id, nome: req.user.nome, restaurante: req.user.restaurante, tipo: req.user.tipo }));

// ---------- Público: cardápio e pedidos ----------
// Números com pedido activo nas últimas 12 h (a cinzento no seletor do cliente).
app.get('/cardapio/:id', async (req, res) => {
  const u = await prisma.user.findUnique({ where: { id: req.params.id }, include: { produtos: { where: { ativo: true }, orderBy: { cat: 'asc' } } } });
  if (!u) return bad(res, 'Restaurante não encontrado.', 404);
  const ocup = await prisma.pedido.findMany({ where: { userId: u.id, estado: { not: 'entregue' }, createdAt: { gte: new Date(Date.now() - 12 * 36e5) } }, select: { mesa: true }, distinct: ['mesa'] });
  res.json({ loja: { fechada: await motivoFechada(u) }, r: { id: u.id, restaurante: u.restaurante }, numeros: { max: u.maxNumeros, ocupados: ocup.map((o) => Number(o.mesa)).filter(Boolean) }, produtos: u.produtos.map((p) => ({ id: p.id, nome: p.nome, cat: p.cat, preco: p.preco, desc: p.descr, custom: p.custom, ings: p.ings })) });
});

// O servidor recalcula os preços, nunca confia no cliente.
app.post('/pedidos', async (req, res) => {
  const k = 'p:' + req.ip;
  if (recent(k, 6e4).length >= 20) return bad(res, 'Demasiados pedidos seguidos. Espera um minuto.', 429);
  mark(k, 6e4);
  const b = req.body || {};
  const chave = txt(b.chave, 64);
  if (chave.length < 8) return bad(res, 'Pedido inválido.');
  if (!Array.isArray(b.itens) || !b.itens.length || b.itens.length > 30) return bad(res, 'Pedido inválido.');
  const u = await prisma.user.findUnique({ where: { id: String(b.restauranteId) }, include: { produtos: true } });
  if (!u) return bad(res, 'Restaurante não encontrado.', 404);
  // Protecção contra duplicados: a mesma chave devolve sempre o mesmo pedido.
  const dup = await prisma.pedido.findFirst({ where: { userId: u.id, chave }, select: { id: true } });
  if (dup) return res.json({ id: dup.id });
  const fechada = await motivoFechada(u);
  if (fechada) return bad(res, fechada, 403);
  const n = parseInt(b.mesa);
  if (!(n >= 1 && n <= u.maxNumeros)) return bad(res, 'Escolhe o teu número.');

  const itens = [];
  for (const it of b.itens) {
    const p = u.produtos.find((x) => x.id === it.produtoId && x.ativo);
    if (!p) return bad(res, 'Produto indisponível.');
    const qty = Math.min(10, Math.max(1, parseInt(it.qty) || 1));
    let preco = p.preco, nome = p.nome, det;
    if (p.custom && Array.isArray(p.ings)) {
      const q = (g) => Math.min(g.max, Math.max(g.min, parseInt(it.ings?.[g.id] ?? g.qty) || 0));
      preco = p.ings.reduce((s, g) => s + g.preco * q(g), 0);
      det = p.ings.filter((g) => q(g) > 0).map((g) => `${q(g)}× ${g.nome}`);
    }
    itens.push({ nome, preco, qty, ...(det ? { det } : {}) });
  }
  const total = itens.reduce((s, i) => s + i.preco * i.qty, 0);
  try {
    const ped = await prisma.pedido.create({ data: { userId: u.id, mesa: String(n), itens, total, obs: txt(b.obs, 200), chave } });
    emitPedido('pedido:novo', ped);
    res.json({ id: ped.id });
  } catch (e) {
    if (e.code !== 'P2002') throw e; // pedido simultâneo com a mesma chave
    const again = await prisma.pedido.findFirst({ where: { userId: u.id, chave }, select: { id: true } });
    res.json({ id: again.id });
  }
});

// O cliente acompanha o(s) seu(s) pedido(s): a chave (aleatória, só existe no telemóvel dele) faz de senha.
app.get('/pedidos/estado', async (req, res) => {
  const k = 'e:' + req.ip;
  if (recent(k, 6e4).length >= 60) return bad(res, 'Demasiados pedidos seguidos. Espera um minuto.', 429);
  mark(k, 6e4);
  const chaves = String(req.query.chaves || '').split(',').map((c) => c.trim()).filter((c) => c.length >= 8 && c.length <= 64).slice(0, 5);
  if (!chaves.length) return res.json({ pedidos: [] });
  const pedidos = await prisma.pedido.findMany({ where: { chave: { in: chaves } }, select: { id: true, chave: true, mesa: true, estado: true, createdAt: true } });
  res.json({ pedidos });
});

// ---------- Painel (requer sessão) ----------
const PAG = 20;
// GET /painel → activos + últimas 36 h + produtos. GET /painel?historico=1&q=&p= → entregues, paginados.
app.get('/painel', auth, async (req, res) => {
  const uid = req.user.id;
  if (req.query.historico) {
    const q = txt(req.query.q, 20), p = Math.max(0, parseInt(req.query.p) || 0);
    const dias = estadoPlano(await prisma.user.findUnique({ where: { id: uid }, select: { plano: true, planoExpira: true } })).plano.historicoDias;
    const w = { userId: uid, estado: 'entregue', ...(dias ? { createdAt: { gte: new Date(Date.now() - dias * MS_DIA) } } : {}), ...(q ? { OR: [...(/^\d+$/.test(q) ? [{ id: Number(q) }] : []), { mesa: q }] } : {}) };
    const [pedidos, total] = await Promise.all([prisma.pedido.findMany({ where: w, orderBy: { createdAt: 'desc' }, skip: p * PAG, take: PAG }), prisma.pedido.count({ where: w })]);
    return res.json({ pedidos, total, pagina: p, porPagina: PAG });
  }
  // ?pedidos=1 (cozinha): só os pedidos, sem o menu.
  const soPedidos = !!req.query.pedidos;
  const [u, pedidos, produtos] = await Promise.all([
    soPedidos ? null : prisma.user.findUnique({ where: { id: uid } }),
    prisma.pedido.findMany({ where: { userId: uid, OR: [{ estado: { not: 'entregue' } }, { createdAt: { gte: new Date(Date.now() - 36 * 36e5) } }] }, orderBy: { createdAt: 'asc' }, take: 500 }),
    soPedidos ? [] : prisma.produto.findMany({ where: { userId: uid }, orderBy: [{ cat: 'asc' }, { nome: 'asc' }] }),
  ]);
  if (soPedidos) return res.json({ pedidos });
  const { id, plano, expirado } = estadoPlano(u), hoje = await pedidosHoje(u), [a, f] = janela(u, plano);
  const ativos = produtos.filter((p) => p.ativo).length, cats = new Set(produtos.map((p) => p.cat)).size;
  res.json({
    pedidos, produtos, config: { maxNumeros: u.maxNumeros, horario: [a, f], horarioFixo: !!plano.horario, horasMax: plano.horasMax, pausado: u.pausado },
    plano: { id, nome: plano.nome, expirado, expira: u.planoExpira, preco: plano.preco, estatisticas: plano.estatisticas, relatorios: plano.relatorios, pausa: plano.pausa, historicoDias: plano.historicoDias, ingredientes: plano.ingredientes, funcionarios: plano.funcionarios,
      uso: { pedidos: uso(hoje, plano.pedidosDia), produtos: uso(ativos, plano.produtos), categorias: uso(cats, plano.categorias) } },
  });
});

app.post('/painel/produtos', auth, async (req, res) => {
  const b = req.body || {}, nome = txt(b.nome, 60), cat = txt(b.cat, 40);
  if (!nome || !cat) return bad(res, 'Indica o nome e a categoria.');
  const eu = await prisma.user.findUnique({ where: { id: req.user.id }, select: { plano: true, planoExpira: true, produtos: { select: { cat: true, ativo: true } } } });
  const { plano } = estadoPlano(eu);
  if (plano.produtos != null && eu.produtos.filter((p) => p.ativo).length >= plano.produtos) return bad(res, `O ${plano.nome} permite até ${plano.produtos} produtos ativos. Desativa algum ou muda de plano.`, 403);
  if (plano.categorias != null && !eu.produtos.some((p) => p.cat === cat) && new Set(eu.produtos.map((p) => p.cat)).size >= plano.categorias) return bad(res, `O ${plano.nome} permite até ${plano.categorias} categorias. Usa uma existente ou muda de plano.`, 403);
  if (b.custom && plano.ingredientes != null && Array.isArray(b.ings) && b.ings.length > plano.ingredientes) return bad(res, `O ${plano.nome} permite até ${plano.ingredientes} ingredientes por produto.`, 403);
  let preco = Math.round(Number(b.preco)), ings = null;
  if (b.custom) {
    if (!Array.isArray(b.ings) || !b.ings.length || b.ings.length > 20) return bad(res, 'Adiciona pelo menos um ingrediente.');
    ings = b.ings.map((g, k) => {
      const max = Math.max(1, Math.min(10, parseInt(g.max) || 1)), min = Math.max(0, Math.min(max, parseInt(g.min) || 0));
      return { id: 'i' + k, nome: txt(g.nome, 40), preco: Math.max(0, Math.round(Number(g.preco) || 0)), qty: Math.max(min, Math.min(max, parseInt(g.qty) || 0)), min, max };
    });
    if (ings.some((g) => !g.nome)) return bad(res, 'Dá um nome a cada ingrediente.');
    preco = ings.reduce((a, g) => a + g.preco * g.qty, 0);
  } else if (!(preco >= 0)) return bad(res, 'Indica um preço válido.');
  await prisma.produto.create({ data: { userId: req.user.id, nome, cat, preco, descr: txt(b.descr, 120), custom: !!b.custom, ings: ings ?? undefined } });
  res.json({ ok: true });
});

const NEXT = { recebido: 'preparacao', novo: 'preparacao', preparacao: 'pronto', pronto: 'entregue' };
app.patch('/painel', auth, async (req, res) => {
  const b = req.body || {}, uid = req.user.id;
  if (b.kind === 'pedido') {
    const p = await prisma.pedido.findFirst({ where: { id: Number(b.id), userId: uid } });
    // Transição atómica: só avança se o estado ainda for o que o painel viu.
    if (p && NEXT[p.estado]) {
      const { count } = await prisma.pedido.updateMany({ where: { id: p.id, userId: uid, estado: p.estado }, data: { estado: NEXT[p.estado] } });
      if (count) emitPedido('pedido:estado', { ...p, estado: NEXT[p.estado], updatedAt: new Date() });
    }
  } else if (b.kind === 'produto') {
    const data = {};
    if (b.ativo === true) { // reativar também conta para o limite
      const eu = await prisma.user.findUnique({ where: { id: uid }, select: { plano: true, planoExpira: true } }), { plano } = estadoPlano(eu);
      const alvo = await prisma.produto.findFirst({ where: { id: String(b.id), userId: uid }, select: { ativo: true } });
      if (alvo && !alvo.ativo && plano.produtos != null && (await prisma.produto.count({ where: { userId: uid, ativo: true } })) >= plano.produtos) return bad(res, `O ${plano.nome} permite até ${plano.produtos} produtos ativos.`, 403);
    }
    if (typeof b.ativo === 'boolean') data.ativo = b.ativo;
    if (Number.isFinite(b.preco) && b.preco >= 0) data.preco = Math.round(b.preco);
    await prisma.produto.updateMany({ where: { id: String(b.id), userId: uid }, data });
  } else if (b.kind === 'config') {
    const n = parseInt(b.maxNumeros);
    if (!(n >= 1 && n <= 100)) return bad(res, 'Escolhe um valor entre 1 e 100.');
    await prisma.user.update({ where: { id: uid }, data: { maxNumeros: n } });
  } else if (b.kind === 'loja') { // horário e pausa, dentro do que o plano permite
    const eu = await prisma.user.findUnique({ where: { id: uid }, select: { plano: true, planoExpira: true } }), { plano } = estadoPlano(eu), data = {};
    if (b.horaAbre !== undefined || b.horaFecha !== undefined) {
      const a = parseInt(b.horaAbre), f = parseInt(b.horaFecha);
      if (plano.horario) return bad(res, `O ${plano.nome} tem horário fixo (${plano.horario[0]}h–${plano.horario[1]}h).`, 403);
      if (!(a >= 0 && f <= 24 && a < f)) return bad(res, 'Horário inválido.');
      if (f - a > plano.horasMax) return bad(res, `O ${plano.nome} permite até ${plano.horasMax} horas por dia.`, 403);
      data.horaAbre = a; data.horaFecha = f;
    }
    if (typeof b.pausado === 'boolean') { if (!plano.pausa) return bad(res, `Pausar pedidos não existe no ${plano.nome}.`, 403); data.pausado = b.pausado; }
    await prisma.user.update({ where: { id: uid }, data });
  } else if (b.kind === 'apagar') {
    await prisma.produto.deleteMany({ where: { id: String(b.id), userId: uid } });
  } else return bad(res, 'Pedido inválido.');
  res.json({ ok: true });
});

// ---------- Administração (activação manual de planos até haver pagamentos) ----------
// POST /admin/plano  { email, plano, meses }  com o cabeçalho x-admin-key = ADMIN_KEY
app.post('/admin/plano', async (req, res) => {
  if (!process.env.ADMIN_KEY || req.headers['x-admin-key'] !== process.env.ADMIN_KEY) return bad(res, 'Sem permissão.', 403);
  const b = req.body || {}, email = txt(b.email, 120).toLowerCase(), plano = String(b.plano);
  if (!PLANOS[plano]) return bad(res, 'Plano inexistente.');
  const u = await prisma.user.findUnique({ where: { email } });
  if (!u) return bad(res, 'Utilizador não encontrado.', 404);
  const meses = Math.min(24, Math.max(1, parseInt(b.meses) || 1));
  const base = u.planoExpira && u.planoExpira > new Date() && u.plano === plano ? u.planoExpira : new Date(); // renovar soma ao tempo que resta
  const planoExpira = plano === 'free' ? null : new Date(base.getTime() + meses * 30 * MS_DIA);
  await prisma.user.update({ where: { id: u.id }, data: { plano, planoExpira } });
  res.json({ ok: true, plano, planoExpira });
});

app.use((err, _req, res, _next) => { console.error(err); bad(res, 'Erro interno.', 500); });
server.listen(process.env.PORT || 4000, () => console.log('doI backend pronto (com doI Live)'));
