// captura: planilha da universidade -> Supabase. Porte de capture/captura.py.
//
// Existe porque o schedule do GitHub Actions entrega 6 a 10 execuções por dia
// no lugar das 48 que o cron pede (throttle do lado do GitHub, medido em
// 03/08-12/08). O mapa_dia guarda só o dia corrente, então enquanto a primeira
// captura do dia não cai o app mostra salas livres demais e nenhuma aula: em
// 11/08 isso durou das 00:30 às 07:37 BRT, na abertura do turno da manhã.
// O pg_cron do Supabase já dispara os 6 pushes e o email-drain sem falhar.
//
// Deploy: supabase functions deploy captura --no-verify-jwt
// Secrets: CRON_SECRET, SUPABASE_URL, SERVICE_KEY
//
// Corpo aceito (tudo opcional):
//   {"dry": true}          não escreve nada, devolve o payload calculado
//   {"csv": "<texto>"}     usa esse CSV no lugar da planilha (portão de paridade)
//
// O portão de paridade (scripts/paridade-captura.py) manda o MESMO csv pro
// Python e pra cá e exige payload idêntico. É o que impede o porte de
// reintroduzir o defeito da 114.

import { segredoConfere } from '../_shared/cron.ts'
import { partesDaSala, carregarRepertorio, type Repertorio } from '../_shared/repertorio.ts'
import { anotarCanonicas, linhasComCaraDeAula, parsear, LINHAS_DE_PLANILHA_CHEIA } from './logica.ts'
import { avisar, servir } from '../_shared/sentry.ts'
import { hojeBRT } from '../_shared/slots.ts'
import { buscar } from '../_shared/retentar.ts'

const URL_BASE = Deno.env.get('SUPABASE_URL')!
const KEY = Deno.env.get('SERVICE_KEY')!

const SPREADSHEET_ID = '1-TyWurlvjDaiGwRmNFlq3OyK8ia4UP3fPpiSxyL2d3Y'
const EXPORT_URL =
  `https://docs.google.com/spreadsheets/d/${SPREADSHEET_ID}/export?format=csv`



// ── escrita ──────────────────────────────────────────────────────────────────

async function post(tabela: string, payload: unknown, onConflict: string, resolution: string) {
  const r = await buscar(`${URL_BASE}/rest/v1/${tabela}?on_conflict=${onConflict}`, {
    method: 'POST',
    headers: {
      apikey: KEY,
      Authorization: `Bearer ${KEY}`,
      'Content-Type': 'application/json',
      Prefer: `resolution=${resolution}`,
    },
    body: JSON.stringify(payload),
  })
  if (!r.ok) throw new Error(`${tabela}: ${r.status} ${await r.text()}`)
}

/** Chave do `merge_key` gerado pelo banco (0001): md5 dos 6 campos, sem a sala.
 *  Duas linhas da planilha iguais nesses 6 campos e diferentes só na sala fazem
 *  o Postgres levantar 21000 ("ON CONFLICT DO UPDATE command cannot affect row a
 *  second time"), e aí a rodada INTEIRA morre sem escrever nada. Como o
 *  net.http_post do pg_cron é fire and forget, ninguém veria: só a pill de
 *  frescor parando de andar. O v1 deduplicava no pandas (keep last) antes de
 *  escrever, e o porte perdeu isso. */
const chaveMerge = (l: any) =>
  [l.categoria, l.turma, l.codigo, l.disciplina, l.horario, l.professor]
    .map((v) => v ?? '').join('|')

/** Apaga o que a planilha não tem mais. `mapa_dia` só crescia durante o dia:
 *  como o merge_key inclui professor e horário, cada edição da planilha criava
 *  linha nova e a velha só saía às 00:30. Em 12/08 eram 182 linhas no banco
 *  contra 105 na planilha, e o efeito na tela era sala aparecendo ocupada com
 *  ninguém dentro (26 pares sala/slot, 8 deles no 1º noite).
 *
 *  Só é seguro porque agora `capturado` vai no payload do upsert: sem isso o
 *  merge do PostgREST não toca a coluna, linha viva mantém o timestamp do
 *  primeiro avistamento, e o delete comeria dado bom. Escopo é sempre o dia
 *  corrente. Rodada concorrente sobrevive: ela grava capturado maior que este. */
