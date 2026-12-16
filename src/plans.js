// Planos doI. visivel:false = não aparece na página de preços (funcionalidade ainda não existe). Preços e limites configuráveis: PLANOS_JSON='{"basico":{"preco":450,"pedidosDia":120}}' (junta-se a estes valores).
// null = ilimitado. horario = janela fixa [abre, fecha) em horas; horasMax = máximo de horas se o dono escolher o horário.
const BASE = {
  free:     { nome: 'doI Free',     preco: 0,    restaurantes: 1, pedidosDia: 30,   produtos: 15,   categorias: 3,    ingredientes: 3,    funcionarios: 0,  historicoDias: 3,    horario: [6, 12], horasMax: 6,  cozinha: false, estatisticas: 'nao',      relatorios: false, pausa: false },
  basico:   { nome: 'doI Básico',   preco: 399,  restaurantes: 1, pedidosDia: 100,  produtos: 50,   categorias: 10,   ingredientes: 10,   funcionarios: 2,  historicoDias: 30,   horario: null,    horasMax: 12, padrao: [8, 20],  cozinha: true, estatisticas: 'basicas',  relatorios: false, pausa: false },
  pro:      { nome: 'doI Pro',      preco: 699,  restaurantes: 1, pedidosDia: null, produtos: null, categorias: null, ingredientes: null, funcionarios: 5,  historicoDias: null, horario: null,    horasMax: 24, padrao: [0, 24],  cozinha: true, estatisticas: 'completas', relatorios: true,  pausa: true },
  business: { visivel: false, nome: 'doI Business', preco: 1499, restaurantes: 3, pedidosDia: null, produtos: null, categorias: null, ingredientes: null, funcionarios: 15, historicoDias: null, horario: null,    horasMax: 24, padrao: [0, 24],  cozinha: true, estatisticas: 'avancadas', relatorios: true,  pausa: true },
};
let extra = {};
try { extra = JSON.parse(process.env.PLANOS_JSON || '{}'); } catch { console.error('PLANOS_JSON inválido, a ignorar'); }
export const PLANOS = Object.fromEntries(Object.entries(BASE).map(([k, v]) => [k, { ...v, ...(extra[k] || {}) }]));

const MS_DIA = 864e5;

// Plano em vigor: pago e fora de prazo = expirado (a loja deixa de aceitar pedidos, os dados continuam consultáveis).
export function estadoPlano(u, agora = new Date()) {
  const id = PLANOS[u.plano] ? u.plano : 'free';
  const expirado = id !== 'free' && !(u.planoExpira && new Date(u.planoExpira) > agora);
  return { id, plano: PLANOS[id], expirado };
}

// Datas pelo fuso do restaurante (regra 12).
export function partes(d, tz) {
  const o = {};
  new Intl.DateTimeFormat('en-GB', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    .formatToParts(d).forEach((x) => { o[x.type] = Number(x.value); });
  return o;
}
export function inicioDoDia(tz, agora = new Date()) {
  const t = new Date(Math.floor(agora.getTime() / 1000) * 1000), o = partes(t, tz);
  const offset = Date.UTC(o.year, o.month - 1, o.day, o.hour, o.minute, o.second) - t.getTime();
  return new Date(Date.UTC(o.year, o.month - 1, o.day) - offset);
}
export const horaLocal = (tz, agora = new Date()) => partes(agora, tz).hour;

export function janela(u, p) {
  return p.horario || (u.horaAbre != null && u.horaFecha != null ? [u.horaAbre, u.horaFecha] : p.padrao);
}
export { MS_DIA };
