// Paridade Python x TypeScript pelo GOLDEN, sem depender da function no ar.
//
// A captura foi portada do Python pro TS quando o agendador virou pg_cron, e
// porte de parser é exatamente onde defeito como o da 114 volta: sala que
// aparece livre com aula dentro. O portão que existia (scripts/paridade-captura.py)
// exige a edge function DEPLOYADA, então no CI só o parser Python era testado de
// verdade. Aqui os dois lados respondem pela mesma fixture e pelo mesmo golden.
//
// O golden nasce do parser Python (`capture/fixtures/paridade-golden.json`), e o
// teste do Python confere contra o MESMO arquivo. Divergir num lado só quebra.

import { assertEquals } from 'jsr:@std/assert@1'
import { carregarRepertorio } from '../_shared/repertorio.ts'
import { anotarCanonicas, linhasComCaraDeAula, parsear, LINHAS_DE_PLANILHA_CHEIA } from './logica.ts'

// import de JSON não pede permissão de leitura, então o teste roda com
// `deno test` seco, sem flag nenhuma no CI. O CSV vai dentro do golden, e o
// teste do Python confere que ele é byte a byte o arquivo da pasta.
import golden from '../../../capture/fixtures/paridade-golden.json' with { type: 'json' }

const csv: string = golden.csv

function payload() {
  // a data sai do payload: ela é o dia da execução, e o golden precisa valer
  // amanhã também
  const linhas = parsear(csv, 'GOLDEN').map((l: any) => {
    const { data: _, ...resto } = l
    return resto
  })
  const rep = carregarRepertorio()
  const { pendentes, multiplas } = anotarCanonicas(linhas, rep)
  return {
    linhas: linhas.length,
    ocupando: linhas.filter((l: any) => l.sala_canon).length,
    quarentena: Object.keys(pendentes).length,
    linhas_detalhe: linhas,
    disciplinas: [...new Set(linhas.filter((l: any) => l.codigo).map((l: any) => l.codigo))].sort(),
    pendentes,
    multiplas,
  }
}

Deno.test('o payload do TypeScript bate com o golden do parser Python', () => {
  const p = payload()
  assertEquals(p.linhas, golden.linhas)
  assertEquals(p.ocupando, golden.ocupando)
  assertEquals(p.quarentena, golden.quarentena)
  assertEquals(p.disciplinas, golden.disciplinas)
  assertEquals(p.pendentes, golden.pendentes)
  assertEquals(p.multiplas, golden.multiplas)
  assertEquals(p.linhas_detalhe, golden.linhas_detalhe)
})

Deno.test('a 114 com barra continua ocupando a 114', () => {
  const l = payload().linhas_detalhe.find((x: any) => String(x.sala).startsWith('114 LAB'))
  assertEquals(l.sala_canon, '114')
})

Deno.test('título atual da manhã tolera caixa, acento e espaços', () => {
  const atual = `GRADUAÇÃO - Manhã     ,,,,,,,
Turma,Disciplina,Professor,Horário,Salas,Dia,DATA,Observações
4 ENG/4 E.COMP,IBM0731-8001/ELETRICIDADE E ELETROMAGNETISMO,SERGIO,07:30/09:20,114 LAB QUIMICA/FISICA,SEXTA,11/set.,
`
  const linhas = parsear(atual, '2026-09-11')
  assertEquals(linhas.length, 1)
  assertEquals(linhas[0].categoria, 'GRADUAÇÃO - MANHÃ')
  assertEquals(linhas[0].codigo, 'IBM0731-8001')
  assertEquals(linhas[0].sala, '114 LAB QUIMICA/FISICA')
})

Deno.test('cabeçalho Horários conserva o turno da aula', () => {
  const atual = `GRADUAÇÃO - MANHÃ,,,,,,,
Turma,Disciplina,Professor,Horários,Salas,Dia,DATA,Observações
4 ENG,IBM0731-8001/ELETRICIDADE,SERGIO,07:30/09:20,114,SEGUNDA,5/out.,
`
  const linhas = parsear(atual, '2026-10-05')
  assertEquals(linhas.length, 1)
  assertEquals(linhas[0].horario, '07:30/09:20')
})

Deno.test('outras reservas sem sufixo continua reconhecida', () => {
  const atual = `OUTRAS RESERVAS,,,,,,,
Turma,Disciplina,Professor,Horário,Salas,Dia,DATA,Observações
GRAD,MONITORIA - CÁLCULO,THIAGO,11:40/12:40,106,SEXTA,11/set.,
`
  const linhas = parsear(atual, '2026-09-11')
  assertEquals(linhas.length, 1)
  assertEquals(linhas[0].categoria, 'OUTRAS RESERVAS')
})

Deno.test('cabeçalho de coluna em caixa alta ou com espaço não esvazia a captura', () => {
  const atual = `GRADUAÇÃO - MANHÃ,,,,,,,
TURMA,DISCIPLINA,PROFESSOR(A), Horários ,SALA,Dia,DATA,Observações
3ADM,IBM0022-8001/ JURISDICAO,FULANO,07:30/09:20,2L1,SEXTA,11/set.,
`
  const linhas = parsear(atual, '2026-09-11')
  assertEquals(linhas.length, 1)
  assertEquals(linhas[0].turma, '3ADM')
  assertEquals(linhas[0].codigo, 'IBM0022-8001')
  assertEquals(linhas[0].professor, 'FULANO')
  assertEquals(linhas[0].horario, '07:30/09:20')
  assertEquals(linhas[0].sala, '2L1')
})

Deno.test('sala fora do repertório vai pra quarentena, não vira sala', () => {
  assertEquals(payload().pendentes['SALA DO CAFE'], 2)
})

Deno.test('barra com dois lados conhecidos não ocupa nenhum dos dois', () => {
  assertEquals(payload().multiplas['302/303'], ['302', '303'])
  const l = payload().linhas_detalhe.find((x: any) => x.sala === '302/303')
  assertEquals(l.sala_canon, null)
})

Deno.test('planilha zerada do fim de semestre não conta como parser quebrado', () => {
  // a planilha real de 09/12/2026, só com título, dia e cabeçalho
  const zerada = ',,,,,,,\n,,MAPA DE SALAS,,,,,\n,,CURSOS DE GRADUAÇÃO,,, ,,\n,,  ,,,,,\n' +
    '      ,,,,,,,\nGRADUAÇÃO - SÁBADO    ,,,,,,,\n' +
    'Turma,Disciplina,Professor,Horários,Horarios,Dia,DATA,\n' + ',,,,,,,\n'.repeat(200) +
    'GRADUAÇÃO - NOITE    ,,,,,,,\nTurma,Disciplina,Professor,Horários,Salas,Dia,DATA,\n' +
    ',,,,,,,Convidados externos: Fulano e Beltrana.\n'
  assertEquals(parsear(zerada).length, 0)
  assertEquals(linhasComCaraDeAula(zerada), 0)
  assertEquals(linhasComCaraDeAula(zerada) > LINHAS_DE_PLANILHA_CHEIA, false)
})

Deno.test('planilha com texto que o parser não leu continua suspeita', () => {
  const estranha = 'Cabecalho,Novo\n' + 'ABC123,Calculo I,Fulano,07:20\n'.repeat(40)
  assertEquals(linhasComCaraDeAula(estranha) > LINHAS_DE_PLANILHA_CHEIA, true)
})
