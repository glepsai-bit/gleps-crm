/**
 * O ID DE HORÁRIO — o que `consultar_horarios` entrega ao modelo e o que
 * `reservar`, `agendar` e `remarcar` aceitam de volta.
 *
 * Até 02/12 o id era base64 de `profissional|produto|ISO`: legível. O modelo
 * leu, trocou a hora UTC pela hora local (`T16:00` → `T13:00`) e a plataforma
 * aceitou, porque o id alterado descrevia outro horário livre — o lead pediu
 * 13h e ficou marcado às 10h. "Verificar o horário na hora de marcar" não
 * pega esse caso: o horário é válido, só não é o que foi oferecido.
 *
 * Agora o id é ASSINADO e OPACO:
 * - só quem tem a chave do servidor produz um id que confere — ou seja, só
 *   `consultar_horarios`;
 * - a assinatura cobre a conta e a CONVERSA: o id de uma conversa não vale em
 *   outra;
 * - nada nele é legível: não há hora para "corrigir", e trocar um caractere
 *   qualquer invalida o id inteiro;
 * - é curto (20 letras e dígitos, sem maiúscula nem pontuação) — menos chance
 *   de o modelo copiar errado do que os ~100 caracteres de antes.
 *
 * Sem estado: nada é gravado por consulta. O mesmo horário, na mesma
 * conversa, tem sempre o mesmo id.
 *
 * Formato: 12 bytes em base32 = `etiqueta (8) ‖ minutos cifrados (4)`.
 * A etiqueta é HMAC-SHA256 truncado de (conta, conversa, profissional,
 * serviço, minuto). Os minutos (desde 1970) vão cifrados com um fluxo
 * derivado da própria etiqueta, então dois horários vizinhos não têm ids
 * parecidos. Profissional e serviço não viajam no id: na volta, testa-se a
 * etiqueta contra cada par que o agente pode marcar.
 *
 * Módulo puro (só `crypto`): fica fora do `agenda.service` para que os testes
 * que trocam o serviço por um dublê não percam estas funções.
 */

import { createHmac, timingSafeEqual } from 'crypto';

/** Quem, o quê, quando — o que um id de horário descreve. */
export interface HorarioDecodificado {
  profissionalId: string;
  produtoId: string;
  inicio: Date;
}

/** A que o id fica preso: só vale nesta conta e nesta conversa. */
export interface VinculoDoHorario {
  accountId: string;
  /**
   * A conversa (o id dela; em sombra, a chave do calendário em memória).
   * Vazio = execução sem conversa (teste de agente, tela de regras).
   */
  conversa: string | null;
}

const MINUTO_MS = 60_000;
const BYTES_DA_ETIQUETA = 8;
const BYTES_DOS_MINUTOS = 4;
const BYTES_DO_ID = BYTES_DA_ETIQUETA + BYTES_DOS_MINUTOS;
const ALFABETO = 'abcdefghijklmnopqrstuvwxyz234567';
/** 12 bytes = 96 bits = 20 símbolos de 5 bits (os 4 últimos bits são zero). */
const TAMANHO_DO_ID = Math.ceil((BYTES_DO_ID * 8) / 5);
const FORMATO = new RegExp(`^[${ALFABETO}]{${TAMANHO_DO_ID}}$`);

// As chaves saem do segredo que o servidor já exige para subir (JWT_SECRET),
// cada uma com o seu rótulo — nenhuma é o segredo em si, e trocar o segredo só
// invalida ids em trânsito (o modelo consulta de novo).
let chavesEmCache: { segredo: string; etiqueta: Buffer; cifra: Buffer } | null = null;

function chaves(): { etiqueta: Buffer; cifra: Buffer } {
  const segredo = (process.env.JWT_SECRET ?? '').trim();
  if (!segredo) throw new Error('JWT_SECRET ausente: não há como assinar ids de horário');
  if (!chavesEmCache || chavesEmCache.segredo !== segredo) {
    const derivar = (rotulo: string) => createHmac('sha256', segredo).update(`gleps:agenda:horario-id:v1:${rotulo}`).digest();
    chavesEmCache = { segredo, etiqueta: derivar('etiqueta'), cifra: derivar('cifra') };
  }
  return chavesEmCache;
}

