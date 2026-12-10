// `?v=` no import também: a query do `<script>` não é herdada pelo import
// estático, e config.js carrega a chave VAPID. O número acompanha o CACHE do
// sw.js e é verificado por scripts/versao.py.
import { SUPABASE_URL, SUPABASE_KEY, VAPID_PUBLIC_KEY } from './config.js?v=70'

// ── Sentry ───────────────────────────────────────────────────────────────────
// O init mora em sentry.js. Aqui ficam os três jeitos de o app falar com ele.
// O loader pode nunca chegar (firewall da faculdade, bloqueador de anúncio), e
// telemetria não pode virar um segundo erro em cima do primeiro: tudo passa por
// `onLoad` dentro de try. Com o SDK já carregado, o `onLoad` executa na hora.
function sentry(fn) {
  try {
    window.Sentry?.onLoad?.(() => {
      try { fn(window.Sentry) } catch { /* telemetria nunca derruba o app */ }
    })
  } catch { /* idem */ }
}

// Breadcrumb e log ao mesmo tempo: o breadcrumb vai junto do próximo evento,
// o log fica pesquisável sozinho mesmo quando evento nenhum acontece.
function rastro(categoria, msg, dados, nivel = 'info') {
  sentry((S) => {
    S.addBreadcrumb({ category: categoria, message: msg, data: dados, level: nivel })
    S.logger?.[nivel === 'warning' ? 'warn' : nivel]?.(`${categoria}: ${msg}`, dados)
  })
}

// Teto por sessão e por tipo de evento. Em rede que derruba o supabase.co, o
// poll de 2 em 2 minutos de cada aluno viraria centenas de eventos iguais, e a
// cota do plano grátis é de 5 mil erros por mês.
const TETO_POR_CHAVE = 3
const vezesReportado = new Map()

// Página saindo (reload do SW novo, aluno navegando pra fora): o navegador
// aborta o fetch em voo e o Safari chama isso de "Load failed". Não é falha do
// app. Foi o primeiro evento real da v55, no reload da própria atualização.
let paginaSaindo = false
window.addEventListener('pagehide', () => { paginaSaindo = true })
window.addEventListener('pageshow', () => { paginaSaindo = false })

// Exceção de verdade vira captureException. Objeto de erro do PostgREST (sem
// stack) vira mensagem com o objeto em `extra`, senão o Sentry junta tudo num
// grupo só de "Object captured as exception".
function reportar(erro, { msg, nivel = 'error', tags, extra, chave } = {}) {
  if (paginaSaindo || recarregandoPraAtualizar) return
  const k = chave ?? msg ?? String(erro?.message ?? erro)
  const n = (vezesReportado.get(k) ?? 0) + 1
  vezesReportado.set(k, n)
  if (n > TETO_POR_CHAVE) { rastro('reportar', `repetido: ${k}`, { vezes: n }, nivel); return }
  sentry((S) => S.withScope((escopo) => {
    escopo.setLevel(nivel)
    if (tags) escopo.setTags(tags)
    if (extra) escopo.setExtras(extra)
    if (chave) escopo.setFingerprint([chave])
    if (erro instanceof Error) {
      if (msg) escopo.setExtra('contexto', msg)
      S.captureException(erro)
    } else {
      if (erro) escopo.setExtra('erro', erro)
      S.captureMessage(msg ?? String(erro?.message ?? erro))
    }
  }))
}

// ANTES de qualquer coisa que possa lançar: se o bundle UMD não chegar, a linha
// de baixo mata o módulo inteiro, e era ela que impedia o registro do SW novo
// no cutover (o SW do v1 derrubava o jsdelivr e sobrevivia por isso)
// Alguns navegadores corporativos e extensoes interceptam `register` e rejeitam
// a promise. Isso nao pode virar excecao global nem deixar os controles de push
// esperando `navigator.serviceWorker.ready` para sempre: o restante do IBSALA
// funciona normalmente sem a casca offline.
const registroServiceWorker = 'serviceWorker' in navigator
  ? navigator.serviceWorker.register('/sw.js').catch((erro) => {
      console.warn('Service worker indisponivel neste navegador.', erro)
      reportar(erro, { msg: 'registro do service worker recusado', nivel: 'warning', chave: 'sw-registro' })
      return null
    })
  : Promise.resolve(null)

async function serviceWorkerPronto() {
  const novo = await registroServiceWorker
  if (novo) return novo
  try { return await navigator.serviceWorker?.getRegistration() ?? null } catch { return null }
}

// PWA instalada no iPhone não faz navegação nova quando o iOS traz o app de
// volta do segundo plano: ele restaura a página que já estava na memória. Sem
// navegação, nada é buscado, o worker novo não assume, e versão nova só aparecia
// depois de matar o app na gaveta. Aqui o app procura atualização ao voltar pro
// primeiro plano e recarrega UMA vez quando o worker novo toma o controle.
const tinhaControlador = !!navigator.serviceWorker?.controller
let recarregandoPraAtualizar = false
// digitando não se recarrega: `procurarAtualizacao` roda a cada volta ao
// primeiro plano, e um deploy no meio do cadastro apagava o username que o
// aluno estava escrevendo
const estaEscrevendo = () => {
  const el = document.activeElement
  return !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') && !!el.value
}
navigator.serviceWorker?.addEventListener('controllerchange', () => {
  // primeira instalação também dispara controllerchange, e aí recarregar é ruído
  if (!tinhaControlador || recarregandoPraAtualizar) return
  if (estaEscrevendo()) {
    // recarrega quando ele sair do campo, não por cima do que ele digitou
    document.addEventListener('visibilitychange', () => {
      if (document.hidden && !recarregandoPraAtualizar) {
        recarregandoPraAtualizar = true
        location.reload()
      }
    }, { once: true })
    return
  }
  recarregandoPraAtualizar = true
  rastro('sw', 'versão nova assumiu, recarregando')
  location.reload()
})
async function procurarAtualizacao() {
  try {
    const reg = await navigator.serviceWorker?.getRegistration()
    await reg?.update()
  } catch (e) {
    // offline, ou sem worker: tenta na próxima
    rastro('sw', 'procura de atualização falhou', { erro: String(e) }, 'warning')
  }
}

// supabase-js chega via bundle UMD self-hospedado (script defer no index).
// O `?.` é cinto de segurança: quando isso vinha do jsdelivr e a rede bloqueava o
// CDN, esta linha lançava e matava o módulo inteiro, então NENHUM botão da página
// respondia (os listeners de clique nem chegavam a ser registrados). Agora, se o
// bundle faltar, a navegação continua funcionando e o app diz o que aconteceu.
const sb = window.supabase?.createClient(SUPABASE_URL, SUPABASE_KEY, {
  auth: { flowType: 'pkce' },
}) ?? null

// Mapa e catálogo são públicos. Uma sessão vencida ou recém-emitida não deve
// impedir a consulta nem fazer a home esperar pelo refresh do login.
const sbPublico = window.supabase?.createClient(SUPABASE_URL, SUPABASE_KEY, {
  auth: {
    storageKey: 'ibsala-publico', persistSession: false,
    autoRefreshToken: false, detectSessionInUrl: false,
  },
}) ?? null

// ── Slots (portado do v1) ────────────────────────────────────────────────────
// Janela de vigência do slot, não o horário da aula: serve pra dizer "em que
// slot estamos agora" e pra casar aula com slot por sobreposição.
const SLOTS = {
  manha1: { label: '1º Manhã', ini: 6 * 60,       fim: 9 * 60 + 29 },
  manha2: { label: '2º Manhã', ini: 9 * 60 + 30,  fim: 12 * 60 + 59 },
  tarde1: { label: '1º Tarde', ini: 13 * 60,      fim: 15 * 60 + 29 },
  tarde2: { label: '2º Tarde', ini: 15 * 60 + 30, fim: 17 * 60 + 59 },
  noite1: { label: '1º Noite', ini: 18 * 60,      fim: 18 * 60 + 59 },
  noite2: { label: '2º Noite', ini: 19 * 60,      fim: 23 * 60 + 59 },
}
const DIAS = ['', 'SEG', 'TER', 'QUA', 'QUI', 'SEX', 'SAB']
const DIAS_LONGO = ['DOMINGO', 'SEGUNDA', 'TERÇA', 'QUARTA', 'QUINTA', 'SEXTA', 'SÁBADO']
const TELAS = ['home', 'agora', 'buscar', 'materias', 'conta', 'ajustes', 'admin']
// muda junto com o texto de termos.html; é o que fica gravado em alunos
const TERMOS_VERSAO = '1-2026-08-12'

function agoraBRT() {
  // o parse de "8/12/2026, 3:04:05 PM" depende do motor; se falhar, o relógio
  // local é melhor que Invalid Date virando NaN no cabeçalho inteiro
  const d = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Sao_Paulo' }))
  return isNaN(d) ? new Date() : d
}
function hojeISO() {
  return new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' })
}
function minutosAgora() {
  const d = agoraBRT()
  return d.getHours() * 60 + d.getMinutes()
}
function slotAtual() {
  const m = minutosAgora()
  for (const [k, s] of Object.entries(SLOTS)) if (m >= s.ini && m <= s.fim) return k
  return null
}

// A fonte escreve o intervalo como "18:40/22:30", e às vezes com typo no meio
// ("11/:00/18:00"). Varrer todos os HH:MM sobrevive aos dois.
function faixaHoraria(h) {
  const hs = [...String(h ?? '').matchAll(/(\d{1,2}):(\d{2})/g)].map((m) => +m[1] * 60 + +m[2])
  if (!hs.length) return null
  return [hs[0], hs.length > 1 ? hs[hs.length - 1] : hs[0]]
}
function intervaloContem(horario, min) {
  const f = faixaHoraria(horario)
  return !!f && min >= f[0] && min <= f[1]
}
// Ocupação é sobreposição, não "o slot do primeiro horário": aula de 18:40/22:30
// ocupa a sala no 1º E no 2º noite, e tratar só o primeiro deixava 19 salas
// aparecendo como livres com aula dentro depois das 19h.
function intervaloCobreSlot(horario, s) {
  const f = faixaHoraria(horario)
  return !!f && f[0] <= s.fim && f[1] >= s.ini
}
// Lista de aula do dia é AGENDA: ordena por horário de início, e só desempata
// por disciplina. Sem isto a ordem era a que o banco devolveu, então a aula das
// 15:50 aparecia antes da de 09:50 na mesma busca.
function porHorario(a, b) {
  const ia = faixaHoraria(a.horario)?.[0] ?? Infinity
  const ib = faixaHoraria(b.horario)?.[0] ?? Infinity
  return ia - ib ||
    String(a.disciplina ?? '').localeCompare(String(b.disciplina ?? ''), 'pt-BR')
}

function proximoSlot(min) {
  for (const [k, s] of Object.entries(SLOTS)) if (s.ini > min) return { k, ...s }
  return null
}

// ── Tema ─────────────────────────────────────────────────────────────────────
// Só existia o do sistema. Quem usa o celular no claro e prefere o app escuro
// (ou o contrário) não tinha o que fazer. Fica no aparelho, não na conta.
const TEMA_CHAVE = 'ibsala:tema'
function aplicarTema(qual) {
  const escolha = ['claro', 'escuro'].includes(qual) ? qual : 'sistema'
  if (escolha === 'sistema') document.documentElement.removeAttribute('data-tema')
  else document.documentElement.setAttribute('data-tema', escolha)
  try {
    if (escolha === 'sistema') localStorage.removeItem(TEMA_CHAVE)
    else localStorage.setItem(TEMA_CHAVE, escolha)
  } catch { /* navegação privada: vale só nesta aba */ }
  return escolha
}
function temaGuardado() {
  try { return localStorage.getItem(TEMA_CHAVE) ?? 'sistema' } catch { return 'sistema' }
}
// antes do primeiro quadro, senão a tela pisca no tema errado
aplicarTema(temaGuardado())

// Graduação ou pós (switch do rodapé). Mesmo esquema do tema: atributo no <html>,
// salvo no aparelho, aplicado antes do primeiro quadro. Quem pinta de vermelho
// é o CSS (`:root[data-modo="pos"]`); aqui só se escolhe.
const MODO_CHAVE = 'ibsala:modo'
function aplicarModo(qual) {
  const modo = qual === 'pos' ? 'pos' : 'grad'
  if (modo === 'pos') document.documentElement.setAttribute('data-modo', 'pos')
  else document.documentElement.removeAttribute('data-modo')
  try {
    if (modo === 'pos') localStorage.setItem(MODO_CHAVE, 'pos')
    else localStorage.removeItem(MODO_CHAVE)
  } catch { /* navegação privada: vale só nesta aba */ }
  return modo
}
function modoGuardado() {
  try { return localStorage.getItem(MODO_CHAVE) === 'pos' ? 'pos' : 'grad' } catch { return 'grad' }
}
let modo = aplicarModo(modoGuardado())

// ── UI helpers ───────────────────────────────────────────────────────────────
const $ = (id) => document.getElementById(id)

// ── Casca da última sessão ───────────────────────────────────────────────────
// Abrir o app era uma sequência de solavancos: o menu nascia com quatro botões e
// perdia o "Criar conta" quando a sessão resolvia, a pill de alunos aparecia do
// nada e empurrava a linha, e o número de livres pulava de "—" pro valor. Tudo
// isso é dado que o aparelho JÁ VIU na última visita. Guardar o último valor e
// pintar a tela com ele, borrado, no primeiro quadro, deixa o tamanho final
// pronto antes de a rede responder: quando o dado chega, o borrado sai e nada se
// mexe. Borrado, e não nítido, porque o valor é do passado até a rede confirmar.
const CASCA_CHAVE = 'ibsala:casca'
function lerCasca() {
  try { return JSON.parse(localStorage.getItem(CASCA_CHAVE) ?? '{}') ?? {} } catch { return {} }
}
function gravarCasca(campos) {
  try { localStorage.setItem(CASCA_CHAVE, JSON.stringify({ ...lerCasca(), ...campos })) } catch { /* privada */ }
}
// pill que mostra valor da última sessão: sai do vulto quando o dado de verdade
// chega, com a mesma transição do menu da home
function vulto(id, ligado) {
  $(id)?.classList.toggle('vulto', ligado)
}

// Um id que sumiu (rename entre deploys, HTML novo com JS velho) matava o
// módulo inteiro na primeira linha: eram 17 addEventListener no nível do
// arquivo, nenhum com guarda. IBSALA-F, 12/08: `$('btn-push')` veio null depois
// que o #22 renomeou o botão pra `chk-push`, e com isso login, busca, exportação
// e exclusão de conta pararam de responder junto. Agora o id ausente vira UM
// evento no Sentry e um botão morto, não um app morto.
const faltando = []
const on = (id, evento, fn, opcoes) => {
  const el = $(id)
  if (!el) { faltando.push(id); return }
  el.addEventListener(evento, fn, opcoes)
}

let toastTimer
function toast(msg) {
  rastro('ui.toast', msg)
  const t = $('toast')
  t.textContent = msg
  t.classList.add('on')
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => t.classList.remove('on'), 3200)
}
function li(html) {
  const el = document.createElement('li')
  el.innerHTML = html
  return el
}
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))

