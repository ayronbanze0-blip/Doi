import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';

// Rotas de administração. Só aceitam a sessão do administrador (ADMIN_EMAIL/ADMIN_PASSWORD) ou, para automatismos, ADMIN_KEY.
export function rotasAdmin(app, d) {
  const { prisma, bad, txt, igual, secret, PLANOS, MS_DIA, suspensos, ADMIN_HTML, MAX_RESTAURANTES } = d;

  const permitido = (req) => {
    const k = req.headers['x-admin-key'];
    if (process.env.ADMIN_KEY && typeof k === 'string' && igual(k, process.env.ADMIN_KEY)) return true;
    try { return jwt.verify((req.headers.authorization || '').replace(/^Bearer /, ''), secret).role === 'admin'; } catch { return false; }
  };
  const so = (req, res, next) => (permitido(req) ? next() : bad(res, 'Sem permissão.', 403));
  const log = (acao, alvo = '', detalhe = '') => prisma.adminLog.create({ data: { acao, alvo, detalhe } }).catch(() => {});
  const emailDe = (b) => txt(b?.email, 120).toLowerCase();
  const inteiro = (v, min, max, padrao) => { const n = parseInt(v); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : padrao; };
  const PAG = 50;

  // Ativa ou renova um plano (renovar soma ao tempo que resta) e regista o pagamento.
  async function ativar(u, { plano, meses = 1, dias = 0, valor, referencia = '', origem = 'admin' }) {
    const base = u.planoExpira && u.planoExpira > new Date() && u.plano === plano ? u.planoExpira : new Date();
    const planoExpira = plano === 'free' ? null : new Date(base.getTime() + (dias ? dias * MS_DIA : meses * (PLANOS[plano].periodo ? 365 : 30) * MS_DIA));
    await prisma.user.update({ where: { id: u.id }, data: { plano, planoExpira } });
    const v = plano === 'free' ? 0 : valor ?? (dias ? 0 : PLANOS[plano].preco * meses);
    if (v > 0) await prisma.pagamento.create({ data: { userId: u.id, email: u.email, restaurante: u.restaurante, plano, meses: dias ? 0 : meses, valor: v, referencia: txt(referencia, 80), origem } });
    return { plano, planoExpira, valor: v };
  }

  app.get('/admin', (_, res) => res.type('html').send(ADMIN_HTML));

  app.get('/admin/resumo', so, async (_req, res) => {
    const agora = new Date(), mes = new Date(agora.getFullYear(), agora.getMonth(), 1), em7 = new Date(+agora + 7 * MS_DIA);
    const pago = { plano: { not: 'free' } };
    const [total, grupos, pedidos24h, rMes, rTotal, aExpirar, expirados, susp, pendentes] = await Promise.all([
      prisma.user.count(),
      prisma.user.groupBy({ by: ['plano'], _count: { _all: true } }),
      prisma.pedido.count({ where: { createdAt: { gte: new Date(Date.now() - MS_DIA) } } }),
      prisma.pagamento.aggregate({ _sum: { valor: true }, where: { createdAt: { gte: mes } } }),
      prisma.pagamento.aggregate({ _sum: { valor: true } }),
      prisma.user.count({ where: { ...pago, planoExpira: { gt: agora, lte: em7 } } }),
      prisma.user.count({ where: { ...pago, planoExpira: { lte: agora } } }),
      prisma.user.count({ where: { suspenso: true } }),
      prisma.solicitacao.count({ where: { estado: 'pendente' } }),
    ]);
    res.json({ utilizadores: total, max: MAX_RESTAURANTES, vagas: Math.max(0, MAX_RESTAURANTES - total), pedidos24h, porPlano: Object.fromEntries(grupos.map((g) => [g.plano, g._count._all])), receitaMes: rMes._sum.valor || 0, receitaTotal: rTotal._sum.valor || 0, aExpirar, expirados, suspensos: susp, pendentes });
  });

  // Lista com pesquisa e filtros: ?q=&plano=&filtro=expira|expirados|suspensos&p=0  (formato=csv exporta tudo)
  app.get('/admin/utilizadores', so, async (req, res) => {
    const q = txt(req.query.q, 60), plano = PLANOS[req.query.plano] ? req.query.plano : '', f = String(req.query.filtro || ''), agora = new Date(), em7 = new Date(+agora + 7 * MS_DIA);
    const where = { AND: [
      q ? { OR: [{ email: { contains: q, mode: 'insensitive' } }, { restaurante: { contains: q, mode: 'insensitive' } }, { nome: { contains: q, mode: 'insensitive' } }] } : {},
      plano ? { plano } : {},
      f === 'expira' ? { plano: { not: 'free' }, planoExpira: { gt: agora, lte: em7 } } : f === 'expirados' ? { plano: { not: 'free' }, planoExpira: { lte: agora } } : f === 'suspensos' ? { suspenso: true } : {},
    ] };
    const csv = req.query.formato === 'csv', p = inteiro(req.query.p, 0, 1e4, 0);
    const [lista, total] = await Promise.all([
      prisma.user.findMany({ where, orderBy: { createdAt: 'desc' }, take: csv ? 2000 : PAG, skip: csv ? 0 : p * PAG, select: { id: true, nome: true, email: true, restaurante: true, tipo: true, plano: true, planoExpira: true, suspenso: true, createdAt: true, _count: { select: { pedidos: true } } } }),
      prisma.user.count({ where }),
    ]);
    if (csv) {
      const c = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
      return res.type('text/csv').send('restaurante,email,nome,tipo,plano,expira,suspenso,pedidos,criado\n' + lista.map((u) => [u.restaurante, u.email, u.nome, u.tipo, u.plano, u.planoExpira?.toISOString().slice(0, 10) || '', u.suspenso ? 'sim' : 'não', u._count.pedidos, u.createdAt.toISOString().slice(0, 10)].map(c).join(',')).join('\n') + '\n');
    }
    res.json({ utilizadores: lista, total, pagina: p, porPagina: PAG });
  });

  app.get('/admin/utilizadores/:id', so, async (req, res) => {
    const id = req.params.id;
    const u = await prisma.user.findUnique({ where: { id }, select: { id: true, nome: true, email: true, restaurante: true, tipo: true, plano: true, planoExpira: true, suspenso: true, pausado: true, tz: true, createdAt: true, _count: { select: { pedidos: true, produtos: true } } } });
    if (!u) return bad(res, 'Restaurante não encontrado.', 404);
    const [ultimo, pedidos24h, pagamentos] = await Promise.all([
      prisma.pedido.findFirst({ where: { userId: id }, orderBy: { createdAt: 'desc' }, select: { createdAt: true } }),
      prisma.pedido.count({ where: { userId: id, createdAt: { gte: new Date(Date.now() - MS_DIA) } } }),
      prisma.pagamento.findMany({ where: { userId: id }, orderBy: { createdAt: 'desc' }, take: 10 }),
    ]);
    res.json({ ...u, ultimoPedido: ultimo?.createdAt || null, pedidos24h, pagamentos });
  });

  // { email, plano, meses | dias, valor?, referencia? } — «dias» = cortesia (sem pagamento registado)
  app.post('/admin/plano', so, async (req, res) => {
    const b = req.body || {}, plano = String(b.plano);
    if (!PLANOS[plano]) return bad(res, 'Plano inexistente.');
    const u = await prisma.user.findUnique({ where: { email: emailDe(b) } });
    if (!u) return bad(res, 'Utilizador não encontrado.', 404);
    const dias = b.dias ? inteiro(b.dias, 1, 365, 0) : 0, meses = inteiro(b.meses, 1, 24, 1);
    const valor = b.valor === undefined || b.valor === '' || b.valor === null ? undefined : inteiro(b.valor, 0, 1e7, 0);
    const r = await ativar(u, { plano, meses, dias, valor, referencia: b.referencia });
    log('plano', u.email, `${plano} · ${dias ? dias + ' dias (cortesia)' : meses + ' meses'} · ${r.valor} MT`);
    res.json({ ok: true, ...r });
  });

  app.post('/admin/suspender', so, async (req, res) => {
    const u = await prisma.user.findUnique({ where: { email: emailDe(req.body) } });
    if (!u) return bad(res, 'Utilizador não encontrado.', 404);
    const suspenso = !!req.body?.suspenso;
    await prisma.user.update({ where: { id: u.id }, data: { suspenso } });
    suspenso ? suspensos.add(u.id) : suspensos.delete(u.id);
    log(suspenso ? 'suspender' : 'reativar', u.email);
    res.json({ ok: true, suspenso });
  });

  // Apagar exige repetir o email, e é definitivo (cardápio, pedidos e fotos). Os pagamentos ficam no histórico.
  app.post('/admin/apagar', so, async (req, res) => {
    const email = emailDe(req.body);
    if (!email || txt(req.body?.confirmar, 120).toLowerCase() !== email) return bad(res, 'Escreve o email do restaurante para confirmar.');
    const u = await prisma.user.findUnique({ where: { email } });
    if (!u) return bad(res, 'Utilizador não encontrado.', 404);
    await prisma.user.delete({ where: { id: u.id } });
    suspensos.delete(u.id);
    log('apagar', email, u.restaurante);
    res.json({ ok: true });
  });

  // Sem envio de email: o admin gera uma palavra-passe temporária e entrega-a ao dono.
  app.post('/admin/reset-senha', so, async (req, res) => {
    const u = await prisma.user.findUnique({ where: { email: emailDe(req.body) } });
    if (!u) return bad(res, 'Utilizador não encontrado.', 404);
    const temp = crypto.randomBytes(6).toString('base64url');
    await prisma.user.update({ where: { id: u.id }, data: { hash: await bcrypt.hash(temp, 10) } });
    log('reset-senha', u.email);
    res.json({ ok: true, senhaTemporaria: temp });
  });

  // Pedidos de ativação enviados pelos restaurantes («Já paguei»).
  app.get('/admin/solicitacoes', so, async (req, res) => {
    const todas = req.query.estado === 'todas';
    const lista = await prisma.solicitacao.findMany({ where: req.query.codigo ? { referencia: String(req.query.codigo).trim().toUpperCase().slice(0, 7) } : todas ? {} : { estado: 'pendente' }, orderBy: { createdAt: 'desc' }, take: 100, include: { user: { select: { nome: true, email: true, restaurante: true, plano: true, planoExpira: true } } } });
    res.json({ solicitacoes: lista });
  });
  app.post('/admin/solicitacoes/:id/aprovar', so, async (req, res) => {
    const s = await prisma.solicitacao.findUnique({ where: { id: req.params.id }, include: { user: true } });
    if (!s) return bad(res, 'Pedido não encontrado.', 404);
    if (s.estado !== 'pendente') return bad(res, 'Este pedido já foi tratado.', 409);
    const valor = req.body?.valor === undefined || req.body?.valor === '' ? undefined : inteiro(req.body.valor, 0, 1e7, 0);
    const r = await ativar(s.user, { plano: s.plano, meses: s.meses, valor, referencia: s.referencia, origem: 'solicitacao' });
    await prisma.solicitacao.update({ where: { id: s.id }, data: { estado: 'aprovada', decididoAt: new Date() } });
    log('aprovar', s.user.email, `${s.plano} · ${s.meses} meses · ${r.valor} MT`);
    res.json({ ok: true, ...r });
  });
  app.post('/admin/solicitacoes/:id/recusar', so, async (req, res) => {
    const s = await prisma.solicitacao.findUnique({ where: { id: req.params.id }, include: { user: { select: { email: true } } } });
    if (!s) return bad(res, 'Pedido não encontrado.', 404);
    if (s.estado !== 'pendente') return bad(res, 'Este pedido já foi tratado.', 409);
    await prisma.solicitacao.update({ where: { id: s.id }, data: { estado: 'recusada', decididoAt: new Date() } });
    log('recusar', s.user.email, s.plano);
    res.json({ ok: true });
  });

  app.get('/admin/pagamentos', so, async (req, res) => {
    const p = inteiro(req.query.p, 0, 1e4, 0), mes = new Date(new Date().getFullYear(), new Date().getMonth(), 1);
    const [pagamentos, total, rMes, rTotal] = await Promise.all([
      prisma.pagamento.findMany({ orderBy: { createdAt: 'desc' }, take: PAG, skip: p * PAG }),
      prisma.pagamento.count(),
      prisma.pagamento.aggregate({ _sum: { valor: true }, where: { createdAt: { gte: mes } } }),
      prisma.pagamento.aggregate({ _sum: { valor: true } }),
    ]);
    res.json({ pagamentos, total, receitaMes: rMes._sum.valor || 0, receitaTotal: rTotal._sum.valor || 0, porPagina: PAG });
  });

  app.get('/admin/registo', so, async (_req, res) => {
    res.json({ registo: await prisma.adminLog.findMany({ orderBy: { createdAt: 'desc' }, take: 100 }) });
  });
}
