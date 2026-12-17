import http from 'node:http';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import express from 'express';
import { Server } from 'socket.io';
import cors from 'cors';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { PrismaClient } from '@prisma/client';
import { MENUS, menuParaPlano } from './menus.js';
import { rotasAdmin } from './admin.js';
import { montarIngs, montarItem, produtoPublico } from './visual.js';
import { gerarCodigo } from './codigo.js';
import { PLANOS, estadoPlano, inicioDoDia, horaLocal, janela, partes, MS_DIA } from './plans.js';

const ADMIN_HTML = readFileSync(new URL('./admin.html', import.meta.url), 'utf8');

const prisma = new PrismaClient();
const MAX_RESTAURANTES = parseInt(process.env.MAX_RESTAURANTES) || 200; // limite de contas nesta fase
const PAGAMENTO_NUMERO = process.env.PAGAMENTO_NUMERO || '846761897';   // número para onde se paga
const CONTACTO = (process.env.CONTACTO_WHATSAPP || '258846761897').replace(/\D/g, ''); // suporte (confirmação de pagamento)
const suspensos = new Set(); // contas suspensas pelo admin (em memória; carregadas no arranque)
prisma.user.findMany({ where: { suspenso: true }, select: { id: true } }).then((l) => l.forEach((u) => suspensos.add(u.id))).catch(() => {});
const app = express();
const secret = process.env.JWT_SECRET || (process.env.NODE_ENV === 'production' ? null : 'dev-only');
if (!secret) throw new Error('JWT_SECRET em falta');

const origins = (process.env.CORS_ORIGIN || 'http://localhost:3000,https://doi.doimz.workers.dev').split(',').map((s) => s.trim().replace(/\/$/, '')).filter(Boolean);
app.set('trust proxy', 1);
app.use(cors({ origin: origins }));
app.use(express.json({ limit: '50kb' }));
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'Strict-Transport-Security': 'max-age=15552000', 'Cache-Control': 'no-store' });
  const t = Date.now();
  res.on('finish', () => { if (req.path !== '/health') console.log(JSON.stringify({ t: new Date().toISOString(), m: req.method, p: req.path, s: res.statusCode, ms: Date.now() - t })); });
  next();
});

// Campos públicos de um produto (nunca carregar a foto em listas). foto = versão (timestamp) para cache do browser.
const PUB = { id: true, nome: true, cat: true, preco: true, descr: true, ativo: true, custom: true, ings: true, pos: true, fotoAt: true };
const pub = ({ fotoAt, ...p }) => ({ ...produtoPublico(p), foto: fotoAt ? fotoAt.getTime() : null });
const txt = (v, n) => String(v || '').trim().slice(0, n);
const bad = (res, erro, status = 400) => res.status(status).json({ erro });
const sign = (u, role = 'dono') => jwt.sign({ id: u.id, nome: u.nome, restaurante: u.restaurante, tipo: u.tipo, role }, secret, { expiresIn: role === 'cozinha' ? '12h' : '7d' });
// Conta de administração definida por variáveis de ambiente (não existe na base de dados).
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || '').trim().toLowerCase(), ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const sha = (v) => crypto.createHash('sha256').update(String(v)).digest();
const igual = (a, b) => crypto.timingSafeEqual(sha(a), sha(b)); // comparação em tempo constante
const temAdmin = !!(ADMIN_EMAIL && ADMIN_PASSWORD.length >= 8); // mínimo 8 caracteres, como nas contas dos restaurantes
if (!!ADMIN_EMAIL !== !!ADMIN_PASSWORD) console.warn('Aviso: define ADMIN_EMAIL e ADMIN_PASSWORD em conjunto; a conta de administração está desativada.');
if (ADMIN_EMAIL && ADMIN_PASSWORD && ADMIN_PASSWORD.length < 8) console.warn('Aviso: ADMIN_PASSWORD tem menos de 8 caracteres. A conta de administração fica desativada.');
const auth = (req, res, next) => {
  try { req.user = jwt.verify((req.headers.authorization || '').replace(/^Bearer /, ''), secret); }
  catch { return bad(res, 'Sem sessão.', 401); }
  if (suspensos.has(req.user.id)) return bad(res, 'Conta suspensa. Fala com o suporte.', 403);
  // O administrador só usa /admin e /auth/me; nunca as rotas de um restaurante.
  if (req.user.role === 'admin' && !req.path.startsWith('/admin') && req.path !== '/auth/me') return bad(res, 'Sem permissão.', 403);
  next();
};
// Tokens antigos não têm role: contam como dono. A cozinha só vê e avança pedidos.
const soDono = (req, res, next) => (req.user.role === 'cozinha' || req.user.role === 'admin' ? bad(res, 'Sem permissão.', 403) : next());
// Limite simples em memória (suficiente para uma instância)
const hits = new Map();
const recent = (k, ms) => (hits.get(k) || []).filter((t) => Date.now() - t < ms);
const mark = (k, ms) => hits.set(k, [...recent(k, ms), Date.now()]);
// Limpeza horária: o Map não cresce sem fim.
setInterval(() => { const now = Date.now(); for (const [k, v] of hits) { const f = v.filter((t) => now - t < 864e5); if (f.length) hits.set(k, f); else hits.delete(k); } }, 36e5).unref();