// componentes fantasma: o que aparece enquanto o dado não chegou, no lugar de
// "–" e lista vazia (que se confundem com "não tem nada hoje")
function ghostLinhas(el, n = 3) {
  el.setAttribute('aria-busy', 'true')
  el.replaceChildren(...Array.from({ length: n }, () => {
    const l = document.createElement('li')
    l.className = 'ghost-li'
    l.setAttribute('aria-hidden', 'true')
    l.innerHTML = '<span class="ghost g-disc"></span><span class="ghost g-sala"></span>' +
      '<span class="ghost g-meta"></span>'
    return l
  }))
}
function ghostChips(el, n = 12) {
  el.setAttribute('aria-busy', 'true')
  el.replaceChildren(...Array.from({ length: n }, () => {
    const c = document.createElement('span')
    c.className = 'ghost g-chip'
    c.setAttribute('aria-hidden', 'true')
    return c
  }))
}

// ── Navegação (com history, pra o gesto de voltar não fechar a PWA) ──────────
let telaAtual = 'home'

// telas que só existem pra quem tem conta: digitar #ajustes deslogado abria uma
// tela de configurações vazia, sem dizer por quê. `materias` entra pelo mesmo
// motivo: adicionar disciplina sem sessão é insert que o banco recusa.
const TELAS_LOGADO = ['ajustes', 'materias', 'admin']

function mostrar(tela, { push = true } = {}) {
  if (!TELAS.includes(tela)) tela = 'home'
  if (TELAS_LOGADO.includes(tela) && !perfil) tela = 'conta'
  if (tela === 'admin' && perfil?.role !== 'admin') tela = 'conta'
  const mudou = tela !== telaAtual
  if (mudou && BUSCAS[telaAtual]) cancelarBusca(BUSCAS[telaAtual])
  document.querySelectorAll('.tela').forEach((x) => x.classList.remove('ativa'))
  const secao = $(`tela-${tela}`)
  secao.classList.add('ativa')
  telaAtual = tela
  rastro('navegacao', tela)
  sentry((S) => S.setTag('tela', tela))
  window.scrollTo(0, 0)
  if (push) history.pushState({ tela }, '', tela === 'home' ? '#' : `#${tela}`)
  // foco vai pro cabeçalho da tela nova, senão ele fica no botão que acabou de
  // virar display:none e o teclado perde o lugar
  secao.querySelector('[data-cabeca]')?.focus({ preventScroll: true })
  if (mudou && BUSCAS[tela]) buscar($(BUSCAS[tela].input).value.trim(), BUSCAS[tela])
}

document.querySelectorAll('[data-vai]').forEach((b) => {
  b.addEventListener('click', () => {
    if (b.dataset.intencao) aplicarIntencao(b.dataset.intencao)
    // o botão Voltar empilhava entrada nova: o histórico virava [#, #agora, #]
    // e o gesto de voltar do iPhone levava DE VOLTA pra tela de onde ele saiu
    if (b.classList.contains('voltar') && history.length > 1 && telaAtual !== 'home') {
      history.back()
      return
    }
    mostrar(b.dataset.vai)
  })
})

// sem o fallback pro hash, o atalho do manifest ("/#agora") com o app JÁ aberto
// dispara popstate com state nulo e cai na home em vez da tela pedida
window.addEventListener('popstate', (e) =>
  mostrar(e.state?.tela ?? location.hash.replace('#', '') ?? 'home', { push: false }))

// ── Estado compartilhado ─────────────────────────────────────────────────────
let mapaHoje = []
let minhas = []
let salas = []
let cfg = {}
let totalAlunos = null
let pronto = null
let mapaCarregado = false
// Pós-graduação. O servidor manda os últimos 7 dias da planilha (0030), o dia
// mais recente primeiro. `posHoje` é só o dia mais recente, que é o que a tela da
// graduação mostra; `posSemana` é tudo, para o modo pós.
let posSemana = []
let posHoje = []
let posRecebida = false     // antes da primeira resposta, "vazia" seria chute
function guardarPos(linhas) {
  posRecebida = true
  posSemana = linhas ?? []
  const ultimo = posSemana[0]?.data_fonte
  posHoje = posSemana.filter((r) => r.data_fonte === ultimo)
}

// ── Rede ─────────────────────────────────────────────────────────────────────
// Rede de celular pendura requisição sem avisar, e sem teto de tempo a tela
// ficava em fantasma pra sempre: foi assim que, em aula do Osmar às 10:59, a
// busca respondeu "sem aula hoje" pra uma aula que estava acontecendo. O teto
// existia só no boot; as outras quinze chamadas do arquivo não tinham nenhum.
async function comTeto(p, ms = 9000, aoEstourar) {
  let timer
  try {
    return await Promise.race([
      p,
      new Promise((_, falha) => { timer = setTimeout(() => {
        aoEstourar?.()
        falha(new Error('tempo esgotado'))
      }, ms) }),
    ])
  } finally { clearTimeout(timer) }
}

// Erro do servidor vira frase que o aluno entende. Sem isto o app chamava tudo
// de "você já tem essa matéria nesse dia", inclusive sessão expirada.
function erroLegivel(e) {
  const c = e?.code ?? ''
  // PostgREST devolve falha de transporte como objeto, com HTTP 0.
  if (e?.status === 0 && !c) return { tipo: 'rede', msg: 'Sem conexão com o servidor. Tenta de novo.' }
  if (c === '23505') return { tipo: 'duplicado', msg: 'Isso já está na sua lista.' }
  // permissão ANTES de sessão: recusa de RLS também chega com 403
  if (c === '42501') return { tipo: 'permissao', msg: 'Sua conta não tem permissão pra isso.' }
  // PGRST301 é token ilegível e PGRST303 é token vencido ou fora do relógio.
  // 403 não entra: é permissão, e mandar a pessoa logar de novo não resolve
  if (c === 'PGRST301' || c === 'PGRST303' || e?.status === 401) {
    return { tipo: 'sessao', msg: 'Sua sessão expirou. Entra de novo.' }
  }
  // quota por aluno (migration 0016): a mensagem já vem escrita pro aluno ler,
  // e é a única do banco que a tela mostra como veio
  if (c === 'P0001') return { tipo: 'limite', msg: e?.message || 'Você chegou no limite.' }
  if (c === '23514' || c === '23502') return { tipo: 'invalido', msg: 'Dado inválido.' }
  return { tipo: 'servidor', msg: 'Sem resposta do servidor. Tenta de novo.' }
}

// Toda ida ao servidor passa por aqui: teto de tempo, erro classificado, e
// nenhuma promessa solta morrendo em silêncio no console.
// Nível de cada tipo no Sentry. `duplicado` e `limite` são o banco dizendo não
// a um pedido legítimo de recusar, então entram só como info, pra contar.
const NIVEL_ERRO = {
  servidor: 'error', invalido: 'error', permissao: 'error', offline: 'error',
  rede: 'warning', sessao: 'warning', duplicado: 'info', limite: 'info',
}

