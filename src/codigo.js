import crypto from 'node:crypto';

// Código de identificação XXX-XXX do pedido de ativação. Sem 0/O nem 1/I/L, para ditar ao telefone sem erros.
export const ALFABETO = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export function gerarCodigo(rand = (n) => crypto.randomInt(n)) {
  const c = Array.from({ length: 6 }, () => ALFABETO[rand(ALFABETO.length)]).join('');
  return `${c.slice(0, 3)}-${c.slice(3)}`;
}