// ---------- Planos e limites (sempre validados aqui, nunca só no ecrã) ----------
const pedidosHoje = (u) => prisma.pedido.count({ where: { userId: u.id, createdAt: { gte: inicioDoDia(u.tz) }, estado: { not: 'cancelado' } } });
// Devolve o motivo pelo qual a loja não aceita pedidos agora, ou null se aceita.
async function motivoFechada(u) {
  const { plano, expirado } = estadoPlano(u);
  if (u.suspenso) return 'Este restaurante está temporariamente indisponível.';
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
  if ((temAdmin && email === ADMIN_EMAIL) || (await prisma.user.findUnique({ where: { email } }))) return bad(res, 'Já existe uma conta com este email. Entra em vez de criar.', 409);
  const cheio = 'Atingimos o limite de restaurantes nesta fase. Fala com o suporte para entrares na lista de espera.';
  if ((await prisma.user.count()) >= MAX_RESTAURANTES) return bad(res, cheio, 403);
  mark('r:' + req.ip, 864e5);
  const u = await prisma.user.create({
    data: {
      nome, email, restaurante, tipo, hash: await bcrypt.hash(senha, 10),
      produtos: { create: menuParaPlano(MENUS[tipo], PLANOS.free).map((p, i) => ({ pos: i, nome: p.nome, cat: p.cat, preco: p.preco, descr: p.desc, custom: !!p.custom, ings: p.ings ?? undefined })) },
    },
  });
  if ((await prisma.user.count()) > MAX_RESTAURANTES) { await prisma.user.delete({ where: { id: u.id } }); return bad(res, cheio, 403); } // criações em simultâneo
  res.json({ token: sign(u) });
});

// Quantas vagas restam (a página de registo avisa quando esgotam).
app.get('/vagas', async (_req, res) => { const n = await prisma.user.count(); res.json({ max: MAX_RESTAURANTES, livres: Math.max(0, MAX_RESTAURANTES - n) }); });

app.post('/auth/login', async (req, res) => {
  const email = txt(req.body?.email, 120).toLowerCase(), k = 'l:' + email;
  if (recent(k, 6e5).length >= 5) return bad(res, 'Demasiadas tentativas. Espera alguns minutos e tenta de novo.', 429);
  if (temAdmin && email === ADMIN_EMAIL) { // administrador: credenciais das variáveis de ambiente
    if (!igual(req.body?.senha || '', ADMIN_PASSWORD)) { mark(k, 6e5); return bad(res, 'Email ou palavra-passe incorretos.', 401); }
    return res.json({ admin: true, token: jwt.sign({ id: 'admin', nome: 'Administrador', email, role: 'admin' }, secret, { expiresIn: '12h' }) });
  }
  const u = await prisma.user.findUnique({ where: { email } });
  if (!u || !(await bcrypt.compare(String(req.body?.senha || ''), u.hash))) { mark(k, 6e5); return bad(res, 'Email ou palavra-passe incorretos.', 401); }
  if (u.suspenso) return bad(res, 'Conta suspensa. Fala com o suporte.', 403);
  res.json({ token: sign(u) });
});

// Login da cozinha: email do restaurante + PIN definido pelo dono (planos pagos).
app.post('/auth/cozinha', async (req, res) => {
  const email = txt(req.body?.email, 120).toLowerCase(), k = 'k:' + email;
  if (recent(k, 6e5).length >= 5) return bad(res, 'Demasiadas tentativas. Espera alguns minutos e tenta de novo.', 429);
  const u = await prisma.user.findUnique({ where: { email } });
  if (!u || !u.pinCozinha || !(await bcrypt.compare(String(req.body?.pin || ''), u.pinCozinha))) { mark(k, 6e5); return bad(res, 'Email ou PIN incorretos.', 401); }
  if (u.suspenso) return bad(res, 'Conta suspensa. Fala com o suporte.', 403);
  if (!estadoPlano(u).plano.cozinha) return bad(res, 'O plano deste restaurante não inclui acesso da cozinha.', 403);
  res.json({ token: sign(u, 'cozinha') });
});

// Fonte única para a página de preços: só mostra o que o sistema realmente cumpre.
app.get('/planos', (_, res) => res.json({
  contacto: CONTACTO,
  pagamento: { numero: PAGAMENTO_NUMERO, instrucoes: `Paga para o número ${PAGAMENTO_NUMERO} e envia a confirmação ao suporte. Ativamos o plano depois de confirmarmos o pagamento.` },
  planos: Object.entries(PLANOS).filter(([, p]) => p.visivel !== false).map(([id, p]) => ({ id, nome: p.nome, preco: p.preco, periodo: p.periodo || 1, marca: p.marca, pedidosDia: p.pedidosDia, produtos: p.produtos, categorias: p.categorias, ingredientes: p.ingredientes, historicoDias: p.historicoDias, horario: p.horario, horasMax: p.horasMax, pausa: p.pausa, estatisticas: p.estatisticas, cozinha: p.cozinha, exportar: p.relatorios })),
}));