// `op` dá nome à chamada quando ela não é um builder do PostgREST (functions)
function nomeDaChamada(q, op) {
  if (op) return op
  try {
    const caminho = q?.url?.pathname?.replace(/^\/rest\/v1\//, '')
    if (caminho) return `${q.method ?? 'GET'} ${caminho}`
  } catch { /* builder de outra versão */ }
  return 'desconhecida'
}

function reportarChamada(erro, cru, rota, ms) {
  if (erro.tipo === 'rede' && redeInstavel()) {
    rastro('rede', 'chamada sem rede', { rota, motivo: String(cru?.message ?? cru) }, 'warning')
    return
  }
  reportar(cru instanceof Error ? cru : null, {
    msg: `chamar ${erro.tipo}: ${rota}${cru?.code ? ` (${cru.code})` : ''}`,
    nivel: NIVEL_ERRO[erro.tipo] ?? 'error',
    chave: `chamar|${erro.tipo}|${cru?.code ?? ''}|${rota}`,
    tags: { 'chamar.tipo': erro.tipo, 'chamar.rota': rota, 'chamar.codigo': cru?.code ?? 'nenhum' },
    extra: {
      mensagem_na_tela: erro.msg, teto_ms: ms,
      codigo: cru?.code, mensagem: cru?.message, detalhes: cru?.details, dica: cru?.hint,
      status: cru?.status ?? cru?.context?.status,
    },
  })
}

// `repete` e `quieto` são pra escrita idempotente e sem tela, que hoje é só o
// `touch_ultimo_acesso`: gravar a mesma hora duas vezes não duplica nada, e
// quando a rede não entrega o aluno não vê nem perde coisa alguma, porque o
// próximo evento de auth tenta de novo. Um teto estourado ali virava evento
// (IBSALA-1P, iPhone, uma vez). Recusa do servidor continua reportada.
async function chamar(q, ms = 9000, op, sinal, { repete = false, quieto = false } = {}) {
  const rota = nomeDaChamada(q, op)
  const cancelado = () => ({ data: null, error: { tipo: 'cancelado' } })
  if (sinal?.aborted) return cancelado()
  if (!sb) {
    const erro = { tipo: 'offline', msg: 'O app não carregou por completo.' }
    reportarChamada(erro, null, rota, ms)
    return { data: null, error: erro }
  }
  // Cancelamento de verdade, não só parar de esperar. O `Promise.race` sozinho
  // abandonava a espera e deixava a requisição VIVA: uma escrita que chega no
  // servidor depois do teto vira linha duplicada quando o aluno toca de novo,
  // que é exatamente o caso do cadastro de matéria em rede de celular.
  // Cada tentativa tem o próprio controlador: o builder do PostgREST dispara um
  // fetch novo a cada `then`, e o abort da primeira não pode matar a segunda.
  const umaVez = async () => {
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null
    const abortar = () => ctrl?.abort()
    sinal?.addEventListener('abort', abortar, { once: true })
    if (sinal?.aborted) abortar()
    if (ctrl && typeof q?.abortSignal === 'function') q = q.abortSignal(ctrl.signal)
    try { return await comTeto(Promise.resolve(q), ms, abortar) }
    finally { sinal?.removeEventListener('abort', abortar) }
  }
  // Só leitura repete, e só depois de ESTOURO do teto. O iPhone pendura a
  // primeira requisição quando a aba volta do segundo plano e a seguinte passa
  // (IBSALA-14 e IBSALA-17, 27 minutos depois do boot). `Failed to fetch` fica
  // de fora: o supabase-js já repete GET três vezes sozinho (1, 2 e 4 s), e
  // repetir por cima dobrava a espera até o erro, de 7 pra 14 s. Escrita não
  // entra: é a linha duplicada do parágrafo de cima.
  const leitura = repete || (!op && (q?.method ?? 'GET') === 'GET')

  let r
  try {
    try {
      r = await umaVez()
    } catch (e) {
      if (sinal?.aborted) return cancelado()
      if (!leitura) throw e
      rastro('rede', 'leitura repetida', { rota, motivo: String(e?.message ?? e) }, 'warning')
      r = await umaVez()
    }
    // "JWT issued at future": o token saiu do Auth um instante antes do relógio
    // do gateway (IBSALA-18, 1 s depois do boot). É recusa na porta, antes de o
    // banco executar qualquer coisa, então repetir vale até pra escrita. O
    // mesmo código cobre token VENCIDO, que esperar não cura: esse não repete.
    if (sinal?.aborted) return cancelado()
    if (r?.error?.code === 'PGRST303' && /future/i.test(r.error.message ?? '')) {
      await new Promise((ok) => setTimeout(ok, 1500))
      if (sinal?.aborted) return cancelado()
      r = await umaVez()
    }
  } catch (e) {
    if (sinal?.aborted) return cancelado()
    const erro = { tipo: 'rede', msg: 'Sem resposta do servidor. Tenta de novo.' }
    if (quieto) rastro('rede', 'chamada de fundo sem resposta', { rota, motivo: String(e?.message ?? e) }, 'warning')
    else reportarChamada(erro, e, rota, ms)
    return { data: null, error: erro }
  }
  if (sinal?.aborted) return cancelado()
  if (r?.error) {
    // o status HTTP mora em `r.status`, fora do objeto de erro: sem juntar os
    // dois, sessão vencida sem código caía em "Sem resposta do servidor"
    const cru = { ...r.error, status: r.error.status ?? r.status, message: r.error.message }
    const erro = erroLegivel(cru)
    reportarChamada(erro, cru, rota, ms)
    return { data: null, error: erro }
  }
  return { data: r?.data ?? null, error: null }
}

// Botão que faz rede fica travado enquanto espera. Nenhum ficava: dois toques
// viravam duas matérias, duas reclamações, dois logins do Google.
async function ocupado(btn, tarefa) {
  if (!btn || btn.disabled) return
  btn.disabled = true
  btn.setAttribute('aria-busy', 'true')
  try {
    return await tarefa()
  } finally {
    btn.disabled = false
    btn.removeAttribute('aria-busy')
  }
}

// ── Faculdade agora ──────────────────────────────────────────────────────────
// Duas cargas simultâneas escreviam o mesmo estado sem ordem: o aluno tocava
// "Tentar de novo", a tela pintava certo, e 9s depois a chamada velha estourava
// o teto e chamava falhaNoMapa(), apagando a tela boa.
let seqAgora = 0
let ctrlAgora = null

// Aparelho sem rede, ou que acabou de trocar de rede, não é falha do app. Os três
// eventos da IBSALA-17 vieram 15 s depois de um `online`, com as duas tentativas
// estourando o teto, e a IBSALA-S é o iPhone devolvendo "Load failed" na hora.
// O poll tenta de novo sozinho; fica no rastro e não vira evento.
const ASSENTAR_REDE_MS = 30 * 1000
let redeMudouEm = 0
function redeInstavel() {
  if (typeof document !== 'undefined' && document.hidden) return true
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return true
  return Date.now() - redeMudouEm < ASSENTAR_REDE_MS
}

// Uma resposta no lugar de quatro.
//
// O boot pedia mapa, salas, config e total em quatro requisições e repetia as
// quatro a cada 5 minutos: 22,3 KiB por carga, medidos em 27/08. Nada disso é
// pessoal, então cabe numa função só, que dá pra cachear e é o caminho único
// pro dia em que o firewall do campus obrigar a servir por ibsala.com.br.
//
// A marca que o servidor devolve NÃO é gravada aqui. Era, e resposta atrasada
// (teto estourado, ou carga mais nova já em voo) avançava `marcaEstado` sem a
// tela ter pintado aquele estado: o "Tentar de novo" seguinte recebia
// `mudou: false`, o app olhava pro mapa vazio da memória e anunciava "o mapa de
// hoje ainda não chegou", com alarme falso de captura parada no Sentry. Quem
// grava é o `carregarAgora`, depois de aplicar o estado.
//
// O desvio das quatro consultas, de quando a 0018 ainda não estava aplicada,
// saiu em 06/10/2026: a função já foi redefinida três vezes desde então, e no
// desvio a pós sumia da tela pelo resto da sessão.
let marcaEstado = null

async function estadoPublico(sinal) {
  const r = await sbPublico.rpc('estado_publico', { marca: marcaEstado }).abortSignal(sinal)
  if (r.error) throw { ...r.error, status: r.status }
  const d = r.data ?? {}
  // nada mudou desde a última carga: o mapa e as salas que já estão na memória
  // seguem valendo, e vieram só config e total
  if (d.mudou === false) {
    return { igual: true, marca: d.marca ?? null, config: d.config ?? [], total: d.total ?? null }
  }
  return {
    igual: false, marca: d.marca ?? null, mapa: d.mapa ?? [], salas: d.salas ?? [],
    pos: d.pos ?? [], config: d.config ?? [], total: d.total ?? null,
  }
}

async function carregarAgora({ ghost = false } = {}) {
  if (!sb) return              // sem bundle não há o que buscar; o aviso já está na tela
  if (ghost) {
    $('livres-num').classList.add('ghost-num')
    ghostChips($('livres-grade'))
    ghostLinhas($('board-agora'))
  }
  const meu = ++seqAgora
  ctrlAgora?.abort()
  const ctrl = new AbortController()
  ctrlAgora = ctrl
  const tentativa = async (ms) => {
    const pedido = new AbortController()
    const abortar = () => pedido.abort()
    ctrl.signal.addEventListener('abort', abortar, { once: true })
    if (ctrl.signal.aborted) abortar()
    try { return await comTeto(estadoPublico(pedido.signal), ms, abortar) }
    finally { ctrl.signal.removeEventListener('abort', abortar) }
  }
  let est
  try {
    try {
      est = await tentativa(9000)
    } catch (e) {
      // Erro com código é o servidor respondendo não, e repetir não muda nada.
      // Sem código é rede: teto estourado ou `Failed to fetch`, que no celular
      // costuma ser a primeira requisição depois de a aba acordar (IBSALA-S).
      // A RPC é POST, então o retry nativo do supabase-js (só GET) não cobre.
      // A segunda tem teto menor: rede boa responde em menos de 1 s, e rede
      // que pendura não merece 18 s de esqueleto pra admitir a falha
      if (ctrl.signal.aborted || meu !== seqAgora) return false
      if (e?.code) throw e
      rastro('rede', 'mapa repetido', { motivo: String(e?.message ?? e) }, 'warning')
      est = await tentativa(5000)
    }
  } catch (e) {
    if (ctrl.signal.aborted || meu !== seqAgora) return false
    if (!e?.code && redeInstavel()) {
      rastro('rede', 'mapa sem rede', { motivo: String(e?.message ?? e) }, 'warning')
    } else {
      // sem código é rede, que no `chamar` também é warning; error fica pro servidor
      reportar(e, {
        extra: { codigo: e?.code, mensagem: e?.message, status: e?.status },
        msg: `mapa de hoje não carregou${e?.code ? ` (${e.code})` : ''}`,
        nivel: e?.code ? 'error' : 'warning',
        chave: `mapa|${e?.code ?? e?.message ?? 'erro'}`,
      })
    }
    if (meu === seqAgora) falhaNoMapa()
    return false
  }
  if (meu !== seqAgora) return true     // resposta velha não pinta por cima da nova

  // Mapa vazio em dia útil dentro de horário de aula NÃO é "tudo livre": é o
  // mapa que ainda não chegou. A retenção apaga às 00:30 e a primeira captura
  // do dia é às 05h, e em 11/08 o app passou a madrugada inteira anunciando
  // salas livres demais e nenhuma aula.
  const mapaNovo = est.igual ? mapaHoje : est.mapa
  const diaUtil = agoraBRT().getDay() >= 1 && agoraBRT().getDay() <= 5
  if (!mapaNovo.length && diaUtil && slotAtual()) {
    // A captura marca a planilha zerada de propósito (fim de semestre, feriado,
    // recesso): com a marca de hoje, a fonte está sem aula, não parada
    const cap = est.config.find((r) => r.key === 'ultima_captura')?.value
    const zerada = cap?.motivo === 'planilha vazia' && !!cap?.em &&
      new Date(cap.em).toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' }) === hojeISO()
    // sem a marca, é o sintoma da captura parada (11/08: madrugada inteira sem mapa)
    if (!zerada) {
      reportar(null, { msg: 'mapa de hoje vazio em horário de aula', nivel: 'warning', chave: 'mapa-vazio' })
    }
    // A pós é outra planilha e não depende deste mapa: em 10/12/2026 a da
    // graduação zerou no fim do semestre, este retorno saía antes de guardar a
    // pós, e a coordenadora viu a pós sumir do app com 8 aulas capturadas.
    if (!est.igual) {
      salas = est.salas
      guardarPos(est.pos)
    }
    falhaNoMapa({ vazio: true, zerada })
    pintarPos()
    return false
  }

  $('agora-falha').hidden = true
  $('busca-sem-mapa').hidden = true
  mapaCarregado = true
  mapaHoje = mapaNovo
  marcaEstado = est.marca      // só agora: este estado está na memória e na tela
  if (!est.igual) {
    salas = est.salas
    guardarPos(est.pos)
  }
  // lista vazia aqui é falha da parte tolerada, não config apagada: sobrescrever
  // `cfg` com {} desligaria a trava do site sem ninguém ter mandado
  if (est.config.length) cfg = Object.fromEntries(est.config.map((r) => [r.key, r.value]))
  if (typeof est.total === 'number') totalAlunos = est.total
  aplicarTrava()
  pintarAgora()
  // "Hoje" do aluno é montado cruzando as matérias com este mapa. Quando o
  // login resolvia primeiro (rota mais curta), a tela dizia "sem sala no mapa
  // de hoje" em TODAS as matérias e nunca mais se corrigia sozinha.
  if (perfil) pintarHoje()
  return true
}

// Polling que enxerga a aba escondida.
//
// Era `setInterval` fixo de 5 min, que roda igual com o app em segundo plano:
// ~48 cargas por aluno por dia, sempre completas. Projetando 1.000 alunos, isso
// se aproximava de 22 GB em 20 dias letivos contra os 5 GB da cota Free. Aba
// escondida não pinta nada na tela, então buscar ali é egress puro.
//
// O jitter existe porque 1.000 celulares que abriram o app na mesma aula
// acordariam no mesmo segundo, e o recuo existe para não martelar um backend
// que já está respondendo mal (volta pro ritmo normal no primeiro acerto).
const POLL_BASE = 5 * 60 * 1000
const POLL_TETO = 30 * 60 * 1000
const POLL_JITTER = 30 * 1000
let pollAtraso = POLL_BASE
let pollTimer

// Na virada de horário a captura roda a cada 2 minutos (migration 0026), e
// esperar 5 aqui jogava fora a maior parte disso: é a hora em que professor
// troca de sala e o aluno está com o app aberto procurando onde ir. Fora da
// janela o ritmo segue o de 5 minutos. Busca sem mudança custa pouco, porque a
// `estado_publico` responde só `mudou: false`. Lista igual à da 0026.
const VIRADAS = ['07:30', '09:20', '09:50', '11:40', '13:30', '15:20', '15:50',
  '17:40', '18:40', '22:30'].map((h) => {
  const [hh, mm] = h.split(':').map(Number)
  return hh * 60 + mm
})
const POLL_VIRADA = 2 * 60 * 1000
const naVirada = () => {
  const dia = agoraBRT().getDay()
  if (dia < 1 || dia > 5) return false
  const m = minutosAgora()
  return VIRADAS.some((v) => Math.abs(m - v) <= 10)
}

function agendarPoll(ms = pollAtraso) {
  clearTimeout(pollTimer)
  pollTimer = setTimeout(async () => {
    // escondido: reagenda sem gastar rede. Quem traz de volta na hora é o
    // `visibilitychange`, que já estava aqui.
    if (document.hidden) { agendarPoll(); return }
    const ok = await carregarAgora()
    pollAtraso = ok ? POLL_BASE : Math.min(pollAtraso * 2, POLL_TETO)
    agendarPoll()
  }, (ms === POLL_BASE && naVirada() ? POLL_VIRADA : ms) + Math.random() * POLL_JITTER)
}

// Data, turno e contagem pro próximo slot saem do RELÓGIO, não do servidor.
// Ficavam em "—" quando a rede falhava, e o cabeçalho parecia morto sem motivo.
function pintarRelogio() {
  const slot = slotAtual()
  const d = agoraBRT()
  const min = minutosAgora()

  $('pill-data').textContent =
    `${DIAS_LONGO[d.getDay()]} · ${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}`
  $('pill-slot').textContent = slot ? SLOTS[slot].label : 'Fora de horário'

  // conta viva pro próximo slot: a tela se move sem ninguém tocar nela
  const prox = proximoSlot(min)
  const falta = prox ? prox.ini - min : null
  $('pill-troca').hidden = !(falta != null && falta <= 90)
  if (falta != null && falta <= 90) {
    $('pill-troca').textContent = falta <= 1 ? 'troca agora' : `troca em ${falta} min`
  }
}

// Mesma chave da captura (`_chave` em captura.py): sem acento, sem pontuação,
// maiúscula. A barra sobrevive porque é ela que separa as duas salas.
const chaveSala = (v) => String(v ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .toUpperCase().replace(/[().\-]/g, ' ').replace(/\s+/g, ' ').trim()

// Atributos de sala vêm do banco (migration 0025, levantamento das placas de
// 01/10/2026). Sala dedicada a um curso ganha cor própria, e o `title` diz o
// curso e o codinome em texto, porque cor sozinha não chega em leitor de tela
// nem em quem não distingue as cores. A busca passa por `chaveSala`, então
// "P2-202", "202 (P2)" e "p2 202" caem na mesma sala.
const CURSOS = { tech: 'Tech', arquitetura: 'Arquitetura', economia: 'Economia', direito: 'Direito' }
const salaPorNome = (nome) => {
  const k = chaveSala(nome)
  return salas.find((x) => chaveSala(x.sala) === k) ?? null
}
const cursoDaSala = (nome) => salaPorNome(nome)?.curso ?? null
// Os quatro laboratórios que a planilha e o corredor chamam pelo código da
// placa: a canônica segue sendo a porta (ocupação e busca não mudam), só o que
// aparece na tela troca. O 1L1 fica de fora, a planilha escreve 102. Mesma
// tabela de `supabase/functions/_shared/nome-sala.ts`, que cuida do aviso.
const PELO_CODINOME = { 217: '2L1', 207: '2L2', 315: '3L1', 307: '3L2' }
const nomeSala = (canon) => PELO_CODINOME[canon] ?? canon
function rotuloSala(nome) {
  const s = salaPorNome(nome)
  // quem aparece pelo código ganha a porta no `title`, senão ele repetiria o chip
  const apelido = s && PELO_CODINOME[s.sala] ? `Sala ${s.sala}` : s?.codinome
  return [apelido, s?.curso && `Sala de ${CURSOS[s.curso]}`].filter(Boolean).join(' · ')
}
// atributos prontos pra entrar no template do cartão
function attrCurso(nome) {
  const c = cursoDaSala(nome)
  const t = rotuloSala(nome)
  return (c ? ` data-curso="${esc(c)}"` : '') + (t ? ` title="${esc(t)}"` : '')
}

// O que entra na lista de livres: sala de aula e sala de estudo. `so_aula` é
// laboratório que recebe aula mas não fica aberto, `fechada` é secretaria, área
// técnica e afins. Sala de estudo nunca recebe aula, então a ocupação nem
// conta.
const naLista = (x) => x.modalidade === 'aula' || x.modalidade === 'estudo'
const livresFora = (ocupadas) => salas.filter((x) =>
  naLista(x) && (x.modalidade === 'estudo' || !ocupadas.has(x.sala)))

// Salas que uma linha do mapa ocupa. A captura resolve UMA canônica por linha e
// deixa `sala_canon` nulo quando o rótulo junta duas salas de verdade
// ("302/303", motivo `barra-multipla`). Em 24/09 eram 43 aulas assim, e nenhuma
// tirava sala da lista de livres: 302 e 303 apareciam livres com Arquitetura de
// Computadores dentro. Por decisão do Josh, par de salas ocupa as DUAS. Cada lado
// casa com a canônica, com o codinome da placa ("2L1" -> 217) ou com "NNN (P2)" ->
// "P2-NNN"; lado que não casa (auditório, foyer, texto solto) não ocupa nada.
// O codinome entrou em 02/10: desde que a canônica virou o número da porta, os
// códigos de laboratório são apelido, e "2L1/2L2" deixava 217 e 207 livres com
// aula dentro (o Sentry pegou pela captura, IBSALA-11).
// Listas explícitas de portas também ocupam todas, sem expandir intervalos.
function salasDaLinha(r) {
  if (r.sala_canon) return [r.sala_canon]
  const bruta = String(r.sala ?? '').trim()
  const listaNumerica = /^\d{3}(?:(?:\s*,\s*|\s+E\s+|\s+-\s+)\d{3})+$/i.test(bruta)
  if (!bruta.includes('/') && !listaNumerica) return []
  const porChave = new Map([
    ...salas.filter((x) => x.codinome).map((x) => [chaveSala(x.codinome), x.sala]),
    ...salas.map((x) => [chaveSala(x.sala), x.sala]),     // canônica ganha do codinome
  ])
  const partes = listaNumerica ? bruta.split(/\s*,\s*|\s+E\s+|\s+-\s+/i) : bruta.split('/')
  const achadas = partes.map((lado) => {
    const k = chaveSala(lado)
    const p2 = k.match(/^(\d{3}) P2\b/)
    return porChave.get(k) ?? (p2 ? porChave.get(`P2 ${p2[1]}`) : undefined)
  }).filter(Boolean)
  return [...new Set(achadas)]
}

// Ocupada é sobreposição de horário com a janela do turno, não "o turno do
// primeiro horário" (o porquê está em intervaloCobreSlot).
function livresNoSlot(chave) {
  const s = SLOTS[chave]
  if (!s) return []
  const ocupadas = new Set(mapaHoje
    .filter((r) => intervaloCobreSlot(r.horario, s))
    .flatMap(salasDaLinha))
  return livresFora(ocupadas)
}

// chips agrupados por prédio, e TODOS: cortar em 40 sem avisar escondia sala
function chipsPorPredio(livres) {
  const predios = [...new Set(livres.map((s) => s.predio))].sort()
  return predios.flatMap((p) => {
    const rot = document.createElement('span')
    rot.className = 'grupo-rotulo'
    rot.textContent = p
    const chips = livres.filter((s) => s.predio === p).map((s) => {
      const c = document.createElement('span')
      c.className = 'sala-chip'
      c.textContent = nomeSala(s.sala)
      if (s.curso) c.dataset.curso = s.curso
      const t = rotuloSala(s.sala)
      if (t) c.title = t
      return c
    })
    return [rot, ...chips]
  })
}

// O app só sabia responder "agora", e quem procura onde estudar às 19h tinha que
// esperar as 19h pra descobrir. O filtro troca a pergunta que o painel responde:
// agora, no próximo turno, até o fim do dia (a sala que dá pra ocupar e não
// sair mais) ou turno a turno. Sai tudo de `mapaHoje` e `salas`, que já estão na
// memória: nenhuma consulta nova. O cabeçalho (`pill-livres`) continua dizendo
// o agora, porque ele aparece em todas as telas.
const FILTRO_CHAVE = 'ibsala:filtro-livres'
const FILTROS = ['agora', 'proximo', 'fim', 'turnos']
let filtroLivres = 'agora'
try {
  const f = localStorage.getItem(FILTRO_CHAVE)
  filtroLivres = FILTROS.includes(f) ? f : 'agora'
} catch { /* privada */ }

// fora de horário de aula o resto do dia começa no próximo turno; depois do
// último, não há resto nenhum
function turnosDaqui() {
  const chaves = Object.keys(SLOTS)
  const inicio = slotAtual() ?? proximoSlot(minutosAgora())?.k
  return inicio ? chaves.slice(chaves.indexOf(inicio)) : []
}

// O que o número grande e a grade mostram, conforme o filtro. `livres` nulo é
// "não há o que contar" (fora de horário, dia acabado), e aí `aviso` explica.
function recorteLivres() {
  const atual = slotAtual()
  const daqui = turnosDaqui()
  if (filtroLivres === 'proximo') {
    const k = atual ? daqui[1] : daqui[0]
    if (!k) return { livres: null, rotulo: 'sem próximo turno hoje', aviso: 'Não há próximo turno hoje.' }
    return { livres: livresNoSlot(k), rotulo: `salas livres no ${SLOTS[k].label.toLowerCase()}` }
  }
  if (filtroLivres === 'fim') {
    if (!daqui.length) {
      return { livres: null, rotulo: 'as aulas de hoje acabaram', aviso: 'As aulas de hoje acabaram.' }
    }
    // livre até o fim é livre em TODOS os turnos que faltam: basta uma aula em
    // qualquer um deles para a sala sair da lista
    const ocupadas = new Set(mapaHoje
      .filter((r) => daqui.some((k) => intervaloCobreSlot(r.horario, SLOTS[k])))
      .flatMap(salasDaLinha))
    return {
      livres: livresFora(ocupadas),
      rotulo: daqui[0] === atual
        ? 'salas livres de agora até o fim do dia'
        : `salas livres do ${SLOTS[daqui[0]].label.toLowerCase()} até o fim do dia`,
      semNada: 'Nenhuma sala fica livre até o fim do dia.',
    }
  }
  if (!atual) return { livres: null, rotulo: 'fora do horário de aulas' }
  return { livres: livresNoSlot(atual), rotulo: `salas livres no ${SLOTS[atual].label.toLowerCase()}` }
}

function pintarFiltro() {
  for (const b of $('filtro-livres')?.children ?? []) {
    const ativo = b.dataset.filtro === filtroLivres
    b.classList.toggle('ativo', ativo)
    b.setAttribute('aria-checked', String(ativo))
  }
}

function pintarTurnos() {
  const box = $('livres-turnos')
  const ligado = filtroLivres === 'turnos'
  box.hidden = !ligado
  if (!ligado || !mapaCarregado) { box.replaceChildren(); return }

  const atual = slotAtual()
  const daqui = turnosDaqui()
  if (!daqui.length) {
    const p = document.createElement('p')
    p.className = 'vazio'
    p.textContent = 'As aulas de hoje acabaram. Isto volta a valer amanhã de manhã.'
    box.replaceChildren(p)
    return
  }

  box.replaceChildren(...daqui.flatMap((k) => {
    const livres = livresNoSlot(k)
    const cabeca = document.createElement('p')
    cabeca.className = 'turno-cabeca'
    cabeca.textContent = `${SLOTS[k].label}${k === atual ? ' (agora)' : ''} · ` +
      `${livres.length} ${livres.length === 1 ? 'livre' : 'livres'}`
    if (!livres.length) {
      const p = document.createElement('p')
      p.className = 'vazio'
      p.textContent = 'Nenhuma sala livre neste turno.'
      return [cabeca, p]
    }
    const grade = document.createElement('div')
    grade.className = 'grade-salas'
    grade.replaceChildren(...chipsPorPredio(livres))
    return [cabeca, grade]
  }))
}

function pintarAgora() {
  pintarRelogio()
  const slot = slotAtual()
  const min = minutosAgora()

  const livres = slot ? livresNoSlot(slot) : []
  const recorte = recorteLivres()

  $('livres-num').classList.remove('ghost-num')
  $('livres-num').textContent = recorte.livres ? recorte.livres.length : '–'
  $('livres-rotulo').textContent = recorte.rotulo
  $('pill-livres').textContent = slot ? `${livres.length} livres` : `${salas.filter(naLista).length} salas`
  vulto('pill-livres', false)
  if (slot) gravarCasca({ livres: livres.length })

  const grade = $('livres-grade')
  const aviso = recorte.aviso ??
    (recorte.livres && !recorte.livres.length ? recorte.semNada ?? 'Nenhuma sala livre neste turno.' : null)
  $('livres-vazio').hidden = !aviso
  if (aviso) $('livres-vazio').textContent = aviso
  grade.replaceChildren(...chipsPorPredio(recorte.livres ?? []))
  pintarFiltro()
  pintarTurnos()

  grade.removeAttribute('aria-busy')
  $('board-agora').removeAttribute('aria-busy')

  const rolando = []
  const vistos = new Set()
  for (const r of mapaHoje) {
    if (!intervaloContem(r.horario, min)) continue
    const k = [r.horario, r.sala, r.disciplina, r.turma, r.professor].join('|')
    if (vistos.has(k)) continue
    vistos.add(k)
    rolando.push(r)
  }
  rolando.sort(porHorario)
  $('board-agora').replaceChildren(...rolando.map((r) => li(`
    <span class="disc">${esc(r.disciplina || 'Reserva')}</span>
    <span class="sala"${attrCurso(chipSala(r))}>${esc(nomeSala(chipSala(r)))}</span>
    <span class="meta">${esc(r.turma)} · ${esc(r.professor)} · ${esc(r.horario)}</span>`)))
  $('agora-vazio').hidden = rolando.length > 0
  pintarPos()

  // quantos já usam: prova social pra quem chega pelo QR code sem conta
  $('pill-alunos').hidden = !totalAlunos
  if (totalAlunos) {
    $('pill-alunos').textContent = `${totalAlunos} ${totalAlunos === 1 ? 'aluno' : 'alunos'}`
    vulto('pill-alunos', false)
    gravarCasca({ alunos: totalAlunos })
  }

  // frescor à vista: número sem hora não diz se é de agora ou das 3 da manhã
  const cap = cfg.ultima_captura
  const em = cap?.em
  const quando = em ? new Date(em) : null
  const valido = quando && !isNaN(quando)
  $('pill-frescor').hidden = !valido
  if (valido) {
    const tz = { timeZone: 'America/Sao_Paulo' }
    const hora = quando.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', ...tz })
    // hora sem data parece recente: às 8h da manhã a pill dizia "mapa de 22:40"
    // e nada avisava que aquilo era da véspera
    const deHoje = quando.toLocaleDateString('sv-SE', tz) === hojeISO()
    $('pill-frescor').textContent = deHoje
      ? `mapa de ${hora}`
      : `mapa de ${quando.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', ...tz })}, ${hora}`
    $('pill-frescor').classList.toggle('pill-ouro', !deHoje)
    $('pill-frescor').classList.toggle('pill-fraco', deHoje)
    vulto('pill-frescor', false)
    gravarCasca({ frescor: $('pill-frescor').textContent })
  }
}

function falhaNoMapa({ vazio = false, zerada = false } = {}) {
  mapaCarregado = false
  marcaEstado = null                    // a próxima carga pede o mapa inteiro
  pintarRelogio()                       // data e turno não dependem do servidor
  $('agora-falha').hidden = false
  $('agora-falha').firstChild.textContent = zerada
    ? 'A planilha da graduação está sem aula hoje (fim de semestre, feriado ou ' +
      'recesso). A pós continua no switch do rodapé. '
    : vazio
    ? 'O mapa de hoje ainda não chegou da planilha da faculdade. Ele é capturado ' +
      'às 5h e, das 7h em diante, de 20 em 20 minutos. '
    : 'Não deu pra carregar o mapa de hoje. Se você está na rede da faculdade, ' +
      'ela pode estar bloqueando o servidor do app: tenta pelo 4G ou 5G. '
  $('livres-num').classList.remove('ghost-num')
  $('livres-num').textContent = '–'
  $('livres-rotulo').textContent = zerada
    ? 'planilha da graduação sem aula hoje'
    : vazio
    ? 'o mapa de hoje ainda não chegou'
    : 'não deu pra saber quais salas estão livres'
  $('pill-livres').textContent = 'sem mapa'
  $('livres-grade').replaceChildren()
  // sem mapa, sala nenhuma pode ser dita livre: as seções por turno somem junto
  pintarTurnos()
  $('board-agora').replaceChildren()
  $('agora-vazio').hidden = true
  $('busca-sem-mapa').hidden = false
  if (perfil) pintarHoje()
  if (!zerada) toast(vazio ? 'O mapa de hoje ainda não chegou.' : 'Não deu pra carregar o mapa de hoje.')
}

// switch Graduação/Pós do rodapé. `?.`: index.html velho em cache sem o botão
// não pode derrubar o resto do arquivo (ver o gotcha do listener sem guarda)
{
  const sw = $('modo-switch')
  if (sw) {
    sw.setAttribute('aria-checked', String(modo === 'pos'))
    sw.addEventListener('click', () => {
      modo = aplicarModo(modo === 'pos' ? 'grad' : 'pos')
      sw.setAttribute('aria-checked', String(modo === 'pos'))
      pintarPos()
      toast(modo === 'pos' ? 'Modo pós-graduação.' : 'Modo graduação.')
    })
  }
}

// escolha de tela, então mora no aparelho, igual ao tema
for (const b of $('filtro-livres')?.children ?? []) {
  b.addEventListener('click', () => {
    filtroLivres = b.dataset.filtro
    try { localStorage.setItem(FILTRO_CHAVE, filtroLivres) } catch { /* privada */ }
    if (mapaCarregado) pintarAgora()
    else pintarFiltro()
  })
}
pintarFiltro()

on('btn-retry', 'click', (e) =>
  ocupado(e.currentTarget, () => (pronto = carregarAgora({ ghost: true }))))
// handler em JS, nunca onclick inline: a CSP não tem 'unsafe-inline' em
// script-src e handler inline morre calado (foi assim que a Inter não carregava).
// Por atributo e não por id porque agora são dois botões iguais, um em cada tela
// de busca, e `on()` só alcança um id por vez.
document.querySelectorAll('[data-recarregar]').forEach((b) =>
  b.addEventListener('click', () => location.reload()))

// ── Trava do site (o botão do admin agora vale de verdade) ───────────────────
function aplicarTrava() {
  const bloqueado = cfg.travado === true && perfil?.role !== 'admin'
  const mudou = $('bloqueio').hidden === bloqueado
  $('bloqueio').hidden = !bloqueado
  document.body.classList.toggle('bloqueado', bloqueado)
  if (bloqueado && mudou) {
    window.scrollTo(0, 0)
    // o main some inteiro: sem isto o foco fica num botão que virou display:none
    $('bloqueio').querySelector('.bloqueio-card')?.focus({ preventScroll: true })
  }
}

// ── Busca na planilha (duas telas, um motor) ─────────────────────────────────
// A mesma busca serve a Planilha dinâmica (consulta pura) e a Adicionar
// disciplinas (monta a grade). O que separa as duas é `adicionar`: sem ele o
// resultado não ganha pílula de dia nem botão, e a tela vira só leitura.
// Cada tela tem seu contador de sequência, senão digitar numa cancela a outra.
const BUSCAS = {
  buscar: {
    input: 'busca-input', retry: 'btn-busca-retry', lista: 'busca-lista',
    dica: 'busca-dica', falha: 'busca-falha', semMapa: 'busca-sem-mapa',
    vazio: 'busca-vazio', status: 'busca-status', adicionar: false, seq: 0,
  },
  materias: {
    input: 'adicionar-input', retry: 'btn-adicionar-retry', lista: 'adicionar-lista',
    dica: 'adicionar-dica', falha: 'adicionar-falha', semMapa: 'adicionar-sem-mapa',
    vazio: 'adicionar-vazio', status: 'adicionar-status', adicionar: true, seq: 0,
  },
}

// Cancelar também o debounce: sair antes dos 300 ms não deve iniciar uma
// consulta numa tela escondida. A sequência impede a resposta antiga de pintar.
function cancelarBusca(tela) {
  clearTimeout(tela.timer)
  ++tela.seq
  tela.ctrl?.abort()
}

for (const tela of Object.values(BUSCAS)) {
  on(tela.input, 'input', (e) => {
    cancelarBusca(tela)
    const termo = e.target.value.trim()
    tela.timer = setTimeout(() => buscar(termo, tela), 300)
  })
  on(tela.retry, 'click', (e) =>
    ocupado(e.currentTarget, () => buscar($(tela.input).value.trim(), tela)))
}

// `sala_canon` entra: o placeholder promete busca por sala, mas só o rótulo cru
// da planilha era olhado, então procurar "P2-202" (o número que está na porta)
// não achava nada
const bate = (r, alvo) => [r.disciplina, r.professor, r.codigo, r.sala, r.sala_canon,
  nomeSala(r.sala_canon), r.turma]
  .some((v) => String(v ?? '').toLowerCase().includes(alvo))

const aspasPostgrest = (v) => `"${String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`

async function buscar(termo, tela) {
  cancelarBusca(tela)
  const meu = tela.seq
  const ctrl = new AbortController()
  tela.ctrl = ctrl
  const lista = $(tela.lista)
  $(tela.falha).hidden = true
  if (termo.length < 2) {
    lista.replaceChildren()
    $(tela.vazio).hidden = true
    $(tela.semMapa).hidden = true
    $(tela.dica).hidden = false
    return
  }
  $(tela.dica).hidden = true
  // sem o bundle não existe busca: antes disto a dica sumia ao digitar, o
  // `sb.from` lançava, e sobravam quatro esqueletos pulsando pra sempre
  if (!sb) {
    lista.replaceChildren()
    $(tela.vazio).hidden = true
    $(tela.falha).hidden = false
    return
  }
  ghostLinhas(lista, 4)
  await pronto            // sem isto a primeira busca da sessão marca tudo "sem aula hoje"
  if (meu !== tela.seq) return

  const alvo = termo.toLowerCase()
  // 1) o mapa de hoje responde onde e quando, inclusive reserva sem código
  //    (evento no auditório não existe no catálogo, então nada achava)
  const deHoje = mapaHoje.filter((r) => bate(r, alvo))
  const vistos = new Set()
  const linhasHoje = []
  for (const r of deHoje) {
    const k = [r.horario, r.sala, r.disciplina, r.turma, r.professor].join('|')
    if (vistos.has(k)) continue
    vistos.add(k)
    linhasHoje.push(r)
  }
  linhasHoje.sort(porHorario)
  const codigosHoje = new Set(deHoje.map((r) => r.codigo).filter(Boolean))

  // 2) catálogo cobre quem não tem aula hoje (289 disciplinas contra 99 no mapa)
  // O `.or()` do PostgREST é montado como TEXTO, então vírgula, ponto e
  // parêntese digitados na busca mudavam a expressão do filtro (o mínimo era
  // erro 400 em quem buscasse "PA: INTRO, DIREITO"). Valor entre aspas resolve.
  const t = aspasPostgrest(`%${termo}%`)
  const { data, error } = await chamar(sbPublico.from('disciplinas_historico')
    .select('codigo,turma,disciplina,professor')
    .or(`disciplina.ilike.${t},professor.ilike.${t},codigo.ilike.${t}`)
    .limit(30), 9000, undefined, ctrl.signal)
  if (meu !== tela.seq) return
  // o `return` seco deixava os quatro esqueletos pulsando pra sempre e o toast
  // sumia em 3,2s: o aluno ficava olhando um fantasma sem explicação nenhuma
  if (error) {
    lista.replaceChildren()
    $(tela.vazio).hidden = true
    $(tela.semMapa).hidden = true
    $(tela.falha).hidden = false
    return
  }
  const semAulaHoje = (data ?? []).filter((r) => !codigosHoje.has(r.codigo))
    .sort((a, b) => String(a.disciplina).localeCompare(String(b.disciplina), 'pt-BR'))

  // a pós entra na busca por disciplina, professor e curso. Não entra na tela de
  // Adicionar disciplinas: a fonte não tem código estável nem dia e horário, e
  // matéria pessoal sem isso não vira aviso nenhum
  const daPos = tela.adicionar
    ? []
    : (modo === 'pos' ? posSemana : posHoje).filter((r) => [r.disciplina, r.professor, r.curso, r.sala, nomeSala(r.sala)]
        .some((v) => semAcentoJs(v).includes(semAcentoJs(termo))))

  const cards = [
    ...linhasHoje.map((r) => cardAula(r, tela)),
    ...daPos.map(cardPos),
    ...semAulaHoje.map((r) => cardCatalogo(r, tela)),
  ]
  lista.removeAttribute('aria-busy')
  lista.replaceChildren(...cards)
  $(tela.status).textContent = cards.length
    ? `${cards.length} ${cards.length === 1 ? 'resultado' : 'resultados'}`
    : 'nada encontrado'
  $(tela.vazio).hidden = cards.length > 0
  // sem mapa carregado a busca NÃO afirma nada sobre hoje: dizer "sem aula hoje"
  // pra aula que está acontecendo é pior que dizer "não sei"
  $(tela.semMapa).hidden = mapaCarregado || cards.length === 0
}

// A pós entra como INFORMAÇÃO do dia, nunca como ocupação.
//
// A planilha da coordenação da pós não tem coluna de horário (conferido em
// 27/08), e sem horário nenhuma linha pode dizer em qual dos seis slots a sala
// está ocupada. Por isso `livresNoSlot` continua olhando só o `mapaHoje`: nada
// daqui tira sala da lista de livres.
//
// Desde 24/09 o bloco mostra TUDO o que a planilha tem, qualquer que seja a data
// escrita nela (migration 0024). Esconder planilha de outro dia deixava o aluno
// sem saber se a pós não tinha aula ou se a fonte estava parada; agora a data
// vai no título quando não é a de hoje, e cada um decide o que fazer com ela.
function dataPos(r) {
  const d = r?.data_fonte
  if (!d || d === hojeISO()) return null
  const [, mes, dia] = String(d).split('-')
  return dia && mes ? `${dia}/${mes}` : null
}

function pintarPos() {
  const bloco = $('bloco-pos')
  if (!bloco) return
  bloco.hidden = !posHoje.length
  // IBSALA-R (30/09): index.html de antes do #79, sem o `pos-titulo`, rodando
  // este app.js. O título é enfeite; o quadro da pós não pode morrer por ele.
  const titulo = $('pos-titulo')
  const velha = dataPos(posHoje[0])
  if (titulo) {
    titulo.textContent = velha
      ? `Pós-graduação · planilha de ${velha}`
      : 'Pós-graduação hoje'
  }
  // o título já diz de que dia é a planilha: o cartão não repete
  $('board-pos').replaceChildren(...posHoje.map((r) => cardPos({ ...r, data_fonte: null })))
  pintarPosSemana()
}

// "seg., 08/12" a partir de "2026-12-08", sem passar por fuso: a data é a
// escrita na planilha, não um instante
function rotuloDia(iso) {
  const [a, m, d] = String(iso).split('-').map(Number)
  if (!a || !m || !d) return String(iso ?? '')
  const semana = ['dom.', 'seg.', 'ter.', 'qua.', 'qui.', 'sex.', 'sáb.'][new Date(Date.UTC(a, m - 1, d)).getUTCDay()]
  const rotulo = `${semana}, ${String(d).padStart(2, '0')}/${String(m).padStart(2, '0')}`
  return iso === hojeISO() ? `Hoje, ${rotulo}` : rotulo
}

function pintarPosSemana() {
  const dias = $('pos-semana-dias')
  if (!dias) return
  const grupos = new Map()
  for (const r of posSemana) {
    if (!grupos.has(r.data_fonte)) grupos.set(r.data_fonte, [])
    grupos.get(r.data_fonte).push(r)
  }
  const blocos = []
  for (const [data, linhas] of grupos) {
    const h = document.createElement('h2')
    h.className = 'pos-dia'
    h.textContent = rotuloDia(data)
    const n = document.createElement('span')
    n.className = 'pill'
    n.textContent = `${linhas.length} ${linhas.length === 1 ? 'aula' : 'aulas'}`
    h.append(n)
    const ol = document.createElement('ol')
    ol.className = 'board'
    // dentro do grupo o dia já está no título: o cartão não repete a data
    ol.replaceChildren(...linhas.map((r) => cardPos({ ...r, data_fonte: null })))
    blocos.push(h, ol)
  }
  dias.replaceChildren(...blocos)
  const vazia = $('pos-semana-vazia')
  if (vazia) vazia.hidden = posSemana.length > 0 || !posRecebida
}

// vermelho E etiqueta: cor sozinha não chega em leitor de tela, não chega em
// quem não distingue vermelho, e aqui vermelho já significa erro
function cardPos(r) {
  const el = li(`
    <span class="disc"><span class="tag-pos">PÓS</span>${esc(r.disciplina || 'Aula da pós')}</span>
    <span class="sala">${esc(nomeSala(r.sala) || (r.modalidade === 'remoto' ? 'Remoto' : '—'))}</span>
    <span class="meta">${esc(nomeCurto(r.professor))}</span>
    <span class="curso">${esc(r.curso || 'Pós-graduação')}${dataPos(r) ? ` · planilha de ${dataPos(r)}` : ''}</span>`)
  el.dataset.origem = 'pos'
  metaEnxuta(el, [r.curso, r.professor, nomeSala(r.sala)].filter(Boolean).join(' · '))
  return el
}

// O chip mostra a sala CANÔNICA quando o repertório resolveu, e o rótulo cru da
// planilha desce pra meta. Rótulo cru pode ser gigante
// ("207 (P2) LAB.PROJETOS ELETRICOS/206 (P2)") e, dentro de um chip, engolia a
// linha inteira: a disciplina saía uma letra por linha no celular.
const chipSala = (r) => r.sala_canon || r.sala || '—'

// o curso da pós vem em caixa alta e com acento ("LLM EM DIREITO TRIBUTÁRIO"),
// e quem busca digita minúsculo e sem acento
const semAcentoJs = (v) => String(v ?? '').normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '').toLowerCase()

// A meta da linha estourava em duas e três alturas no celular: "hoje · 07:30/09:20
// · 4 ENG/4 E.COMP · SERGIO LUIZ ARAUJO VIEIRA" não cabe em 390px de jeito
// nenhum. Encurtar é melhor que deixar quebrar, e o texto inteiro fica no `title`
// pra quem quiser conferir. O `hoje ·` some porque o cartão já está na lista de
// hoje. Nada disto toca no que a busca CASA: `bate()` continua olhando o campo
// cru da planilha.
function nomeCurto(nome) {
  const partes = String(nome ?? '').trim().split(/\s+/).filter(Boolean)
  if (partes.length < 2) return partes[0] ?? ''
  return `${partes[0][0]}. ${partes[partes.length - 1]}`
}
// "4 ENG/4 E.COMP" é a mesma turma escrita duas vezes, uma por curso
const turmaCurta = (t) => String(t ?? '').split('/')[0].trim()

// a meta cabe numa linha só, com reticências quando não couber, e o texto
// completo vai no title
function metaEnxuta(el, completa) {
  const span = el.querySelector('.meta')
  if (!span) return el
  span.classList.add('meta-1l')
  span.title = completa
  return el
}

// `tela.adicionar` é o que separa consulta de cadastro: na Planilha dinâmica o
// cartão é só informação, e o bloco de pílulas só existe na tela de Adicionar
// disciplinas. O `perfil` continua sendo exigido porque insert sem sessão o
// banco recusa, e um botão que sempre falha é pior que botão nenhum.
function cardAula(r, { adicionar } = {}) {
  const el = li(`
    <span class="disc">${esc(r.disciplina || 'Reserva')}</span>
    <span class="sala"${attrCurso(chipSala(r))}>${esc(nomeSala(chipSala(r)))}</span>
    <span class="meta">${esc(r.horario)} · ${esc(turmaCurta(r.turma))} · ${esc(nomeCurto(r.professor))}</span>`)
  metaEnxuta(el, `hoje · ${r.horario} · ${r.turma} · ${r.professor}`)
  if (adicionar && perfil && r.codigo) el.append(acoesAdicionar(r))
  return el
}

function cardCatalogo(r, { adicionar } = {}) {
  const situacao = mapaCarregado ? 'sem aula hoje' : 'mapa de hoje indisponível'
  // sem o quadrado cinza com traço: aqui ele não significava nada (a meta já diz
  // "sem aula hoje") e ainda deixava a lista com dois tratamentos de sala lado a
  // lado. No "Hoje" ele fica, porque lá o traço quer dizer "sua aula é agora e eu
  // não sei a sala", que é informação de verdade.
  const el = li(`
    <span class="disc">${esc(r.disciplina)}</span>
    <span class="meta">${situacao} · ${esc(turmaCurta(r.turma))} · ${esc(nomeCurto(r.professor))}</span>`)
  metaEnxuta(el, `${situacao} · ${r.turma} · ${r.professor} · ${r.codigo}`)
  if (adicionar && perfil) el.append(acoesAdicionar(r))
  return el
}

// A pílula É a ação: tocar no dia adiciona a matéria naquele dia, sem segundo
// toque. Antes eram dois passos (escolher o dia, confirmar num botão que dizia
// "Adicionar na QUI"), e com seis pílulas mais o botão cada resultado da lista
// ocupava quatro alturas no celular. O que já está na sua lista aparece marcado
// ANTES de você tentar (o aviso de duplicado só chegava depois da ida ao
// servidor). Tirar dia é só em Minhas aulas, com o × da pílula: dois lugares
// fazendo a mesma coisa é o que esta tela acabou de deixar de ser.
function acoesAdicionar(r) {
  const fila = document.createElement('span')
  fila.className = 'dias dias-escolha'

  const novos = new Set()
  const jaTem = (d) => novos.has(d) || minhas.some((m) => m.dia === d &&
    (r.codigo ? m.codigo === r.codigo : m.disciplina === r.disciplina))

  function pintar() {
    for (const p of fila.children) {
      const d = +p.dataset.dia
      const tem = jaTem(d)
      p.classList.toggle('ja-tem', tem)
      // o ✓ carrega o "já tenho" junto com a borda tracejada: dizer isso só por
      // cor mais fraca reprovava no contraste do tema claro
      p.textContent = tem ? `${DIAS[d]} ✓` : DIAS[d]
      // `aria-disabled` e não `disabled`: o atributo de verdade traz a cor cinza
      // do próprio navegador, que sai de baixo do contraste.py
      p.setAttribute('aria-disabled', String(tem))
      p.setAttribute('aria-label', tem
        ? `${DIAS_LONGO[d]}, já na sua lista`
        : `Adicionar ${r.disciplina} na ${DIAS_LONGO[d]}`)
    }
  }

  for (let d = 1; d <= 6; d++) {
    const p = document.createElement('button')
    p.type = 'button'
    p.className = 'pill-dia pill-escolha'
    p.dataset.dia = d
    p.textContent = DIAS[d]
    p.addEventListener('click', async () => {
      if (jaTem(d)) return
      // marca a pílula na hora: `carregarMinhas` é assíncrono e a fila ficaria
      // sem o ✓ numa matéria que já entrou
      if (await adicionarMateria(r, d, p)) novos.add(d)
      pintar()
    })
    fila.append(p)
  }

  pintar()
  return fila
}

// ── Conta ────────────────────────────────────────────────────────────────────
let sessao = null
let perfil = null
let perfilDesconhecido = false   // rede falhou: não dá pra afirmar que ele não tem conta
let intencao = 'entrar'

function aplicarIntencao(qual) {
  intencao = qual === 'criar' ? 'criar' : 'entrar'
  const criando = intencao === 'criar'
  $('conta-titulo').textContent = criando ? 'Criar sua conta' : 'Suas aulas, sua sala'
  $('conta-texto').textContent = criando
    ? 'Você entra com o Google, escolhe um username e monta suas matérias. Aí o IBSALA avisa a sala de cada aula antes do horário.'
    : 'Entre pra ver onde é sua próxima aula e receber aviso de sala antes de cada horário.'
  $('btn-login').textContent = criando ? 'Criar conta com Google' : 'Entrar com Google'
}

// Passo 1 é entrar, 2 é escolher username, 3 é ter pelo menos uma matéria.
// Some quando o cadastro termina, pra não virar enfeite permanente.
function pintarPassos() {
  const passo = !sessao ? 1 : (!perfil ? 2 : (minhas.length ? 0 : 3))
  $('passos').hidden = passo === 0
  for (const li of $('passos').children) {
    const n = Number(li.dataset.passo)
    li.classList.toggle('feito', n < passo)
    li.classList.toggle('atual', n === passo)
    if (n === passo) li.setAttribute('aria-current', 'step')
    else li.removeAttribute('aria-current')
  }
}

// Os botões da home nascem borrados e inertes (o do meio muda de nome conforme a
// sessão), e destravam quando o app sabe quem é você. Três gatilhos, porque
// deixar a home travada é pior que destravar cedo: sem bundle não haverá sessão
// nenhuma; o perfil resolvido é o caso normal; e o teto de tempo cobre a rede
// que pendura sem avisar, que é o mesmo motivo do `comTeto`.
function destravarMenu() {
  const menu = $('menu-home')
  if (!menu || !menu.hasAttribute('data-carregando')) return
  menu.removeAttribute('data-carregando')
  menu.removeAttribute('inert')
}
setTimeout(destravarMenu, 2500)

function mostrarConta() {
  const logado = !!(sessao && perfil)
  const cadastrando = !!(sessao && !perfil && !perfilDesconhecido)
  pintarPassos()
  $('cta-conta').hidden = logado         // logado não precisa ver "Criar conta"
  $('materias-cta').hidden = !logado
  $('conta-deslogado').hidden = !!sessao
  $('conta-cadastro').hidden = !cadastrando
  $('conta-falha').hidden = !(sessao && perfilDesconhecido)
  $('conta-logado').hidden = !logado
  // logado, os dois botões de conta colapsam num só
  $('btn-menu-entrar').textContent = logado ? `Minhas aulas (${perfil.username})` : 'Entrar'
  $('btn-menu-criar').hidden = logado
  // a próxima abertura já nasce com o menu do tamanho certo: sem isto o quarto
  // botão existia por meio segundo e sumia, empurrando a home inteira
  gravarCasca({ username: logado ? perfil.username : null })
  if (cadastrando) {
    mostrar('conta')                     // volta do OAuth cai no passo pendente
    $('username-input').focus({ preventScroll: true })
  }
  // daqui pra frente o rótulo do botão do meio é o definitivo
  destravarMenu()
}

// A tela guardava a lista de matérias e, no admin, o email de todos os alunos.
// Sair não limpava nada disso do DOM até o próximo login.
function limparDadosNaTela() {
  for (const id of ['lista-materias', 'board-hoje', 'admin-alunos', 'admin-reclamacoes']) {
    $(id).replaceChildren()
  }
  $('bloco-admin').hidden = true
}

// Duas cargas de perfil em voo (login e logout em seguida) escreviam `perfil`
// sem ordem: a resposta da conta que saiu regravava o perfil por cima do null.
let seqPerfil = 0
// Tela logada pedida pelo endereço no boot (`#ajustes`, `#materias`, `#admin`).
// O `mostrar` roda antes de o auth resolver e troca por `conta`; sem guardar o
// pedido, recarregar a página em Ajustes devolvia sempre a tela de conta.
let telaPedida = null

async function carregarPerfil() {
  const meu = ++seqPerfil
  // só o id (uuid do auth), nunca email nem username: é o que basta pra juntar
  // os eventos da mesma pessoa
  sentry((S) => {
    S.setUser(sessao ? { id: sessao.user.id } : null)
    S.setTag('logado', sessao ? 'sim' : 'nao')
  })
  if (!sessao) {
    telaPedida = null
    perfil = null
    perfilDesconhecido = false
    limparDadosNaTela()
    // sair estando em Ajustes (ou na tela de adicionar disciplina) deixava a
    // pessoa parada numa tela que só existe com conta, sem dizer por quê
    if (TELAS_LOGADO.includes(telaAtual)) mostrar('home')
    mostrarConta()
    aplicarTrava()
    return
  }
  const { data, error } = await chamar(sb.from('alunos')
    .select('id,username,email,role,bloqueado,receber_email')
    .eq('id', sessao.user.id).maybeSingle())
  if (meu !== seqPerfil) return

  // "não tenho perfil" é diferente de "não sei se tenho perfil". Com o erro
  // tratado como ausência, uma falha de rede convidava quem já tem conta a
  // criar outra, e ainda arrancava a pessoa da tela em que ela estava.
  perfilDesconhecido = !!error
  if (error) { mostrarConta(); toast(error.msg); return }

  perfil = data
  sentry((S) => S.setTag('perfil', perfil ? (perfil.role === 'admin' ? 'admin' : 'aluno') : 'sem-cadastro'))
  mostrarConta()
  aplicarTrava()
  if (perfil) {
    tocarUltimoAcesso()
    carregarMinhas()
    atualizarBotaoPush()
    $('novo-username').value = perfil.username
    $('ajustes-email').textContent = `Entrando com o Google, como ${perfil.email}.`
    $('chk-email').checked = perfil.receber_email !== false
    const adm = perfil.role === 'admin'
    $('bloco-admin').hidden = !adm
    $('btn-abrir-admin').hidden = !adm
    if (adm) carregarAdmin()
  }
  if (telaPedida) {
    const tela = telaPedida
    telaPedida = null
    // só se a pessoa não saiu da tela de conta enquanto o perfil carregava
    if (perfil && telaAtual === 'conta') mostrar(tela, { push: false })
  }
}

// Quem tem conta abre na HOME, não em "Minhas aulas". O #41 mandava direto pras
// aulas do dia e o caminho ficou pior: a home é onde estão os quatro caminhos do
// app (planilha, faculdade agora, conta) e o aluno logado perdia a entrada de
// tudo que não fosse a grade dele. O botão do menu já diz `Minhas aulas
// (username)` quando há sessão, então a grade continua a um toque.

// A 0001 promete "throttle fica no client; smart-write do v1 era 6h" e esse
// throttle nunca existiu: escrevia a cada evento de auth, inclusive no refresh
// de token de hora em hora.
let toqueEmCurso = null
async function tocarUltimoAcesso() {
  if (toqueEmCurso) return toqueEmCurso
  const chave = `ibsala:ultimo-acesso:${perfil.id}`
  try {
    const ultimo = Number(localStorage.getItem(chave) ?? 0)
    if (Date.now() - ultimo < 6 * 60 * 60 * 1000) return
  } catch { /* localStorage bloqueado: toca do mesmo jeito */ }
  toqueEmCurso = (async () => {
    const { error } = await chamar(sb.rpc('touch_ultimo_acesso'), 9000, undefined, undefined,
      { repete: true, quieto: true })
    if (!error) {
      try { localStorage.setItem(chave, String(Date.now())) } catch { /* sem armazenamento */ }
    }
  })()
  try { await toqueEmCurso } finally { toqueEmCurso = null }
}

// ── Push (avisos de sala) ────────────────────────────────────────────────────
const ehIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
const naTelaDeInicio = () =>
  window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true

function b64ParaUint8(b64) {
  const pad = '='.repeat((4 - (b64.length % 4)) % 4)
  const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'))
  return Uint8Array.from([...raw].map((c) => c.charCodeAt(0)))
}

async function subAtual() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) return null
  const reg = await serviceWorkerPronto()
  if (!reg) return null
  return reg.pushManager.getSubscription()
}