async function apagarFantasmas(dia: string, inicio: string): Promise<number> {
  const url = `${URL_BASE}/rest/v1/mapa_dia?select=id&data=eq.${dia}` +
    `&capturado=lt.${encodeURIComponent(inicio)}`
  const r = await buscar(url, {
    method: 'DELETE',
    headers: {
      apikey: KEY,
      Authorization: `Bearer ${KEY}`,
      Prefer: 'return=representation',
    },
  })
  if (!r.ok) throw new Error(`mapa_dia delete: ${r.status} ${await r.text()}`)
  return ((await r.json()) as unknown[]).length
}

async function enviar(linhas: any[], rep: Repertorio, pendentes: Record<string, number>) {
  const inicio = new Date().toISOString()

  const porChave = new Map<string, any>()
  for (const l of linhas) porChave.set(chaveMerge(l), l)   // keep last, como o v1
  const unicas = [...porChave.values()].map((l) => ({ ...l, capturado: inicio }))

  await post('mapa_dia', unicas, 'data,merge_key', 'merge-duplicates')
  const apagadas = await apagarFantasmas(unicas[0].data, inicio)

  const disc = new Map<string, any>()
  for (const l of linhas) {
    if (l.codigo) {
      disc.set(l.codigo, {
        codigo: l.codigo, turma: l.turma,
        disciplina: l.disciplina, professor: l.professor,
        // sem isto a coluna se chama `atualizado` e guarda `criado`: o merge do
        // PostgREST só toca coluna que está no payload
        atualizado: inicio,
      })
    }
  }
  if (disc.size) {
    await post('disciplinas_historico', [...disc.values()], 'codigo', 'merge-duplicates')
  }

  // o repertório manda: sala nova nasce no JSON, não no que a planilha cospe.
  // `merge-duplicates` e não `ignore`: com ignore, corrigir o prédio de uma sala
  // no JSON nunca chegava no banco (a 0006 precisou de UPDATE à mão pra isso)
  await post('salas',
    Object.entries(rep.predio).map(([sala, predio]) => ({ sala, predio })),
    'sala', 'merge-duplicates')

  // grafia fora do repertório espera revisão humana. visto_em entra no payload
  // porque sem ele a coluna guarda o primeiro avistamento pra sempre
  const alias = Object.entries(pendentes)
  if (alias.length) {
    await post('salas_pendentes',
      alias.map(([a, n]) => ({ alias: a, ocorrencias: n, visto_em: inicio })),
      'alias', 'merge-duplicates')
  }

  return { apagadas, duplicadas: linhas.length - unicas.length }
}

/** Marca de frescor lida pelo front. net.http_post do pg_cron é fire and
 *  forget: sem isto, agendador parado é invisível. */
const TETO_MS = 20_000
/** Quantos dias sem captura boa ainda contam como "estava funcionando". Passou
 *  disso é férias, e avisar a cada rodada só gastaria a cota do Sentry. */
const DIAS_DE_SUSPEITA = 3

/** Planilha vazia merece aviso? Dia útil, das 5h às 22h de Brasília, e a última
 *  captura boa é recente. Se nem a marca der pra ler, avisa: é o lado seguro. */
async function vazioSuspeito(): Promise<boolean> {
  const { diaSemana } = hojeBRT()
  // Brasília é UTC-3 fixo desde o fim do horário de verão, em 2019
  const hora = new Date(Date.now() - 3 * 60 * 60 * 1000).getUTCHours()
  if (diaSemana < 1 || diaSemana > 5 || hora < 5 || hora >= 22) return false
  try {
    const r = await buscar(`${URL_BASE}/rest/v1/config?key=eq.ultima_captura&select=value`, {
      headers: { apikey: KEY, Authorization: `Bearer ${KEY}` },
    })
    if (!r.ok) return true
    const em = Date.parse((await r.json())?.[0]?.value?.em ?? '')
    return !em || Date.now() - em < DIAS_DE_SUSPEITA * 24 * 60 * 60 * 1000
  } catch {
    return true
  }
}

async function marcarFrescor(resumo: unknown) {
  await post('config', [{ key: 'ultima_captura', value: resumo }], 'key', 'merge-duplicates')
}

// ── handler ──────────────────────────────────────────────────────────────────