function etiquetaDe(v: VinculoDoHorario, profissionalId: string, produtoId: string, minutos: number): Buffer {
  // JSON de lista: sem ambiguidade entre campos, qualquer que seja o conteúdo.
  const dado = JSON.stringify([v.accountId, v.conversa ?? '', profissionalId, produtoId, minutos]);
  return createHmac('sha256', chaves().etiqueta).update(dado).digest().subarray(0, BYTES_DA_ETIQUETA);
}

function fluxoDe(etiqueta: Buffer): Buffer {
  return createHmac('sha256', chaves().cifra).update(etiqueta).digest().subarray(0, BYTES_DOS_MINUTOS);
}

function paraBase32(bytes: Buffer): string {
  let bits = 0;
  let valor = 0;
  let saida = '';
  for (const b of bytes) {
    valor = (valor << 8) | b;
    bits += 8;
    while (bits >= 5) {
      saida += ALFABETO[(valor >>> (bits - 5)) & 31];
      bits -= 5;
    }
    valor &= (1 << bits) - 1;
  }
  if (bits > 0) saida += ALFABETO[(valor << (5 - bits)) & 31];
  return saida;
}

function deBase32(texto: string): Buffer {
  const bytes: number[] = [];
  let bits = 0;
  let valor = 0;
  for (const c of texto) {
    valor = (valor << 5) | ALFABETO.indexOf(c);
    bits += 5;
    if (bits >= 8) {
      bytes.push((valor >>> (bits - 8)) & 255);
      bits -= 8;
    }
    valor &= (1 << bits) - 1;
  }
  return Buffer.from(bytes);
}

/** O id que o modelo recebe para este horário, nesta conversa. */
export function codificarHorario(h: HorarioDecodificado, vinculo: VinculoDoHorario): string {
  const minutos = Math.floor(h.inicio.getTime() / MINUTO_MS);
  if (!Number.isInteger(minutos) || minutos < 0 || minutos > 0xffffffff) {
    throw new Error('horário fora do intervalo que um id representa');
  }
  const etiqueta = etiquetaDe(vinculo, h.profissionalId, h.produtoId, minutos);
  const fluxo = fluxoDe(etiqueta);
  const cifrado = Buffer.alloc(BYTES_DOS_MINUTOS);
  cifrado.writeUInt32BE(minutos);
  for (let i = 0; i < BYTES_DOS_MINUTOS; i++) cifrado[i] ^= fluxo[i];
  return paraBase32(Buffer.concat([etiqueta, cifrado]));
}

/**
 * O horário que este id descreve — ou `null` se ele não saiu de
 * `consultar_horarios` nesta conversa (alterado, inventado, de outra
 * conversa, de outra conta, ou de quem o agente não pode mais marcar).
 *
 * `candidatos` são os profissionais e serviços que o agente pode marcar: o id
 * não diz quem é quem, a etiqueta só confere com o par certo.
 */
export function decodificarHorario(
  id: string,
  vinculo: VinculoDoHorario,
  candidatos: { profissionalIds: string[]; produtoIds: string[] }
): HorarioDecodificado | null {
  const texto = String(id ?? '').trim().toLowerCase();
  if (!FORMATO.test(texto)) return null;
  const bytes = deBase32(texto);
  // Forma canônica: os bits de sobra do último símbolo têm de ser zero —
  // senão dois textos diferentes dariam o mesmo id.
  if (bytes.length !== BYTES_DO_ID || paraBase32(bytes) !== texto) return null;

  const etiqueta = bytes.subarray(0, BYTES_DA_ETIQUETA);
  const fluxo = fluxoDe(etiqueta);
  const claro = Buffer.from(bytes.subarray(BYTES_DA_ETIQUETA));
  for (let i = 0; i < BYTES_DOS_MINUTOS; i++) claro[i] ^= fluxo[i];
  const minutos = claro.readUInt32BE();

  for (const profissionalId of candidatos.profissionalIds) {
    for (const produtoId of candidatos.produtoIds) {
      if (timingSafeEqual(etiquetaDe(vinculo, profissionalId, produtoId, minutos), etiqueta)) {
        return { profissionalId, produtoId, inicio: new Date(minutos * MINUTO_MS) };
      }
    }
  }
  return null;
}