// o switch mostra ESTADO. O botão anterior descrevia a próxima ação
// ("Desativar avisos"), e pra saber se estava ligado o aluno tinha que ler.
async function atualizarBotaoPush() {
  const chk = $('chk-push')
  const rotulo = $('push-rotulo')
  const dica = $('push-dica')
  // mesma classe de falha do `on()`: HTML velho com JS novo derruba aqui também,
  // e uma promise rejeitada no meio do carregamento do perfil não ajuda ninguém
  if (!chk || !rotulo || !dica) return

  if (!('PushManager' in window)) {
    chk.disabled = true
    chk.checked = false
    rotulo.textContent = 'Avisos não suportados neste navegador'
    // a dica continuava prometendo "você recebe a sala ~50 min antes", que é o
    // contrário do que o rótulo acabou de dizer
    dica.textContent = 'Este navegador não entrega notificação. No iPhone, use o ' +
      'Safari com o app na Tela de Início; no computador, Chrome, Edge ou Firefox.'
    pintarTesteDePush()
    return
  }
  if (!await serviceWorkerPronto()) {
    chk.disabled = true
    chk.checked = false
    rotulo.textContent = 'Avisos indisponíveis neste navegador'
    dica.textContent = 'O navegador bloqueou o componente usado para entregar notificações.'
    pintarTesteDePush()
    return
  }
  // permissão negada no sistema é caminho sem saída, e o interruptor aparecia
  // habilitado e desmarcado, como se bastasse tocar: o aluno tocava, nada
  // acontecia (o requestPermission só abre diálogo quando a permissão é
  // `default`) e o toast de "negada" sumia em 3 segundos
  if ('Notification' in window && Notification.permission === 'denied') {
    chk.disabled = true
    chk.checked = false
    rotulo.textContent = 'Avisos bloqueados no sistema'
    dica.textContent = 'A permissão de notificação do IBSALA foi negada neste aparelho. ' +
      'No iPhone: Ajustes → Notificações → IBSALA. No computador: cadeado da barra de ' +
      'endereço → Notificações.'
    pintarTesteDePush()
    return
  }
  // no iPhone o subscribe só funciona com o app na Tela de Início, e sem dizer
  // isso o aluno toca, falha e não entende
  if (ehIOS && !naTelaDeInicio()) {
    chk.disabled = true
    chk.checked = false
    rotulo.textContent = 'Avisos exigem o app na Tela de Início'
    dica.textContent = 'No iPhone: botão Compartilhar do Safari → "Adicionar à Tela de Início". ' +
      'Abra o IBSALA por esse ícone e o interruptor destrava.'
    pintarTesteDePush()
    return
  }
  chk.disabled = false
  rotulo.textContent = 'Avisos neste aparelho'
  dica.textContent = 'Você recebe a sala de cada aula cerca de 1 hora antes do horário.'

  // O interruptor lia só o PushManager do navegador. Quando a linha sumia do
  // banco (o push-slot apaga a inscrição no 410) o aluno via "ligado", confiava,
  // e não recebia aviso nenhum: o app afirmando com confiança o que não sabia.
  const sub = await subAtual()
  chk.checked = !!sub && !!(await chamar(sb.from('push_subscriptions')
    .select('endpoint').eq('endpoint', sub.endpoint).maybeSingle())).data
  pintarTesteDePush()
}