app.get('/auth/me', auth, async (req, res) => {
  if (req.user.role === 'admin') return res.json({ id: 'admin', nome: 'Administrador', email: req.user.email, restaurante: 'Administração', role: 'admin' });
  const u = await prisma.user.findUnique({ where: { id: req.user.id }, select: { id: true, nome: true, email: true, restaurante: true, tipo: true, tz: true } });
  if (!u) return bad(res, 'Sem sessão.', 401);
  res.json({ ...u, role: req.user.role || 'dono' });
});

app.post('/auth/perfil', auth, soDono, async (req, res) => {
  const nome = String(req.body?.nome || '').trim().slice(0, 60);
  const restaurante = String(req.body?.restaurante || '').trim().slice(0, 60);
  if (nome.length < 2 || restaurante.length < 2) return bad(res, 'Indica o teu nome e o do restaurante.');
  await prisma.user.update({ where: { id: req.user.id }, data: { nome, restaurante } });
  res.json({ ok: true });
});

app.post('/auth/senha', auth, soDono, async (req, res) => {
  const k = 's:' + req.user.id;
  if (recent(k, 6e5).length >= 5) return bad(res, 'Demasiadas tentativas. Espera alguns minutos.', 429);
  const nova = String(req.body?.nova || '');
  if (nova.length < 8) return bad(res, 'A palavra-passe nova precisa de pelo menos 8 caracteres.');
  const u = await prisma.user.findUnique({ where: { id: req.user.id } });
  if (!u || !(await bcrypt.compare(String(req.body?.atual || ''), u.hash))) { mark(k, 6e5); return bad(res, 'A palavra-passe atual está incorreta.', 403); }
  await prisma.user.update({ where: { id: u.id }, data: { hash: await bcrypt.hash(nova, 10) } });
  res.json({ ok: true });
});

// ---------- Público: cardápio e pedidos ----------
// Produtos desativados também vão (ativo:false): o ecrã mostra-os como «Indisponível» e não deixa pedi-los.
// numeros.ocupados = números com pedido activo nas últimas 12 h (a cinzento no seletor do cliente).
app.get('/cardapio/:id', async (req, res) => {
  const u = await prisma.user.findUnique({ where: { id: req.params.id }, include: { produtos: { orderBy: [{ pos: 'asc' }, { cat: 'asc' }, { nome: 'asc' }], select: PUB } } });
  if (!u) return bad(res, 'Restaurante não encontrado.', 404);
  const ocup = await prisma.pedido.findMany({ where: { userId: u.id, estado: { notIn: ['entregue', 'cancelado'] }, createdAt: { gte: new Date(Date.now() - 12 * 36e5) } }, select: { mesa: true }, distinct: ['mesa'] });
  const { plano, expirado } = estadoPlano(u);
  // Logótipo e capa aparecem em todos os planos; tema e descrição só nos que os incluem.
  const premium = plano.marca && !expirado, m = u.marca || {};
  res.json({ loja: { fechada: await motivoFechada(u) }, r: { id: u.id, restaurante: u.restaurante, marca: { logo: m.logo ?? null, capa: m.capa ?? null, ...(premium ? { tema: m.tema, descricao: m.descricao } : {}) } }, numeros: { max: u.maxNumeros, ocupados: ocup.map((o) => Number(o.mesa)).filter(Boolean) }, produtos: u.produtos.map((p) => { const { ings, estilo } = produtoPublico(p); return { id: p.id, nome: p.nome, cat: p.cat, preco: p.preco, desc: p.descr, custom: p.custom, ativo: p.ativo, ings, estilo, foto: p.fotoAt ? p.fotoAt.getTime() : null }; }) });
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
  const u = await prisma.user.findUnique({ where: { id: String(b.restauranteId) }, include: { produtos: { select: { id: true, nome: true, preco: true, ativo: true, custom: true, ings: true } } } });
  if (!u) return bad(res, 'Restaurante não encontrado.', 404);
  // Proteção contra duplicados: a mesma chave devolve sempre o mesmo pedido.
  const dup = await prisma.pedido.findFirst({ where: { userId: u.id, chave }, select: { id: true, num: true } });
  if (dup) return res.json({ id: dup.id, num: dup.num });
  const fechada = await motivoFechada(u);
  if (fechada) return bad(res, fechada, 403);
  const n = parseInt(b.mesa);
  if (!(n >= 1 && n <= u.maxNumeros)) return bad(res, 'Escolhe o teu número.');

  const itens = [];
  for (const it of b.itens) {
    const p = u.produtos.find((x) => x.id === it.produtoId && x.ativo);
    if (!p) return bad(res, 'Produto indisponível.');
    itens.push(montarItem(p, it));
  }
  const total = itens.reduce((s, i) => s + i.preco * i.qty, 0);
  try {
    // Número sequencial por restaurante (num); o id continua global e interno.
    const ped = await prisma.$transaction(async (tx) => {
      const { seq } = await tx.user.update({ where: { id: u.id }, data: { seq: { increment: 1 } }, select: { seq: true } });
      return tx.pedido.create({ data: { userId: u.id, mesa: String(n), itens, total, obs: txt(b.obs, 200), chave, num: seq } });
    });
    emitPedido('pedido:novo', ped);
    res.json({ id: ped.id, num: ped.num });
  } catch (e) {
    if (e.code !== 'P2002') throw e; // pedido simultâneo com a mesma chave
    const again = await prisma.pedido.findFirst({ where: { userId: u.id, chave }, select: { id: true, num: true } });
    res.json({ id: again.id, num: again.num });
  }
});

