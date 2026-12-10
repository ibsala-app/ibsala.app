// captura, a parte que dá pra testar: ler o CSV da planilha da faculdade e
// resolver a sala de cada linha.
//
// Mora fora do `index.ts` porque `Deno.serve` no topo do módulo sobe um servidor
// assim que alguém importa o arquivo. Com o parser aqui, o CI compara o payload
// do TypeScript com o do Python usando a MESMA fixture, sem precisar da function
// no ar: até agora só o parser Python tinha teste direto, e o portão de paridade
// (scripts/paridade-captura.py) depende da edge function deployada.

import { lerCsv } from '../_shared/csv.ts'
import { chave, ladosDaBarra, type Repertorio, resolverSala, semAcento } from '../_shared/repertorio.ts'

// O cabeçalho das colunas tem o mesmo dono e o mesmo risco dos títulos de
// categoria: a linha era reconhecida por `col0 === 'Turma'` literal, e as
// colunas eram lidas pelo nome exato. `TURMA` ou `Salas ` faria a captura
// responder "planilha vazia" de 2 em 2 minutos com o mapa do dia congelado.
// Cada coluna que o parser lê ganha nome canônico pela chave.
const COLUNAS_POR_CHAVE: Record<string, string> = {
  TURMA: 'Turma',
  DISCIPLINA: 'Disciplina',
  PROFESSOR: 'Professor',
  'PROFESSOR A': 'Professor',
  HORARIO: 'Horario',
  HORARIOS: 'Horarios',
  SALAS: 'Salas',
  SALA: 'Sala',
}

// A coordenação edita estes títulos direto na planilha. Em 11/09/2026,
// "GRADUAÇÃO - MANHÃ" virou "GRADUAÇÃO - Manhã" e a comparação literal
// descartou todas as aulas da manhã. A lista segue fechada para não absorver
// acidentalmente a seção de sábado.
const CATEGORIAS_POR_CHAVE: Record<string, string> = {
  'GRADUACAO MANHA': 'GRADUAÇÃO - MANHÃ',
  'GRADUACAO TARDE': 'GRADUAÇÃO - TARDE',
  'GRADUACAO NOITE': 'GRADUAÇÃO - NOITE',
  'OUTRAS RESERVAS NOITE': 'OUTRAS RESERVAS - NOITE',
  'OUTRAS RESERVAS': 'OUTRAS RESERVAS',
}

// ── normalização ─────────────────────────────────────────────────────────────

/** Data de hoje em BRT. Entra por parâmetro em `parsear` para o teste poder
 *  fixar o dia e comparar com o golden do parser Python. */
export function hojeISO(): string {
  return new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' })
}

export function extrairCodigo(texto: unknown): [string, string] {
  const s = String(texto ?? '')
  if (s.includes('/')) {
    const i = s.indexOf('/')
    return [s.slice(0, i).trim(), s.slice(i + 1).trim()]
  }
  return ['', s.trim()]
}

function chaveCategoria(texto: unknown): string {
  return semAcento(texto).toUpperCase().replace(/[^A-Z0-9]+/g, ' ').replace(/\s+/g, ' ').trim()
}

export function anotarCanonicas(linhas: any[], rep: Repertorio) {
  const pendentes: Record<string, number> = {}
  const multiplas: Record<string, string[]> = {}
  for (const l of linhas) {
    const bruta = String(l.sala ?? '').trim()
    const [canon, motivo] = resolverSala(bruta, rep)
    l.sala_canon = canon
    if (motivo === 'desconhecida') pendentes[bruta] = (pendentes[bruta] ?? 0) + 1
    else if (motivo === 'barra-multipla') multiplas[bruta] = ladosDaBarra(bruta, rep)
  }
  return { pendentes, multiplas }
}

/** Replica parsear() do Python: seções por título de categoria, linha-header
 *  começando em "Turma", valores até a próxima seção. */
export function parsear(textoCsv: string, hoje = hojeISO()): any[] {
  const registros: Record<string, string>[] = []
  let categoria: string | null = null
  let colunas: string[] | null = null

  for (const valores of lerCsv(textoCsv)) {
    const col0 = (valores[0] ?? '').trim()
    const restoVazio = valores.slice(1).every((v) => !v.trim())

    const categoriaReconhecida = CATEGORIAS_POR_CHAVE[chaveCategoria(col0)]
    if (categoriaReconhecida && restoVazio) {
      categoria = categoriaReconhecida
      colunas = null
      continue
    }
    if (chave(col0) === 'TURMA' && categoria) {
      colunas = valores.map((v, i) => (v.trim() ? (COLUNAS_POR_CHAVE[chave(v)] ?? semAcento(v)) : `col${i}`))
      continue
    }
    if (categoria && colunas && col0 && col0 !== 'nan') {
      const vals = [...valores]
      while (vals.length < colunas.length) vals.push('')
      const reg: Record<string, string> = { Categoria: categoria }
      colunas.forEach((col, i) => { reg[col] = (vals[i] ?? '').trim() })
      if (Object.entries(reg).some(([k, v]) => k !== 'Categoria' && v)) registros.push(reg)
    }
  }

  // A fonte alterna entre Horário e Horários. Se vier sem header, a primeira
  // coluna vazia do cabeçalho vira Horario.
  for (const reg of registros) {
    if (!('Horario' in reg)) {
      if ('Horarios' in reg) {
        reg.Horario = reg.Horarios
      } else {
        for (const k of Object.keys(reg)) {
          if (k.startsWith('col')) { reg.Horario = reg[k]; delete reg[k]; break }
        }
      }
    }
  }

  const linhas: any[] = []
  for (const reg of registros) {
    // linha sem disciplina e sem horário não é aula (título perdido, subtotal)
    if (!(reg.Disciplina ?? '').trim() && !(reg.Horario ?? '').trim()) continue
    const [codigo, disciplina] = extrairCodigo(reg.Disciplina ?? '')
    linhas.push({
      data: hoje,
      categoria: reg.Categoria,
      turma: reg.Turma ?? '',
      codigo,
      disciplina,
      horario: reg.Horario ?? '',
      professor: reg.Professor ?? '',
      sala: reg.Salas ?? reg.Sala ?? '',
    })
  }
  return linhas
}

/**
 * Quantas linhas do CSV têm cara de aula: três células ou mais com texto, fora
 * do cabeçalho "Turma,Disciplina,...". Separa as duas razões de o parser
 * devolver zero aula: planilha zerada (fim de semestre: em 09/12/2026 ficaram só
 * os títulos de seção, os cabeçalhos e um recado de uma célula, nenhuma linha
 * com três células) e parser que parou de reconhecer a planilha (centenas de
 * linhas cheias e nenhuma aula). Só o segundo caso é defeito. A IBSALA-1R mandou
 * 131 avisos em um dia por confundir os dois.
 */
export function linhasComCaraDeAula(csv: string): number {
  return csv.split(/\r?\n/).filter((l) => {
    if (/^\s*turma\s*,/i.test(l)) return false
    return l.split(',').filter((c) => /[\p{L}\p{N}]/u.test(c)).length >= 3
  }).length
}

/** Acima disto, planilha sem aula reconhecida é o parser falhando. */
export const LINHAS_DE_PLANILHA_CHEIA = 5