// ── Aviso de teste ───────────────────────────────────────────────────────────
// O interruptor prova que a inscrição EXISTE. Nunca existiu nada que provasse
// que o aviso CHEGA: `push_subscriptions` está em 0 desde o cutover e ninguém
// nunca confirmou entrega em aparelho real. Aqui o app manda um push de verdade
// e só declara sucesso quando o service worker devolve o recado de que recebeu.
const PUSH_OK_CHAVE = 'ibsala:push-ok'
const ESPERA_TESTE = 15000
// o botão volta antes de o aviso chegar no aparelho, e dava pra disparar cinco
// seguidos: cada toque é um push de verdade saindo pro FCM
const TRAVA_TESTE = 2000
let timerTeste = null
let travadoAte = 0

function ultimoTesteOk() {
  try { return Number(localStorage.getItem(PUSH_OK_CHAVE) ?? 0) } catch { return 0 }
}

function statusTeste(texto) {
  const p = $('push-teste-status')
  if (!p) return
  p.textContent = texto
  p.hidden = !texto
}

function quandoLegivel(ms) {
  const d = new Date(ms)
  const hora = d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })
  const hoje = new Date().toDateString() === d.toDateString()
  return hoje ? `às ${hora}` : `em ${d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' })}, ${hora}`
}