servir('captura', async (req) => {
  if (!await segredoConfere(req)) return new Response('nope', { status: 401 })
  const corpo = await req.json().catch(() => ({})) as { dry?: boolean; csv?: string }

  // o campo `csv` existe só pro portão de paridade, que sempre manda dry: true.
  // Fora do dry ele seria injeção de mapa inteiro no banco por quem tivesse o
  // segredo do cron.
  if (corpo.csv && !corpo.dry) {
    return new Response('csv só é aceito em modo dry', { status: 400 })
  }

  const texto = corpo.csv ?? await (async () => {
    // sem teto, Google pendurado empilhava execuções nas viradas (disparo de 2
    // em 2 minutos) até o runtime matar; a captura da pós já tinha
    const baixar = () => fetch(EXPORT_URL, {
      headers: { 'User-Agent': 'ibsala-captura/2.0' },
      signal: AbortSignal.timeout(TETO_MS),
    })
    let r = await baixar()
    // 5xx do Google é soluço do lado de lá (IBSALA-1Q, um 502 isolado em 03/12):
    // tenta mais uma vez, e se insistir a próxima rodada do cron, 20 minutos
    // depois, cobre. Não é defeito nosso, então sai como warning, não error
    if (r.status >= 500) {
      await new Promise((ok) => setTimeout(ok, 2000))
      r = await baixar()
      if (r.status >= 500) {
        avisar(`captura: planilha respondeu ${r.status}`, 'warning', { status: r.status })
        return null
      }
    }
    if (!r.ok) throw new Error(`planilha: ${r.status}`)
    return r.text()
  })()
  if (texto === null) return Response.json({ linhas: 0, motivo: 'planilha fora do ar' })

  const linhas = parsear(texto)
  if (!linhas.length) {
    // estado legítimo em férias e fim de semana: a planilha da fonte fica vazia.
    // Em dia útil, com captura boa nos últimos dias, é o parser que parou de
    // reconhecer a planilha, e o único sinal era a pill de frescor parada
    // planilha zerada de verdade (só título e cabeçalho) não é defeito, nem em
    // dia útil: é fim de semestre ou recesso, e a tela já diz que não há mapa
    const comAula = linhasComCaraDeAula(texto)
    if (!corpo.dry && comAula > LINHAS_DE_PLANILHA_CHEIA && await vazioSuspeito()) {
      avisar('captura: planilha sem aula em dia letivo', 'warning',
        { bytes: texto.length, linhas_com_aula: comAula })
    } else if (!corpo.dry && comAula === 0) {
      // zerada de verdade: a marca de frescor diz isso, e o app troca "o mapa
      // ainda não chegou" (falso, e com warning no Sentry a cada visita) por
      // "a planilha está sem aula hoje"
      await marcarFrescor({ em: new Date().toISOString(), linhas: 0, motivo: 'planilha vazia' })
    }
    return Response.json({ linhas: 0, motivo: 'planilha vazia' })
  }

  // Cabeçalho inesperado pode deixar todas as aulas sem horário e apagar o
  // mapa bom no upsert. Push e ocupação de salas dependem desse campo.
  if (linhas.some((l) => l.codigo) && !linhas.some((l) => l.codigo && l.horario)) {
    throw new Error('captura: aulas sem horário; conferir cabeçalho da planilha')
  }

  const rep = carregarRepertorio()
  const { pendentes, multiplas } = anotarCanonicas(linhas, rep)
  const ocupando = linhas.filter((l) => l.sala_canon).length

  const disc = [...new Set(linhas.filter((l) => l.codigo).map((l) => l.codigo))]
  const resumo = {
    em: new Date().toISOString(),
    linhas: linhas.length,
    ocupando,
    quarentena: Object.keys(pendentes).length,
  }

  if (corpo.dry) {
    return Response.json({ ...resumo, dry: true, linhas_detalhe: linhas, disciplinas: disc.sort(), pendentes, multiplas })
  }

  // sala fora do repertório não ocupa nada até alguém revisar: é linha no
  // salas-repertorio.json + migration, e sem este aviso só a tabela sabia
  const fora = Object.keys(pendentes)
  if (fora.length) {
    avisar(`captura: ${fora.length} sala(s) fora do repertório`, 'warning', { pendentes })
  }
  // barra com várias salas é normal (o front ocupa todas); o que merece aviso é
  // lado que não casa com sala nenhuma, porque esse lado aparece livre
  const capengas = Object.fromEntries(Object.entries(multiplas ?? {})
    .filter(([bruta, lados]) => lados.length < new Set(partesDaSala(bruta)).size))
  if (Object.keys(capengas).length) {
    avisar('captura: lado de barra sem sala no repertório', 'warning', { capengas })
  }

  const escrita = await enviar(linhas, rep, pendentes)
  const completo = { ...resumo, ...escrita }
  await marcarFrescor(completo)
  return Response.json({ ...completo, pendentes, multiplas })
}, { cron: true })