// O cliente acompanha o(s) seu(s) pedido(s): a chave (aleatória, só existe no telemóvel dele) faz de senha.
app.get('/pedidos/estado', async (req, res) => {
  const k = 'e:' + req.ip;
  if (recent(k, 6e4).length >= 60) return bad(res, 'Demasiados pedidos seguidos. Espera um minuto.', 429);
  mark(k, 6e4);
  const chaves = String(req.query.chaves || '').split(',').map((c) => c.trim()).filter((c) => c.length >= 8 && c.length <= 64).slice(0, 5);
  if (!chaves.length) return res.json({ pedidos: [] });
  const pedidos = await prisma.pedido.findMany({ where: { chave: { in: chaves } }, select: { id: true, num: true, chave: true, mesa: true, estado: true, createdAt: true, updatedAt: true } });
  res.json({ pedidos });
});

// O cliente cancela o seu pedido enquanto o restaurante ainda não começou a preparar.
app.post('/pedidos/cancelar', async (req, res) => {
  const k = 'c:' + req.ip;
  if (recent(k, 6e4).length >= 20) return bad(res, 'Demasiados pedidos seguidos. Espera um minuto.', 429);
  mark(k, 6e4);
  const chave = txt(req.body?.chave, 64);
  if (chave.length < 8) return bad(res, 'Pedido inválido.');
  const p = await prisma.pedido.findFirst({ where: { chave } });
  if (!p) return bad(res, 'Pedido não encontrado.', 404);
  const { count } = await prisma.pedido.updateMany({ where: { id: p.id, estado: { in: ['recebido', 'novo'] } }, data: { estado: 'cancelado' } });
  if (!count) return bad(res, 'O restaurante já começou a preparar este pedido.', 409);
  emitPedido('pedido:estado', { ...p, estado: 'cancelado', updatedAt: new Date() });
  res.json({ ok: true });
});

// ---------- Painel (requer sessão) ----------
const PAG = 20;
// GET /painel → activos + últimas 36 h + produtos. GET /painel?historico=1&q=&p= → entregues, paginados.
app.get('/painel', auth, async (req, res) => {
  const uid = req.user.id;
  if (req.user.role === 'cozinha' && (!req.query.pedidos || req.query.historico)) return bad(res, 'Sem permissão.', 403);
  if (req.query.historico) {
    const q = txt(req.query.q, 20), p = Math.max(0, parseInt(req.query.p) || 0);
    const dias = estadoPlano(await prisma.user.findUnique({ where: { id: uid }, select: { plano: true, planoExpira: true } })).plano.historicoDias;
    const w = { userId: uid, estado: { in: ['entregue', 'cancelado'] }, ...(dias ? { createdAt: { gte: new Date(Date.now() - dias * MS_DIA) } } : {}), ...(q ? { OR: [...(/^\d{1,9}$/.test(q) ? [{ num: Number(q) }, { id: Number(q), num: null }] : []), { mesa: q }] } : {}) };
    const [pedidos, total] = await Promise.all([prisma.pedido.findMany({ where: w, orderBy: { createdAt: 'desc' }, skip: p * PAG, take: PAG }), prisma.pedido.count({ where: w })]);
    return res.json({ pedidos, total, pagina: p, porPagina: PAG });
  }
  // ?pedidos=1 (cozinha): só os pedidos, sem o menu.
  const soPedidos = !!req.query.pedidos;
  const [u, pedidos, produtos] = await Promise.all([
    soPedidos ? null : prisma.user.findUnique({ where: { id: uid } }),
    prisma.pedido.findMany({ where: { userId: uid, OR: [{ estado: { notIn: ['entregue', 'cancelado'] } }, { createdAt: { gte: new Date(Date.now() - 36 * 36e5) } }] }, orderBy: { createdAt: 'asc' }, take: 500 }),
    soPedidos ? [] : prisma.produto.findMany({ where: { userId: uid }, orderBy: [{ pos: 'asc' }, { cat: 'asc' }, { nome: 'asc' }], select: PUB }),
  ]);
  if (soPedidos) return res.json({ pedidos });
  const { id, plano, expirado } = estadoPlano(u), hoje = await pedidosHoje(u), [a, f] = janela(u, plano), sol = await prisma.solicitacao.findFirst({ where: { userId: uid, estado: 'pendente' }, select: { plano: true, meses: true, referencia: true, createdAt: true } });
  const ativos = produtos.filter((p) => p.ativo).length, cats = new Set(produtos.map((p) => p.cat)).size;
  const doDia = await prisma.pedido.findMany({ where: { userId: uid, createdAt: { gte: inicioDoDia(u.tz) }, estado: { not: 'cancelado' } }, select: { total: true, mesa: true } });
  res.json({
    dia: { receita: doDia.reduce((t, p) => t + p.total, 0), clientes: new Set(doDia.map((p) => p.mesa)).size },
    loja: { fechada: await motivoFechada(u) }, // o início do painel mostra o estado real da loja
    pedidos, produtos: produtos.map(pub), config: { logo: u.marca?.logo ?? null, maxNumeros: u.maxNumeros, horario: [a, f], horarioFixo: !!plano.horario, horasMax: plano.horasMax, pausado: u.pausado, tz: u.tz, inicioHoje: inicioDoDia(u.tz), restaurante: u.restaurante, pinCozinha: !!u.pinCozinha, solicitacao: sol },
    plano: { id, nome: plano.nome, expirado, expira: u.planoExpira, preco: plano.preco, estatisticas: plano.estatisticas, relatorios: plano.relatorios, pausa: plano.pausa, cozinha: plano.cozinha, historicoDias: plano.historicoDias, ingredientes: plano.ingredientes, funcionarios: plano.funcionarios,
      uso: { pedidos: uso(hoje, plano.pedidosDia), produtos: uso(ativos, plano.produtos), categorias: uso(cats, plano.categorias) } },
  });
});