function pintarTesteDePush() {
  const btn = $('btn-push-teste')
  const chk = $('chk-push')
  if (!btn || !chk) return
  // sem inscrição ligada não há o que testar, e o botão habilitado prometeria
  // uma resposta que nunca viria. A trava de 2s entra aqui também porque
  // `atualizarBotaoPush` repinta o botão no meio dela.
  btn.disabled = !chk.checked || Date.now() < travadoAte
  if (timerTeste) return
  const ok = ultimoTesteOk()
  statusTeste(ok ? `Último aviso confirmado neste aparelho ${quandoLegivel(ok)}.` : '')
}

navigator.serviceWorker?.addEventListener('message', (e) => {
  if (e.data?.tipo !== 'push-teste-recebido') return
  rastro('push', 'teste recebido no aparelho')
  clearTimeout(timerTeste)
  timerTeste = null
  try { localStorage.setItem(PUSH_OK_CHAVE, String(e.data.em ?? Date.now())) } catch { /* privada */ }
  statusTeste(`Aviso de teste recebido ${quandoLegivel(e.data.em ?? Date.now())}. Está funcionando.`)
})
// SEM ESTA LINHA a mensagem acima nunca chega. O ServiceWorkerContainer segura a
// fila de mensagens do worker até alguém atribuir `onmessage` ou chamar
// `startMessages()`; com `addEventListener` sozinho ela fica parada pra sempre.
// Era isso que deixava o teste preso em "Esperando ele chegar neste aparelho"
// COM o aviso ja na tela do celular, e o #44 subiu com esse buraco.
navigator.serviceWorker?.startMessages?.()

on('btn-push-teste', 'click', async (ev) => {
  const alvo = ev.currentTarget
  await ocupado(alvo, () => enviarTeste())
  // trava anti-spam: o `finally` do ocupado destrava o botão assim que o
  // servidor responde, o que é bem antes de o aviso chegar no aparelho
  travadoAte = Date.now() + TRAVA_TESTE
  alvo.disabled = true
  setTimeout(pintarTesteDePush, TRAVA_TESTE)
})

async function enviarTeste() {
  clearTimeout(timerTeste)
  statusTeste('Enviado. Esperando ele chegar neste aparelho…')
  const { data, error } = await chamar(sb.functions.invoke('push-teste', { method: 'POST' }), 9000, 'fn push-teste')
  if (error) {
    timerTeste = null
    statusTeste(`Não deu pra enviar: ${error.msg}`)
    return
  }
  if (!data?.enviados) {
    reportar(null, {
      msg: `push-teste não enviou: ${data?.motivo ?? 'falha no push service'}`,
      nivel: 'warning', extra: { resposta: data },
    })
    timerTeste = null
    statusTeste(data?.motivo === 'sem inscricao'
      ? 'Este aparelho não está inscrito. Liga o interruptor acima e tenta de novo.'
      : 'O servidor não conseguiu entregar o aviso. Desliga e liga o interruptor acima.')
    // inscrição morta some do banco no envio: o interruptor tem que parar de
    // dizer que está tudo certo
    if (data?.limpas) atualizarBotaoPush()
    return
  }
  // o `finally` do ocupado destrava o botão; o timer é quem decide o texto
  timerTeste = setTimeout(() => {
    timerTeste = null
    reportar(null, {
      msg: 'push-teste enviado e não chegou no aparelho', nivel: 'warning',
      extra: { resposta: data, permissao: window.Notification?.permission },
    })
    statusTeste('Enviamos, mas ele não chegou aqui em 15 segundos. Confere se a notificação ' +
      'do IBSALA está liberada nos ajustes do aparelho e, no iPhone, se o app foi aberto ' +
      'pelo ícone da Tela de Início.')
  }, ESPERA_TESTE)
}

async function salvarInscricao(sub) {
  const j = sub.toJSON()
  return chamar(sb.from('push_subscriptions').upsert({
    aluno_id: sessao.user.id, endpoint: j.endpoint,
    p256dh: j.keys.p256dh, auth: j.keys.auth,
  }, { onConflict: 'endpoint' }))
}

on('chk-push', 'change', async (e) => {
  const chk = e.target
  const querLigar = chk.checked

  // requestPermission ANTES de qualquer await: o Safari só aceita o pedido
  // dentro da tarefa do gesto, e esperar o serviceWorker.ready quebrava isso
  const pedido = querLigar && Notification.permission === 'default'
    ? Notification.requestPermission()
    : Promise.resolve(Notification.permission)

  chk.disabled = true
  try {
    const sub = await subAtual()

    if (!querLigar) {
      if (sub) {
        const { error } = await chamar(sb.from('push_subscriptions')
          .delete().eq('endpoint', sub.endpoint))
        if (error) { toast(error.msg); return }
        await sub.unsubscribe()
      }
      toast('Avisos desativados.')
      return
    }

    // inscrição do navegador já existe: pode ser que ela só tenha sumido do
    // banco, e aí o certo é gravar de novo, não sair calado
    if (sub) {
      const { error } = await salvarInscricao(sub)
      toast(error ? error.msg : 'Avisos ativados neste aparelho.')
      return
    }
    const perm = await pedido
    if (perm !== 'granted') {
      reportar(null, { msg: `push: permissão ${perm}`, nivel: 'info', chave: 'push-permissao' })
      toast('Permissão de notificação negada.')
      return
    }
    const reg = await serviceWorkerPronto()
    if (!reg) {
      reportar(null, { msg: 'push: sem service worker pra inscrever', nivel: 'warning', chave: 'push-sem-sw' })
      toast('Este navegador bloqueou os avisos.')
      return
    }
    let nova
    try {
      nova = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: b64ParaUint8(VAPID_PUBLIC_KEY),
      })
    } catch (erro) {
      // antes isto subia como rejeição solta: o aluno não via nada e o evento
      // chegava sem dizer que era a inscrição do push
      reportar(erro, { msg: 'push: subscribe recusado', chave: 'push-subscribe' })
      toast('Este navegador recusou os avisos.')
      return
    }
    const { error } = await salvarInscricao(nova)
    if (error) { toast(error.msg); await nova.unsubscribe(); return }
    toast('Avisos ativados neste aparelho.')
  } finally {
    chk.disabled = false
    // o switch nunca fica mentindo: o estado final vem do que existe de fato
    atualizarBotaoPush()
  }
})

// ── Ajustes ──────────────────────────────────────────────────────────────────
for (const b of $('tema').children) {
  b.addEventListener('click', () => {
    const escolha = aplicarTema(b.dataset.tema)
    pintarTema(escolha)
  })
}
function pintarTema(escolha) {
  for (const b of $('tema').children) {
    const ativo = b.dataset.tema === escolha
    b.classList.toggle('ativo', ativo)
    b.setAttribute('aria-checked', String(ativo))
  }
}
pintarTema(temaGuardado())

$('ajustes-versao').textContent = `IBSALA v5 · termos versão ${TERMOS_VERSAO}`

on('form-trocar-username', 'submit', (e) => {
  e.preventDefault()
  const btn = e.target.querySelector('button')
  return ocupado(btn, async () => {
    const u = $('novo-username').value.trim()
    $('username-troca-erro').hidden = true
    if (u === perfil?.username) { toast('Esse já é o seu username.'); return }

    const { data: livre, error: eCheca } = await chamar(
      sb.rpc('username_disponivel', { candidato: u }))
    if (eCheca) { mostrarErro('username-troca-erro', eCheca.msg); return }
    if (!livre) { mostrarErro('username-troca-erro', 'Esse username já existe. Tenta outro.'); return }

    const { error } = await chamar(sb.from('alunos')
      .update({ username: u }).eq('id', sessao.user.id))
    if (error) {
      mostrarErro('username-troca-erro', error.tipo === 'duplicado'
        ? 'Esse username já existe. Tenta outro.' : error.msg)
      return
    }
    toast(`Agora você é ${u}.`)
    carregarPerfil()
  })
})

// `receber_email` existe no schema desde a 0001 e NUNCA foi exposto nem lido:
// o app manda email e o aluno não tinha como desligar
on('chk-email', 'change', (e) => {
  const chk = e.target
  const quer = chk.checked
  return ocupado(chk, async () => {
    const { error } = await chamar(sb.from('alunos')
      .update({ receber_email: quer }).eq('id', sessao.user.id))
    if (error) { chk.checked = !quer; toast(error.msg); return }
    perfil.receber_email = quer
    toast(quer ? 'Você volta a receber email do IBSALA.' : 'Emails desligados.')
  })
})

function mostrarErro(id, msg) {
  $(id).textContent = msg
  $(id).hidden = !msg
}

// ── Reclamações / dados (LGPD) ───────────────────────────────────────────────
on('form-reclamacao', 'submit', (e) => {
  e.preventDefault()
  const btn = e.target.querySelector('button')
  return ocupado(btn, async () => {
    const desc = $('reclamacao-input').value.trim()
    if (!desc) return
    const { error } = await chamar(sb.from('reclamacoes').insert({
      aluno_id: sessao.user.id, descricao: desc,
    }))
    toast(error ? error.msg : 'Reclamação enviada. Valeu!')
    if (!error) {
      // a reclamação vai também como feedback: lá ela chega presa ao replay e
      // aos breadcrumbs da sessão, que é o que faltou pra entender os "não
      // funciona" de agosto
      sentry((S) => S.captureFeedback?.({ message: desc }))
      $('reclamacao-input').value = ''
    }
  })
})