app.post('/painel/produtos', auth, soDono, async (req, res) => {
  const b = req.body || {}, nome = txt(b.nome, 60), cat = txt(b.cat, 40);
  if (!nome || !cat) return bad(res, 'Indica o nome e a categoria.');
  const eu = await prisma.user.findUnique({ where: { id: req.user.id }, select: { plano: true, planoExpira: true, produtos: { select: { cat: true, ativo: true, pos: true } } } });
  const { plano } = estadoPlano(eu);
  if (plano.produtos != null && eu.produtos.filter((p) => p.ativo).length >= plano.produtos) return bad(res, `O ${plano.nome} permite até ${plano.produtos} produtos ativos. Desativa algum ou muda de plano.`, 403);
  if (plano.categorias != null && !eu.produtos.some((p) => p.cat === cat) && new Set(eu.produtos.map((p) => p.cat)).size >= plano.categorias) return bad(res, `O ${plano.nome} permite até ${plano.categorias} categorias. Usa uma existente ou muda de plano.`, 403);
  if (b.custom && plano.ingredientes != null && Array.isArray(b.ings) && b.ings.length > plano.ingredientes) return bad(res, `O ${plano.nome} permite até ${plano.ingredientes} ingredientes por produto.`, 403);
  let preco = Math.round(Number(b.preco)), ings = null;
  if (b.custom) {
    const m = montarIngs(b.ings);
    if (m.erro) return bad(res, m.erro);
    ings = m.ings; preco = m.preco;
  } else if (!(preco >= 0)) return bad(res, 'Indica um preço válido.');
  const novo = await prisma.produto.create({ data: { userId: req.user.id, pos: eu.produtos.reduce((m, p) => Math.max(m, p.pos), -1) + 1, nome, cat, preco, descr: txt(b.descr, 120), custom: !!b.custom, ings: ings ?? undefined } });
  res.json({ ok: true, id: novo.id });
});

// ---------- Fotos dos produtos (guardadas na base de dados; o ecrã reduz a imagem antes de enviar) ----------
const tipoImagem = (b) => (b[0] === 0xff && b[1] === 0xd8 ? 'image/jpeg' : b.subarray(1, 4).toString() === 'PNG' ? 'image/png' : b.subarray(0, 4).toString() === 'RIFF' && b.subarray(8, 12).toString() === 'WEBP' ? 'image/webp' : null);
// O tipo real vem sempre dos primeiros bytes (tipoImagem), por isso aceitamos também octet-stream: alguns browsers enviam um Blob sem tipo.
const TIPOS_IMG = ['image/jpeg', 'image/png', 'image/webp', 'application/octet-stream'];
const LIMITE_IMG = '400kb'; // o ecrã reduz para ≤ 250 kb; a folga evita recusar fotos no limite
app.put('/painel/produtos/:id/foto', auth, soDono, express.raw({ type: TIPOS_IMG, limit: LIMITE_IMG }), async (req, res) => {
  const b = req.body, mime = Buffer.isBuffer(b) && b.length > 12 ? tipoImagem(b) : null;
  if (!mime) return bad(res, 'Imagem inválida. Usa JPG, PNG ou WebP.');
  const r = await prisma.produto.updateMany({ where: { id: req.params.id, userId: req.user.id }, data: { foto: b, fotoMime: mime, fotoAt: new Date() } });
  if (!r.count) return bad(res, 'Produto não encontrado.', 404);
  res.json({ ok: true });
});
app.delete('/painel/produtos/:id/foto', auth, soDono, async (req, res) => {
  const r = await prisma.produto.updateMany({ where: { id: req.params.id, userId: req.user.id }, data: { foto: null, fotoMime: null, fotoAt: null } });
  if (!r.count) return bad(res, 'Produto não encontrado.', 404);
  res.json({ ok: true });
});
app.get('/fotos/:id', async (req, res) => {
  const p = await prisma.produto.findUnique({ where: { id: req.params.id }, select: { foto: true, fotoMime: true } });
  if (!p?.foto) return res.status(404).end();
  res.set({ 'Content-Type': p.fotoMime, 'Cache-Control': 'public, max-age=31536000, immutable', 'Cross-Origin-Resource-Policy': 'cross-origin' }).send(Buffer.from(p.foto));
});

// Identidade do cardápio. Logótipo e capa existem em todos os planos; tema e descrição só nos planos com `marca` (Pro e Anual).
app.get('/marca/:id/:tipo', async (req, res) => {
  if (!['logo', 'capa'].includes(req.params.tipo)) return res.sendStatus(404);
  const i = await prisma.imagem.findUnique({ where: { userId_tipo: { userId: req.params.id, tipo: req.params.tipo } } });
  if (!i) return res.sendStatus(404);
  res.set({ 'Content-Type': i.mime, 'Cache-Control': 'public, max-age=31536000, immutable', 'Cross-Origin-Resource-Policy': 'cross-origin' }).send(Buffer.from(i.dados));
});
const podeMarca = async (id) => { const u = await prisma.user.findUnique({ where: { id } }); if (!u) return { u: null, ok: false }; const e = estadoPlano(u); return { u, ok: !!e.plano.marca && !e.expirado }; };
const TEMAS = ['verde', 'preto', 'madeira', 'claro', 'vermelho', 'amarelo'];
// `pode` = pode mudar tema e descrição (premium). Logótipo e capa não dependem do plano.
app.get('/painel/marca', auth, soDono, async (req, res) => { const { u, ok } = await podeMarca(req.user.id); if (!u) return bad(res, 'Sem sessão.', 401); res.json({ id: u.id, marca: u.marca || {}, pode: ok }); });
app.put('/painel/marca/:tipo', auth, soDono, express.raw({ type: TIPOS_IMG, limit: LIMITE_IMG }), async (req, res) => {
  const { u, ok } = await podeMarca(req.user.id), tipo = req.params.tipo;
  if (!u) return bad(res, 'Sem sessão.', 401);
  const marca = { ...(u.marca || {}) };
  if (tipo === 'logo' || tipo === 'capa') {
    const b = req.body, mime = Buffer.isBuffer(b) && b.length > 12 ? tipoImagem(b) : null;
    if (!mime) return bad(res, 'Imagem inválida. Usa JPG, PNG ou WebP.');
    const img = { dados: b, mime };
    await prisma.imagem.upsert({ where: { userId_tipo: { userId: u.id, tipo } }, create: { userId: u.id, tipo, ...img }, update: img });
    marca[tipo] = Date.now();
  } else if (tipo === 'descricao' || tipo === 'tema') {
    if (!ok) return bad(res, 'O tema e a descrição do cardápio estão disponíveis a partir do plano Pro.', 403);
    if (tipo === 'descricao') marca.descricao = String(req.body?.descricao || '').trim().slice(0, 160);
    else marca.tema = TEMAS.includes(req.body?.tema) ? req.body.tema : 'verde';
  } else return bad(res, 'Pedido inválido.');
  await prisma.user.update({ where: { id: u.id }, data: { marca } });
  res.json({ marca });
});
app.delete('/painel/marca/:tipo', auth, soDono, async (req, res) => {
  const tipo = req.params.tipo;
  if (tipo !== 'logo' && tipo !== 'capa') return bad(res, 'Pedido inválido.');
  const u = await prisma.user.findUnique({ where: { id: req.user.id }, select: { id: true, marca: true } });
  if (!u) return bad(res, 'Sem sessão.', 401);
  await prisma.imagem.deleteMany({ where: { userId: u.id, tipo } });
  const { [tipo]: _, ...marca } = u.marca || {};
  await prisma.user.update({ where: { id: u.id }, data: { marca } });
  res.json({ marca });
});

// «Já paguei»: o restaurante avisa a doI de que pagou; o admin confere e ativa. Um pedido pendente de cada vez.
// Devolve o código XXX-XXX que o dono envia por WhatsApp com o comprovativo.
app.post('/painel/plano/solicitar', auth, soDono, async (req, res) => {
  const b = req.body || {}, plano = String(b.plano), p = PLANOS[plano];
  if (!p || p.visivel === false || !(p.preco > 0)) return bad(res, 'Escolhe um plano pago.');
  if (await prisma.solicitacao.findFirst({ where: { userId: req.user.id, estado: 'pendente' } })) return bad(res, 'Já tens um pedido de ativação pendente. Aguarda a confirmação do suporte.', 409);
  const meses = p.periodo ? 1 : Math.min(12, Math.max(1, parseInt(b.meses) || 1));
  // Código de identificação XXX-XXX (sem 0/O e 1/I, para ditar sem erros). O admin pesquisa por ele.
  let codigo;
  do { codigo = gerarCodigo(); }
  while (await prisma.solicitacao.findFirst({ where: { referencia: codigo }, select: { id: true } }));
  await prisma.solicitacao.create({ data: { userId: req.user.id, plano, meses, referencia: codigo } });
  res.json({ ok: true, codigo });
});