on('btn-export', 'click', (ev) => ocupado(ev.currentTarget, async () => {
  const { data, error } = await chamar(sb.rpc('exportar_meus_dados'))
  if (error) { toast(error.msg); return }
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `ibsala-dados-${hojeISO()}.json`
  a.style.display = 'none'
  // o Safari precisa do link no DOM, e revogar na hora cancela o download
  document.body.append(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
  // sem confirmação, quem não visse o download aparecer tocava cinco vezes
  toast('Arquivo com seus dados gerado.')
}))

on('btn-excluir', 'click', () => {
  $('excluir-confirma').hidden = false
  $('btn-excluir-confirma').focus()
})
on('btn-excluir-cancela', 'click', () => {
  $('excluir-confirma').hidden = true
  $('btn-excluir').focus()
})
on('btn-excluir-confirma', 'click', (ev) => ocupado(ev.currentTarget, async () => {
  const { error } = await chamar(sb.functions.invoke('apagar-conta'), 20000, 'fn apagar-conta')
  if (error) { toast('Exclusão falhou. Tenta de novo.'); return }
  // se o signOut remoto falhar, a sessão de uma conta que não existe mais fica
  // no aparelho e TODA query passa a falhar em silêncio
  await sb.auth.signOut().catch(() => sb.auth.signOut({ scope: 'local' }))
  $('excluir-confirma').hidden = true
  mostrar('home')
  toast('Conta e dados excluídos.')
}))

// ── Admin ────────────────────────────────────────────────────────────────────
// A tela pedia TODOS os alunos e TODAS as reclamações abertas numa tacada só.
// Isso morre em dois lugares ao mesmo tempo quando a base cresce: o PostgREST
// corta em 1.000 linhas sem avisar (`max_rows`), então o painel simplesmente
// deixaria de mostrar parte da base, e o payload vira o maior do app inteiro
// numa tela que o admin abre do celular. Agora vai de 50 em 50.
const PAGINA_ADMIN = 50
const alunosPag = { cursor: null, busca: '' }
const recsPag = { cursor: null }

// Paginação por chave, não `range()`: offset relê linha já lida e pula linha
// nova quando alguém cadastra no meio da leitura, e esta é justamente a tela que
// fica aberta enquanto gente entra. `criado` não é único, então o `id` desempata.
const depoisDe = (q, cur) => (cur
  ? q.or(`criado.gt.${cur.criado},and(criado.eq.${cur.criado},id.gt.${cur.id})`)
  : q)

// vírgula, parêntese e `*` são a sintaxe do filtro `or` do PostgREST: termo cru
// do admin viraria filtro quebrado (ou filtro que ele não escreveu)
const termoLimpo = (t) => t.replace(/[^\w.@ -]/g, '').trim()

const paginaRecs = (cur) => chamar(
  depoisDe(sb.from('reclamacoes')
    .select('id,descricao,criado,alunos(username)')
    .is('resolvido_em', null), cur)
    .order('criado').order('id').limit(PAGINA_ADMIN))

function paginaAlunos(cur) {
  let q = sb.from('alunos').select('id,username,email,role,bloqueado,criado')
  const t = termoLimpo(alunosPag.busca)
  if (t.length >= 2) q = q.or(`username.ilike.*${t}*,email.ilike.*${t}*`)
  return chamar(depoisDe(q, cur).order('criado').order('id').limit(PAGINA_ADMIN))
}

function pintarRecs(lista, juntar) {
  const alvo = $('admin-reclamacoes')
  const itens = lista.map((r) => {
    const el = li(`
      <span class="disc">${esc(r.descricao)}</span>
      <span class="meta">${esc(r.alunos?.username ?? '?')} · ${new Date(r.criado).toLocaleString('pt-BR')}</span>`)
    const acoes = document.createElement('span')
    acoes.className = 'acoes'
    const btn = document.createElement('button')
    btn.className = 'mini'
    btn.textContent = 'Resolver'
    btn.addEventListener('click', () => ocupado(btn, async () => {
      const { error } = await chamar(sb.from('reclamacoes')
        .update({ resolvido_em: new Date().toISOString() }).eq('id', r.id))
      if (error) { toast(error.msg); return }
      carregarAdmin()
    }))
    acoes.append(btn)
    el.append(acoes)
    return el
  })
  if (juntar) alvo.append(...itens)
  else alvo.replaceChildren(...itens)

  const ultima = lista[lista.length - 1]
  if (ultima) recsPag.cursor = { criado: ultima.criado, id: ultima.id }
  $('admin-reclamacoes-vazio').hidden = juntar || lista.length > 0
  $('btn-recs-mais').hidden = lista.length < PAGINA_ADMIN
}

function pintarAlunos(lista, juntar) {
  const alvo = $('admin-alunos')
  const itens = lista.map((a) => {
    const el = li(`
      <span class="disc">${esc(a.username)}${a.role === 'admin' ? ' · admin' : ''}</span>
      <span class="meta">${esc(a.email)}${a.bloqueado ? ' · BLOQUEADO' : ''}</span>`)
    if (a.role !== 'admin') {
      const acoes = document.createElement('span')
      acoes.className = 'acoes'
      const btn = document.createElement('button')
      btn.className = 'mini'
      btn.textContent = a.bloqueado ? 'Desbloquear' : 'Bloquear'
      btn.addEventListener('click', () => ocupado(btn, async () => {
        const { error } = await chamar(sb.from('alunos')
          .update({ bloqueado: !a.bloqueado }).eq('id', a.id))
        if (error) { toast(error.msg); return }
        toast(a.bloqueado ? 'Aluno desbloqueado.' : 'Aluno bloqueado.')
        carregarAdmin()
      }))
      acoes.append(btn)
      el.append(acoes)
    }
    return el
  })
  if (juntar) alvo.append(...itens)
  else alvo.replaceChildren(...itens)

  const ultimo = lista[lista.length - 1]
  if (ultimo) alunosPag.cursor = { criado: ultimo.criado, id: ultimo.id }
  // busca sem resultado é diferente de base vazia: o aviso de vazio só fala da
  // base, senão o admin lê "nenhum aluno cadastrado" com 1.000 na tabela
  const vazio = $('admin-alunos-vazio')
  vazio.hidden = juntar || lista.length > 0
  vazio.textContent = termoLimpo(alunosPag.busca).length >= 2
    ? 'Nenhum aluno com esse username ou e-mail.'
    : 'Nenhum aluno cadastrado.'
  $('btn-alunos-mais').hidden = lista.length < PAGINA_ADMIN
  // o total já veio do boot (RPC `total_alunos`), então a contagem não custa
  // requisição nova
  $('admin-alunos-total').textContent = totalAlunos == null ? '' : `· ${totalAlunos}`
}

async function carregarAdmin() {
  alunosPag.cursor = null
  recsPag.cursor = null
  const [conf, recs, alunos] = await Promise.all([
    chamar(sb.from('config').select('value').eq('key', 'travado').single()),
    paginaRecs(null),
    paginaAlunos(null),
  ])

  // o painel dizia "nenhuma reclamação aberta" quando a query tinha falhado, e
  // a lista de alunos ficava vazia sem explicação
  const falhou = conf.error || recs.error || alunos.error
  $('admin-falha').hidden = !falhou
  if (falhou) return

  const travado = conf.data?.value === true
  $('btn-trava').hidden = false
  $('btn-trava').textContent = travado ? 'Destravar o site' : 'Travar o site'
  $('btn-trava').onclick = () => ocupado($('btn-trava'), async () => {
    const { error } = await chamar(
      sb.from('config').update({ value: !travado }).eq('key', 'travado'))
    // o estado local era mutado ANTES de saber se o servidor aceitou: o admin
    // via a tela mudar e achava que tinha travado o site enquanto todo mundo
    // seguia navegando
    if (error) { toast(error.msg); return }
    cfg.travado = !travado
    aplicarTrava()
    carregarAdmin()
  })

  pintarRecs(recs.data ?? [], false)
  pintarAlunos(alunos.data ?? [], false)
}

on('btn-recs-mais', 'click', (ev) => ocupado(ev.currentTarget, async () => {
  const { data, error } = await paginaRecs(recsPag.cursor)
  if (error) { toast(error.msg); return }
  pintarRecs(data ?? [], true)
}))

on('btn-alunos-mais', 'click', (ev) => ocupado(ev.currentTarget, async () => {
  const { data, error } = await paginaAlunos(alunosPag.cursor)
  if (error) { toast(error.msg); return }
  pintarAlunos(data ?? [], true)
}))

// busca no servidor, não filtro do que já veio: com 1.000 alunos a tela nunca
// tem a base inteira em memória pra filtrar
let timerAdminBusca
let seqAdminBusca = 0
on('admin-busca', 'input', (ev) => {
  clearTimeout(timerAdminBusca)
  const termo = ev.target.value
  timerAdminBusca = setTimeout(async () => {
    alunosPag.busca = termo
    alunosPag.cursor = null
    const meu = ++seqAdminBusca
    const { data, error } = await paginaAlunos(null)
    // resposta lenta de um termo antigo não pinta por cima da mais nova
    if (meu !== seqAdminBusca) return
    if (error) { toast(error.msg); return }
    pintarAlunos(data ?? [], false)
  }, 300)
})

on('btn-login', 'click', (ev) => ocupado(ev.currentTarget, async () => {
  if (!sb) { toast('O app não carregou por completo. Recarrega a página.'); return }
  const { error } = await sb.auth.signInWithOAuth({
    provider: 'google',
    options: { redirectTo: location.origin + location.pathname },
  })
  // "não configurado" era a frase pra QUALQUER erro, inclusive rede caída
  if (error) {
    reportar(error, { msg: 'login do Google não abriu', chave: 'login-oauth' })
    toast('Não deu pra abrir o login do Google. Tenta de novo.')
  }
}))

// Sair desliga o aviso deste aparelho. Sem isso a inscrição ficava no banco e o
// celular seguia recebendo sala, disciplina e professor de quem saiu, inclusive
// num aparelho emprestado ou de laboratório.
async function desligarPushDoAparelho() {
  try {
    const sub = await comTeto(subAtual(), 4000)
    if (!sub) return
    // o banco primeiro, enquanto a sessão ainda vale. Se falhar, o unsubscribe
    // basta: o push service passa a responder 410 e o push-slot apaga a linha
    await chamar(sb.from('push_subscriptions').delete().eq('endpoint', sub.endpoint), 4000)
    await sub.unsubscribe()
  } catch (e) {
    // sair nunca fica preso por causa do aviso
    reportar(e, { msg: 'sair: push do aparelho não desligou', nivel: 'warning', chave: 'sair-push' })
  }
}

on('btn-sair', 'click', (ev) => ocupado(ev.currentTarget, async () => {
  await desligarPushDoAparelho()
  const { error } = await sb.auth.signOut()
  if (error) reportar(error, { msg: 'signOut falhou', chave: 'sair' })
  toast(error ? 'Não deu pra sair. Tenta de novo.' : 'Você saiu.')
}))

on('btn-conta-retry', 'click', (ev) =>
  ocupado(ev.currentTarget, () => carregarPerfil()))

on('btn-cancelar-cadastro', 'click', (ev) => ocupado(ev.currentTarget, async () => {
  await sb.auth.signOut().catch(() => sb.auth.signOut({ scope: 'local' }))
  mostrar('home')
  toast('Cadastro cancelado.')
}))

on('form-username', 'submit', (e) => {
  e.preventDefault()
  const btn = e.target.querySelector('button')
  return ocupado(btn, async () => {
    const u = $('username-input').value.trim()
    mostrarErroUsername('')
    if (!$('chk-termos').checked) {
      mostrarErroUsername('Pra criar a conta você precisa aceitar os termos e a política.')
      $('chk-termos').focus()
      return
    }

    const { data: livre, error: eChecagem } = await chamar(
      sb.rpc('username_disponivel', { candidato: u }))
    // o erro era descartado e `livre` virava undefined, ou seja falsy: rede
    // oscilando dizia "esse username já existe" pra todo nome que ele tentasse,
    // e o cadastro morria aí
    if (eChecagem) { mostrarErroUsername(eChecagem.msg); return }
    if (!livre) { mostrarErroUsername('Esse username já existe. Tenta outro.'); return }

    const { error } = await chamar(sb.from('alunos').insert({
      id: sessao.user.id, username: u, email: sessao.user.email,
      // prova do aceite: data e versão, não só um checkbox que sumiu da tela
      termos_em: new Date().toISOString(), termos_versao: TERMOS_VERSAO,
    }))
    if (error) {
      // 23505 no cadastro tem DOIS significados: username de outra pessoa, ou o
      // perfil desta conta que já nasceu (duas abas no mesmo passo, ou a
      // primeira tentativa que estourou o teto e chegou ao servidor assim
      // mesmo). Antes, o dono do perfil recém-criado lia "esse username já
      // existe" e ficava preso no passo 2 com a conta pronta do outro lado.
      if (error.tipo === 'duplicado') {
        await carregarPerfil()
        if (perfil) {
          toast(`Bem-vindo/a, ${perfil.username}!`)
          if (!minhas.length) mostrar('materias')
          return
        }
        mostrarErroUsername('Esse username já existe. Tenta outro.')
        return
      }
      mostrarErroUsername(error.msg)
      return
    }
    toast(`Bem-vindo/a, ${u}! Agora monte sua grade.`)
    await carregarPerfil()
    // passo 3 é onde o app começa a servir pra alguma coisa; sem empurrão, 7
    // dos 17 cadastrados pararam exatamente aqui. Vai pra tela de adicionar, que
    // é a única das duas buscas que monta a grade.
    if (!minhas.length) mostrar('materias')
  })
})

// erro do cadastro fica ao lado do campo. Em toast ele sumia em 3,2 segundos,
// no canto da tela, no passo mais importante do app
function mostrarErroUsername(msg) {
  mostrarErro('username-erro', msg)
}

async function carregarMinhas() {
  ghostLinhas($('lista-materias'), 3)
  ghostLinhas($('board-hoje'), 2)
  // filtro explicito por aluno: a policy de materias é
  // `aluno_id = auth.uid() OR is_admin()`, então admin sem WHERE enxerga a
  // matéria de TODO MUNDO e "Minhas matérias" listava as 79 dos 18 alunos
  const { data, error } = await chamar(sb.from('materias')
    .select('id,dia,turma,disciplina,professor,codigo')
    .eq('aluno_id', sessao.user.id)
    .order('dia').order('disciplina'))

  // o `return` seco deixava as DUAS listas em esqueleto pra sempre, sem
  // mensagem e sem botão, na tela mais importante do aluno logado
  if (error) {
    $('lista-materias').replaceChildren()
    $('board-hoje').replaceChildren()
    $('materias-vazio').hidden = true
    $('hoje-vazio').hidden = true
    $('materias-falha').hidden = false
    return
  }
  $('materias-falha').hidden = true
  minhas = data ?? []

  $('lista-materias').removeAttribute('aria-busy')
  $('board-hoje').removeAttribute('aria-busy')
  $('lista-materias').replaceChildren(...agruparMaterias(minhas).map(blocoMateria))
  $('materias-vazio').hidden = minhas.length > 0
  pintarPassos()
  pintarHoje()
}

// `materias` guarda uma linha por (aluno, código, dia), então Estrutura de Dados
// cursada na SEG e na QUA aparecia duas vezes na lista, cada cópia com sua
// pílula e seu botão de remover. O agrupamento é só de apresentação: o banco
// continua com uma linha por dia, e é por isso que `pintarHoje` não muda.
function agruparMaterias(linhas) {
  const grupos = new Map()
  for (const m of linhas) {
    // código é a chave única da disciplina; linha antiga sem código cai no par
    // disciplina+turma, que era o dedupe do v1
    const chave = m.codigo || `${m.disciplina}|${m.turma}`
    if (!grupos.has(chave)) grupos.set(chave, { ...m, dias: [] })
    grupos.get(chave).dias.push({ id: m.id, dia: m.dia })
  }
  const lista = [...grupos.values()]
  for (const g of lista) g.dias.sort((a, b) => a.dia - b.dia)
  // a query vem ordenada por dia e depois disciplina, o que embaralhava a lista
  // agrupada (a matéria da segunda subia na frente por causa do dia, não do nome)
  lista.sort((a, b) => String(a.disciplina).localeCompare(String(b.disciplina), 'pt-BR'))
  return lista
}

function blocoMateria(g) {
  const el = li(`
    <span class="disc">${esc(g.disciplina)}</span>
    <span class="meta">${esc(turmaCurta(g.turma))} · ${esc(nomeCurto(g.professor))}</span>`)
  metaEnxuta(el, `${g.turma} · ${g.professor ?? ''} · ${g.codigo}`)

  const dias = document.createElement('span')
  dias.className = 'dias'
  for (const d of g.dias) {
    const pill = document.createElement('button')
    pill.type = 'button'
    pill.className = 'pill-dia'
    pill.setAttribute('aria-label', `Tirar ${DIAS_LONGO[d.dia] ?? ''} de ${g.disciplina}`)
    pill.append(DIAS[d.dia] ?? '?')
    const x = document.createElement('span')
    x.className = 'pill-x'
    x.setAttribute('aria-hidden', 'true')
    x.textContent = '×'
    pill.append(x)
    pill.addEventListener('click', () => ocupado(pill, async () => {
      const { error } = await chamar(sb.from('materias').delete()
        .eq('id', d.id).eq('aluno_id', sessao.user.id))
      // sem checar erro, a lista recarregava idêntica e o dia continuava lá sem
      // ninguém explicar por quê
      if (error) { toast(error.msg); return }
      toast(`${DIAS[d.dia]} tirada de ${g.disciplina}.`)
      carregarMinhas()
    }))
    dias.append(pill)
  }

  // Sem botão "Remover": `materias` guarda uma linha por (aluno, código, dia),
  // então tirar o último × apaga a última linha e o bloco some sozinho da lista.
  // O botão fazia isso de uma vez, com confirmação em dois toques, e era um
  // segundo controle pra mesma coisa dentro de um bloco de três alturas.
  el.append(dias)
  return el
}

// Separado de carregarMinhas porque o "Hoje" depende de DUAS cargas (as
// matérias e o mapa) e o login costuma ganhar do mapa: montando tudo junto, a
// tela dizia "sem sala no mapa de hoje" em todas as matérias e nunca mais se
// corrigia, nem quando o mapa chegava três segundos depois.
function pintarHoje() {
  const board = $('board-hoje')
  const hoje = agoraBRT().getDay()
  const deHoje = minhas.filter((m) => m.dia === hoje)

  // "Hoje" é uma agenda, então ordena por HORÁRIO, não por nome de disciplina:
  // a query vem por `disciplina` e isso punha a aula de 09:50 antes da de 07:30.
  // A mesma disciplina pode ter duas sessões no dia; pegar só a primeira
  // escondia a segunda sala.
  const linhasHoje = deHoje.flatMap((m) => {
    const aulas = mapaHoje.filter((r) => (m.codigo && r.codigo === m.codigo) ||
      (!m.codigo && r.disciplina === m.disciplina))
    if (!aulas.length) return [{ m, aula: null, ini: Infinity }]
    // a mesma aula pode vir em duas categorias da planilha; "Agora" e a busca
    // já tiravam a repetida, aqui ela aparecia duas vezes
    const vistas = new Set()
    const unicas = aulas.filter((a) => {
      const k = [a.horario, a.sala, a.disciplina, a.turma, a.professor].join('|')
      return !vistas.has(k) && vistas.add(k)
    })
    return unicas.map((a) => ({ m, aula: a, ini: faixaHoraria(a.horario)?.[0] ?? Infinity }))
  })
  // sem horário conhecido vai pro fim, e empate desempata por disciplina
  linhasHoje.sort((a, b) => a.ini - b.ini || a.m.disciplina.localeCompare(b.m.disciplina, 'pt-BR'))

  board.replaceChildren(...linhasHoje.map(({ m, aula }) => (aula
    ? li(`
      <span class="disc">${esc(m.disciplina)}</span>
      <span class="sala"${attrCurso(chipSala(aula))}>${esc(nomeSala(chipSala(aula)))}</span>
      <span class="meta">${esc(aula.horario)} · ${esc(m.turma)}</span>`)
    : li(`
      <span class="disc">${esc(m.disciplina)}</span>
      <span class="sala sala-vazia" aria-label="sala desconhecida">—</span>
      <span class="meta">${hoje === 6 ? 'a faculdade não publica mapa de salas no sábado'
        : mapaCarregado ? 'sem sala no mapa de hoje'
          : 'mapa de hoje indisponível'} · ${esc(m.turma)}</span>`))))
  $('hoje-vazio').hidden = deHoje.length > 0
}

async function adicionarMateria(r, dia, btn) {
  return ocupado(btn, async () => {
    const { error } = await chamar(sb.from('materias').insert({
      aluno_id: sessao.user.id, dia,
      turma: r.turma ?? '', disciplina: r.disciplina, professor: r.professor, codigo: r.codigo,
    }))
    // toda falha virava "você já tem essa matéria nesse dia", inclusive sessão
    // expirada: o aluno acreditava, ia conferir e não estava lá
    if (error) {
      toast(error.tipo === 'duplicado' ? `Você já tem essa matéria na ${DIAS[dia]}.` : error.msg)
      return false
    }
    toast(`Adicionada na ${DIAS[dia]}.`)
    carregarMinhas()
    return true
  })
}

// ── Init ─────────────────────────────────────────────────────────────────────
aplicarIntencao('entrar')
const telaInicial = location.hash.replace('#', '')
history.replaceState({ tela: TELAS.includes(telaInicial) ? telaInicial : 'home' }, '', location.hash || '#')
if (TELAS_LOGADO.includes(telaInicial)) telaPedida = telaInicial
if (TELAS.includes(telaInicial) && telaInicial !== 'home') mostrar(telaInicial, { push: false })

procurarAtualizacao()
pintarRelogio()          // cabeçalho vivo desde o primeiro quadro, sem esperar rede

// A casca da última sessão entra ANTES de qualquer rede: é ela que dá à tela o
// tamanho final no primeiro quadro. Cada peça aqui é uma que crescia, aparecia
// ou sumia quando o dado chegava.
;(() => {
  const casca = lerCasca()
  if (casca.username) {
    // menu já nasce com três botões, do jeito que vai ficar
    $('btn-menu-entrar').textContent = `Minhas aulas (${casca.username})`
    $('btn-menu-criar').hidden = true
  }
  if (typeof casca.alunos === 'number') {
    $('pill-alunos').textContent = `${casca.alunos} ${casca.alunos === 1 ? 'aluno' : 'alunos'}`
    $('pill-alunos').hidden = false
    vulto('pill-alunos', true)
  }
  // o hero de "Faculdade agora" fica FORA da casca de propósito: ali o número é
  // a resposta inteira da tela, e um valor velho, mesmo borrado, é o tipo de
  // afirmação sem base que o app passou a auditoria de 12/08 inteira tirando.
  // A pill do cabeçalho entra porque o que ela empurra é o layout, não a decisão.
  if (typeof casca.livres === 'number') {
    $('pill-livres').textContent = `${casca.livres} livres`
    vulto('pill-livres', true)
  }
  if (casca.frescor) {
    $('pill-frescor').textContent = casca.frescor
    $('pill-frescor').hidden = false
    vulto('pill-frescor', true)
  }
})()

if (!sb) {
  // bundle do supabase-js não chegou: em vez de a tela ficar muda com "–" e o
  // aluno achar que o app está quebrado, diz o que houve e oferece recarregar
  reportar(null, { msg: 'bundle do supabase-js não carregou', chave: 'sem-bundle' })
  $('livres-num').classList.remove('ghost-num')
  $('agora-falha').hidden = false
  $('agora-falha').firstChild.textContent =
    'Não deu pra carregar a biblioteca do app. Se você está numa rede que filtra ' +
    'endereços, pode ser isso. '
  $('busca-dica').textContent = 'Busca fora do ar até a página carregar por completo.'
  $('busca-falha').hidden = false
  // a conta ficava em branco: os três blocos nascem hidden e quem destrava é o
  // onAuthStateChange, que sem bundle nunca é registrado
  $('conta-falha').hidden = false
  $('conta-falha').firstChild.textContent =
    'O app não carregou por completo, então não dá pra entrar agora. Se você está ' +
    'numa rede que filtra endereços, tenta pelo 4G. '
  $('conta-deslogado').hidden = true
  $('btn-retry').onclick = () => location.reload()
  // sem bundle não vai existir sessão nenhuma pra esperar
  destravarMenu()
} else {
  sb.auth.onAuthStateChange((ev, s) => {
    // O supabase-js emite SIGNED_IN toda vez que a aba volta a ficar visível com
    // sessão válida. Recarregar o perfil ali custava 3 leituras por volta ao
    // app (6 pra admin), piscava "Minhas aulas" em esqueleto e regravava o
    // campo de nome por cima do que o aluno estava digitando em Ajustes.
    const mesmaPessoa = !!s?.user?.id && s.user.id === sessao?.user?.id
    sessao = s
    if (mesmaPessoa && perfil && (ev === 'SIGNED_IN' || ev === 'TOKEN_REFRESHED')) return
    carregarPerfil()
  })

  pronto = carregarAgora({ ghost: true })
  agendarPoll()
  setInterval(() => (mapaCarregado ? pintarAgora() : pintarRelogio()), 60 * 1000)
  document.addEventListener('visibilitychange', () => {
    redeMudouEm = Date.now()
    if (document.hidden) {
      ctrlAgora?.abort()
      for (const tela of Object.values(BUSCAS)) cancelarBusca(tela)
      return
    }
    carregarAgora()          // PWA retomada não mostra número da véspera
    const busca = BUSCAS[telaAtual]
    if (busca) buscar($(busca.input).value.trim(), busca)
    procurarAtualizacao()    // nem versão da véspera
    pollAtraso = POLL_BASE   // voltou pro primeiro plano: recomeça no ritmo normal
    agendarPoll()
  })
  window.addEventListener('offline', () => {
    redeMudouEm = Date.now()
    rastro('rede', 'offline', null, 'warning')
  })
  window.addEventListener('online', () => {
    redeMudouEm = Date.now()
    rastro('rede', 'online')
    carregarAgora()
    procurarAtualizacao()
    pollAtraso = POLL_BASE
    agendarPoll()
  })
}

// última linha de propósito: se algo acima lançar, esta marca não aparece, e é
// exatamente esse o estado que deixou a página pintada e sem NENHUM botão
// funcionando em 12/08. `incompleto` é o caso mais brando, em que o módulo foi
// até o fim mas algum id do HTML não existe: a página funciona quase toda, e
// sem este aviso ninguém ficaria sabendo (o aluno só vê um botão que não faz
// nada). O `reportar` passa por `onLoad` com try, pra loader do Sentry bloqueado
// (firewall da faculdade, bloqueador de anúncio) não virar um segundo erro em
// cima do primeiro.
if (faltando.length) {
  document.documentElement.dataset.app = 'incompleto'
  reportar(null, { msg: `ids ausentes no DOM: ${faltando.join(', ')}`, chave: 'ids-ausentes' })
} else {
  document.documentElement.dataset.app = 'pronto'
}
sentry((S) => S.setTag('app', document.documentElement.dataset.app))
rastro('boot', document.documentElement.dataset.app, { bundle: !!sb })