const NEXT = { recebido: 'preparacao', novo: 'preparacao', preparacao: 'pronto', pronto: 'entregue' };
app.patch('/painel', auth, async (req, res) => {
  const b = req.body || {}, uid = req.user.id;
  if (req.user.role === 'cozinha' && b.kind !== 'pedido') return bad(res, 'Sem permissão.', 403);
  if (b.kind === 'pedido') {
    const p = await prisma.pedido.findFirst({ where: { id: Number(b.id), userId: uid } });
    if (!p) return bad(res, 'Pedido não encontrado.', 404);
    // b.de = estado que o ecrã mostrava: evita que um toque duplo salte uma etapa.
    if (b.de !== undefined && b.de !== p.estado) return bad(res, 'O pedido mudou entretanto. Atualiza o ecrã.', 409);
    // b.estado === 'cancelado' rejeita/cancela; caso contrário avança um passo.
    const novo = b.estado === 'cancelado' ? (['entregue', 'cancelado'].includes(p.estado) ? null : 'cancelado') : NEXT[p.estado];
    if (!novo) return bad(res, 'Este pedido já não pode mudar de estado.', 409);
    // Transição atómica: só avança se o estado ainda for o que o painel viu.
    const { count } = await prisma.pedido.updateMany({ where: { id: p.id, userId: uid, estado: p.estado }, data: { estado: novo } });
    if (!count) return bad(res, 'O pedido mudou entretanto. Atualiza o ecrã.', 409);
    emitPedido('pedido:estado', { ...p, estado: novo, updatedAt: new Date() });
  } else if (b.kind === 'produto') {
    const data = {};
    if (b.ativo === true) { // reativar também conta para o limite
      const eu = await prisma.user.findUnique({ where: { id: uid }, select: { plano: true, planoExpira: true } }), { plano } = estadoPlano(eu);
      const alvo = await prisma.produto.findFirst({ where: { id: String(b.id), userId: uid }, select: { ativo: true } });
      if (alvo && !alvo.ativo && plano.produtos != null && (await prisma.produto.count({ where: { userId: uid, ativo: true } })) >= plano.produtos) return bad(res, `O ${plano.nome} permite até ${plano.produtos} produtos ativos.`, 403);
    }
    if (typeof b.ativo === 'boolean') data.ativo = b.ativo;
    if (Number.isFinite(b.preco) && b.preco >= 0) data.preco = Math.round(b.preco);
    const r = await prisma.produto.updateMany({ where: { id: String(b.id), userId: uid }, data });
    if (!r.count) return bad(res, 'Produto não encontrado.', 404);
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
    const r = await prisma.produto.deleteMany({ where: { id: String(b.id), userId: uid } });
    if (!r.count) return bad(res, 'Produto não encontrado.', 404);
  } else if (b.kind === 'editar') { // nome, categoria, descrição, preço (simples) ou ingredientes (personalizado)
    const alvo = await prisma.produto.findFirst({ where: { id: String(b.id), userId: uid }, select: { id: true, cat: true, custom: true } });
    if (!alvo) return bad(res, 'Produto não encontrado.', 404);
    const eu = await prisma.user.findUnique({ where: { id: uid }, select: { plano: true, planoExpira: true, produtos: { select: { id: true, cat: true } } } }), { plano } = estadoPlano(eu), data = {};
    if (b.nome !== undefined) { data.nome = txt(b.nome, 60); if (!data.nome) return bad(res, 'Indica o nome.'); }
    if (b.cat !== undefined) {
      const cat = txt(b.cat, 40); if (!cat) return bad(res, 'Indica a categoria.');
      const outras = new Set(eu.produtos.filter((p) => p.id !== alvo.id).map((p) => p.cat));
      if (plano.categorias != null && !outras.has(cat) && outras.size >= plano.categorias) return bad(res, `O ${plano.nome} permite até ${plano.categorias} categorias. Usa uma existente ou muda de plano.`, 403);
      data.cat = cat;
    }
    if (b.descr !== undefined) data.descr = txt(b.descr, 120);
    if (alvo.custom && b.ings !== undefined) {
      if (plano.ingredientes != null && Array.isArray(b.ings) && b.ings.length > plano.ingredientes) return bad(res, `O ${plano.nome} permite até ${plano.ingredientes} ingredientes por produto.`, 403);
      const m = montarIngs(b.ings); if (m.erro) return bad(res, m.erro);
      data.ings = m.ings; data.preco = m.preco;
    } else if (!alvo.custom && b.preco !== undefined) {
      const pr = Math.round(Number(b.preco)); if (!(pr >= 0)) return bad(res, 'Indica um preço válido.');
      data.preco = pr;
    }
    if (!Object.keys(data).length) return bad(res, 'Nada para alterar.');
    await prisma.produto.update({ where: { id: alvo.id }, data });
  } else if (b.kind === 'cozinha') { // PIN de acesso da cozinha; vazio remove o acesso
    const eu = await prisma.user.findUnique({ where: { id: uid }, select: { plano: true, planoExpira: true } }), { plano } = estadoPlano(eu), pin = String(b.pin ?? '');
    if (!pin) { await prisma.user.update({ where: { id: uid }, data: { pinCozinha: null } }); return res.json({ ok: true }); }
    if (!plano.cozinha) return bad(res, `O ${plano.nome} não inclui acesso da cozinha.`, 403);
    if (!/^\d{4,8}$/.test(pin)) return bad(res, 'O PIN deve ter de 4 a 8 números.');
    await prisma.user.update({ where: { id: uid }, data: { pinCozinha: await bcrypt.hash(pin, 10) } });
  } else if (b.kind === 'restaurante') { // dados do restaurante: nome e fuso horário
    const data = {};
    if (b.restaurante !== undefined) { data.restaurante = txt(b.restaurante, 60); if (!data.restaurante) return bad(res, 'Indica o nome do restaurante.'); }
    if (b.tz !== undefined) { try { new Intl.DateTimeFormat('en-GB', { timeZone: String(b.tz) }); } catch { return bad(res, 'Fuso horário inválido.'); } data.tz = String(b.tz); }
    if (!Object.keys(data).length) return bad(res, 'Nada para alterar.');
    await prisma.user.update({ where: { id: uid }, data });
  } else return bad(res, 'Pedido inválido.');
  res.json({ ok: true });
});

// ---------- Estatísticas reais (calculadas no servidor, no fuso do restaurante) ----------
// GET /painel/estatisticas?dias=7[&formato=csv]. 'basicas': por dia. 'completas'/'avancadas': + por hora e produtos mais pedidos.
app.get('/painel/estatisticas', auth, soDono, async (req, res) => {
  const u = await prisma.user.findUnique({ where: { id: req.user.id } });
  const { plano } = estadoPlano(u);
  if (plano.estatisticas === 'nao') return bad(res, `O ${plano.nome} não inclui estatísticas.`, 403);
  const dias = Math.min(plano.historicoDias ?? 90, Math.max(1, parseInt(req.query.dias) || 7));
  const desde = new Date(inicioDoDia(u.tz).getTime() - (dias - 1) * MS_DIA);
  const rows = await prisma.pedido.findMany({ where: { userId: u.id, estado: { not: 'cancelado' }, createdAt: { gte: desde } }, select: { createdAt: true, total: true, itens: true }, take: 20000 });
  const chave = (d) => { const o = partes(d, u.tz); return `${o.year}-${String(o.month).padStart(2, '0')}-${String(o.day).padStart(2, '0')}`; };
  const porDia = new Map(Array.from({ length: dias }, (_, i) => [chave(new Date(desde.getTime() + i * MS_DIA + 12 * 36e5)), { dia: null, pedidos: 0, receita: 0 }]));
  for (const [k, v] of porDia) v.dia = k;
  const porHora = Array.from({ length: 24 }, (_, h) => ({ hora: h, pedidos: 0, receita: 0 })), prod = new Map();
  for (const p of rows) {
    const d = porDia.get(chave(p.createdAt)); if (d) { d.pedidos++; d.receita += p.total; }
    const h = porHora[horaLocal(u.tz, p.createdAt)]; h.pedidos++; h.receita += p.total;
    for (const it of Array.isArray(p.itens) ? p.itens : []) { const x = prod.get(it.nome) || { nome: it.nome, qty: 0, receita: 0 }; x.qty += it.qty; x.receita += it.preco * it.qty; prod.set(it.nome, x); }
  }
  const dia = [...porDia.values()], pedidos = rows.length, receita = rows.reduce((s, p) => s + p.total, 0);
  if (req.query.formato === 'csv') {
    if (!plano.relatorios) return bad(res, `O ${plano.nome} não inclui exportação.`, 403);
    res.type('text/csv').send('dia,pedidos,receita\n' + dia.map((d) => `${d.dia},${d.pedidos},${d.receita}`).join('\n') + '\n');
    return;
  }
  const completo = plano.estatisticas !== 'basicas';
  res.json({ dias, tz: u.tz, nivel: plano.estatisticas, resumo: { pedidos, receita, ticketMedio: pedidos ? Math.round(receita / pedidos) : 0 }, porDia: dia, ...(completo ? { porHora, topProdutos: [...prod.values()].sort((a, b) => b.qty - a.qty).slice(0, 10) } : {}) });
});

// ---------- Administração (rotas em src/admin.js) ----------
rotasAdmin(app, { prisma, bad, txt, igual, secret, PLANOS, MS_DIA, suspensos, ADMIN_HTML, MAX_RESTAURANTES });

app.use((err, _req, res, _next) => {
  if (err.type === 'entity.too.large') return bad(res, 'Ficheiro demasiado grande.', 413);
  if (err.type === 'entity.parse.failed') return bad(res, 'Pedido inválido.');
  console.error(err); bad(res, 'Erro interno.', 500);
});
server.listen(process.env.PORT || 4000, () => console.log('doI backend pronto (com doI Live)'));
