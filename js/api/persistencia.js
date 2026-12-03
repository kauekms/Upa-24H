/**
 * ============================================================================
 * Persistencia — liga a aplicação ao banco MySQL (backend PHP no XAMPP).
 * ============================================================================
 *
 * COMO FUNCIONA
 * - Ao abrir o sistema por http://localhost/upa24h/, o módulo consulta
 *   backend/api.php/status. Se o banco responder, passa a operar "online".
 * - O login é validado no servidor (tabela usuarios). Em seguida os dados
 *   permitidos ao perfil são carregados do MySQL (GET /sync) e usados pelas
 *   telas. Hashes de senha nunca chegam ao navegador; a troca de senha é feita
 *   no servidor (POST /auth/senha).
 * - Cada alteração salva pelos módulos de API (agendamentos, exames, vacinas,
 *   logs...) é enviada ao servidor (PUT /sync/{coleção}), que grava nas
 *   tabelas relacionais e valida as permissões do perfil.
 * - Só vão ao servidor os registros que mudaram desde a última leitura ou
 *   gravação, cada um com a versão que a tela conhecia. Se outra pessoa
 *   gravou o mesmo registro antes, o servidor recusa (conflito) e a tela
 *   recebe a versão atual, sem apagar o trabalho do outro.
 * - A cada 20 segundos (e ao voltar para a aba) os dados são relidos do banco,
 *   para as alterações feitas em outros computadores aparecerem sozinhas.
 *   Alterações locais ainda não enviadas são preservadas.
 * - Sem backend (arquivo aberto direto do disco, ou servidor de testes do
 *   Node), o módulo fica "offline" e o sistema usa só o armazenamento local.
 * ============================================================================
 */
const Persistencia = (() => {
  const BASE = 'backend/api.php';
  const ESPERA_ENVIO_MS = 300;
  const INTERVALO_ATUALIZACAO_MS = 20000;

  // Ordem de envio da primeira carga: dependências antes (lote/campanha antes de aplicação).
  const ORDEM = [
    'upa_usuarios', 'upa_vacinacao_minimos', 'upa_vacinacao_estoque', 'upa_vacinacao_campanhas',
    'upa_vacinacao_aplicacoes', 'upa_agendamentos', 'upa_consultas', 'upa_exames', 'upa_logs'
  ];

  // Como obter (e semear, se ainda não existir) cada coleção localmente.
  const LEITORES = {
    upa_usuarios: () => window.UsuariosAPI?.getAll(),
    upa_agendamentos: () => window.AgendamentosAPI?.getAll(),
    upa_consultas: () => window.ConsultasAPI?.getAll(),
    upa_exames: () => window.ExamesAPI?.getAll(),
    upa_logs: () => window.AuditoriaService?.getAll(),
    upa_vacinacao_campanhas: () => window.VacinacaoAPI?.getCampanhas(),
    upa_vacinacao_estoque: () => window.VacinacaoAPI?.getEstoque(),
    upa_vacinacao_aplicacoes: () => window.VacinacaoAPI?.getAplicacoes(),
    upa_vacinacao_minimos: () => window.VacinacaoAPI?.getMinimos()
  };

  const OBJETO = '__objeto__'; // chave usada para coleções que são um mapa, não uma lista

  const estado = {
    online: false,
    sessaoAtiva: false,
    aplicando: false,
    pendentes: {},
    timer: null,
    envioEmCurso: Promise.resolve(),
    enviando: 0,
    atualizando: false,
    intervalo: null,
    // chave → Map(id → JSON do registro como o servidor o conhece)
    conhecidos: {},
    // chave → Map(id → versão do registro no servidor)
    versoes: {},
    // chave → Set(ids) a substituir pela versão do servidor na próxima atualização (conflitos)
    forcar: {}
  };

  const idDe = registro => (registro && registro.id != null ? String(registro.id) : null);

  function avisar(evento, detalhe) {
    if (typeof window !== 'undefined' && typeof CustomEvent !== 'undefined') {
      window.dispatchEvent(new CustomEvent(evento, { detail: detalhe }));
    }
  }

  function gravarLocal(chave, valor) {
    estado.aplicando = true;
    try { localStorage.setItem(chave, JSON.stringify(valor)); } finally { estado.aplicando = false; }
  }

  /** Guarda o estado dos registros que o servidor já tem (após leitura ou gravação). */
  function lembrar(chave, lista) {
    const mapa = estado.conhecidos[chave] || (estado.conhecidos[chave] = new Map());
    if (!Array.isArray(lista)) {
      mapa.set(OBJETO, JSON.stringify(lista));
      return;
    }
    for (const registro of lista) {
      const id = idDe(registro);
      if (id) mapa.set(id, JSON.stringify(registro));
    }
  }

  function lembrarVersoes(chave, versoes) {
    const mapa = estado.versoes[chave] || (estado.versoes[chave] = new Map());
    for (const [id, versao] of Object.entries(versoes || {})) mapa.set(String(id), versao);
  }

  /** O registro tem alteração local que o servidor ainda não recebeu? */
  function sujo(chave, registro) {
    const id = idDe(registro);
    if (!id) return true;
    return estado.conhecidos[chave]?.get(id) !== JSON.stringify(registro);
  }

  /** Registros novos ou alterados em relação ao que o servidor conhece. */
  function alterados(chave, lista) {
    const mapa = estado.conhecidos[chave];
    if (!mapa) return lista;
    if (!Array.isArray(lista)) return mapa.get(OBJETO) === JSON.stringify(lista) ? null : lista;
    return lista.filter(registro => sujo(chave, registro));
  }

  /**
   * Acrescenta a cada registro a versão que a tela conhecia (para o servidor
   * detectar edição sobre dado antigo) e, no estoque, a quantidade anterior
   * (para o servidor aplicar só a diferença da baixa de dose).
   */
  function prepararEnvio(chave, lista) {
    if (!Array.isArray(lista)) return lista;
    const versoes = estado.versoes[chave];
    const conhecidos = estado.conhecidos[chave];
    return lista.map(registro => {
      const id = idDe(registro);
      const extra = {};
      const versao = versoes?.get(id);
      if (versao) extra._versao = versao;
      if (chave === 'upa_vacinacao_estoque' && conhecidos?.has(id)) {
        const base = Number(JSON.parse(conhecidos.get(id)).quantidade);
        if (Number.isFinite(base)) extra._quantidadeBase = base;
      }
      return Object.keys(extra).length ? { ...registro, ...extra } : registro;
    });
  }

  /** O servidor trocou o código de registros novos que colidiam com outros já gravados. */
  function aplicarRenomeados(chave, renomeados) {
    const pares = Object.entries(renomeados || {});
    if (!pares.length) return;
    try {
      const lista = JSON.parse(localStorage.getItem(chave) || 'null');
      if (!Array.isArray(lista)) return;
      const mapa = new Map(pares);
      for (const registro of lista) {
        const novo = mapa.get(idDe(registro));
        if (novo) {
          registro.id = novo;
          estado.conhecidos[chave]?.set(novo, JSON.stringify(registro));
        }
      }
      gravarLocal(chave, lista);
      console.info(`Persistencia: códigos ajustados pelo servidor em ${chave}:`, renomeados);
    } catch (e) {
      console.warn('Persistencia: não foi possível aplicar os códigos ajustados.', e);
    }
  }

  /**
   * Uma conta recém-cadastrada leva o hash da senha só no envio de criação.
   * Depois de gravada no banco, o hash sai do armazenamento do navegador.
   */
  function removerSenhasLocais(ids) {
    if (!ids.length) return;
    try {
      const lista = JSON.parse(localStorage.getItem('upa_usuarios') || 'null');
      if (!Array.isArray(lista)) return;
      let mudou = false;
      for (const u of lista) {
        if (ids.includes(idDe(u)) && 'senha' in u) {
          delete u.senha;
          estado.conhecidos.upa_usuarios?.set(idDe(u), JSON.stringify(u));
          mudou = true;
        }
      }
      if (mudou) gravarLocal('upa_usuarios', lista);
    } catch (e) {
      console.warn('Persistencia: não foi possível limpar senhas locais.', e);
    }
  }

  async function requisitar(rota, { method = 'GET', corpo, keepalive = false, timeoutMs = 15000 } = {}) {
    const controle = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controle ? setTimeout(() => controle.abort(), timeoutMs) : null;
    try {
      const res = await fetch(`${BASE}${rota}`, {
        method,
        credentials: 'same-origin',
        keepalive,
        signal: controle?.signal,
        headers: corpo !== undefined ? { 'Content-Type': 'application/json' } : undefined,
        body: corpo !== undefined ? JSON.stringify(corpo) : undefined
      });
      let body = {};
      try { body = await res.json(); } catch { body = { success: false, message: 'Resposta inválida do servidor.' }; }
      if (res.status === 401) {
        const estava = estado.sessaoAtiva;
        estado.sessaoAtiva = false;
        // Sessão encerrada pelo servidor (expirou ou a conta foi desativada).
        if (estava && rota !== '/auth/login') {
          pararAtualizacao();
          avisar('upa:sessao-encerrada', { mensagem: body.message });
        }
      }
      return { ok: res.ok && body.success !== false, status: res.status, body };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** Verifica se o backend PHP + MySQL está disponível. */
  async function iniciar() {
    estado.online = false;
    if (typeof location === 'undefined' || !/^https?:$/.test(location.protocol)) return false;
    try {
      const { ok, body } = await requisitar('/status', { timeoutMs: 2500 });
      estado.online = ok && body.banco === true;
      estado.sessaoAtiva = estado.online && body.autenticado === true;
    } catch {
      estado.online = false;
    }
    if (estado.online && typeof window !== 'undefined') {
      window.addEventListener('pagehide', () => enviarPendentes({ keepalive: true }));
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') atualizar();
      });
    }
    return estado.online;
  }

  async function login(identificador, senha) {
    const r = await requisitar('/auth/login', { method: 'POST', corpo: { identificador, senha } });
    estado.sessaoAtiva = r.ok;
    return r;
  }

  async function logout() {
    if (!estado.online) return;
    pararAtualizacao();
    await enviarPendentes();
    try { await requisitar('/auth/logout', { method: 'POST', corpo: {} }); } catch { /* rede */ }
    estado.sessaoAtiva = false;
    estado.conhecidos = {};
    estado.versoes = {};
    estado.forcar = {};
  }

  /** Usuário da sessão no servidor, ou null se expirou. */
  async function me() {
    try {
      const r = await requisitar('/auth/me');
      estado.sessaoAtiva = r.ok;
      return r.ok ? r.body.user : null;
    } catch {
      return null;
    }
  }

  /** Troca a senha do usuário logado no servidor (a senha atual é conferida lá). */
  async function trocarSenha(atual, nova) {
    const r = await requisitar('/auth/senha', { method: 'POST', corpo: { atual, nova } });
    if (r.ok && r.body.codigo && r.body.versao) {
      lembrarVersoes('upa_usuarios', { [r.body.codigo]: r.body.versao });
    }
    return r;
  }

  /**
   * Carrega do MySQL as coleções permitidas ao perfil e grava no armazenamento
   * local usado pelas telas. Tabelas ainda vazias recebem os dados iniciais.
   */
  async function carregar() {
    if (!estado.online || !estado.sessaoAtiva) return false;
    const r = await requisitar('/sync', { timeoutMs: 30000 });
    if (!r.ok) return false;
    const { colecoes = {}, versoes = {}, vazias = [] } = r.body;

    estado.conhecidos = {};
    estado.versoes = {};
    estado.forcar = {};
    for (const [chave, valor] of Object.entries(colecoes)) {
      if (vazias.includes(chave)) continue;
      gravarLocal(chave, valor);
      lembrar(chave, valor);
      lembrarVersoes(chave, versoes[chave]);
    }

    // Primeira execução: as tabelas vazias recebem os registros iniciais do sistema.
    for (const chave of ORDEM.filter(c => vazias.includes(c))) {
      try {
        LEITORES[chave]?.();
        const local = JSON.parse(localStorage.getItem(chave) || 'null');
        if (local) await enviar(chave, local);
      } catch (e) {
        console.warn(`Persistencia: não foi possível enviar a carga inicial de ${chave}.`, e);
      }
    }
    iniciarAtualizacao();
    return true;
  }

  function iniciarAtualizacao() {
    if (estado.intervalo || typeof setInterval === 'undefined') return;
    estado.intervalo = setInterval(() => atualizar(), INTERVALO_ATUALIZACAO_MS);
  }

  function pararAtualizacao() {
    if (estado.intervalo) clearInterval(estado.intervalo);
    estado.intervalo = null;
  }

  /**
   * Relê o banco e incorpora o que outras pessoas gravaram. Registros com
   * alteração local ainda não enviada são mantidos como estão (e continuam
   * com a versão antiga, para o servidor detectar conflito se for o caso).
   * Dispara "upa:dados-atualizados" quando alguma coleção mudou.
   */
  async function atualizar() {
    if (!estado.online || !estado.sessaoAtiva || estado.atualizando) return false;
    estado.atualizando = true;
    try {
      await estado.envioEmCurso;
      if (Object.keys(estado.pendentes).length || estado.enviando) return false;
      const r = await requisitar('/sync', { timeoutMs: 30000 });
      if (!r.ok || !estado.sessaoAtiva) return false;
      // Algo foi salvo enquanto a leitura estava em curso: tenta na próxima rodada.
      if (Object.keys(estado.pendentes).length || estado.enviando) return false;
      const { colecoes = {}, versoes = {}, vazias = [] } = r.body;
      const mudaram = [];

      for (const [chave, doServidor] of Object.entries(colecoes)) {
        if (vazias.includes(chave)) continue;
        const forcar = estado.forcar[chave] || new Set();
        const bruto = localStorage.getItem(chave);
        let local = null;
        try { local = JSON.parse(bruto || 'null'); } catch { local = null; }

        let resultado;
        const conhecidos = new Map();
        const versoesNovas = new Map(Object.entries(versoes[chave] || {}));
        if (!Array.isArray(doServidor)) {
          const localSujo = local !== null && estado.conhecidos[chave]?.get(OBJETO) !== JSON.stringify(local);
          resultado = localSujo ? local : doServidor;
          conhecidos.set(OBJETO, localSujo ? estado.conhecidos[chave]?.get(OBJETO) : JSON.stringify(doServidor));
        } else {
          const pendentesLocais = new Map();
          for (const registro of Array.isArray(local) ? local : []) {
            const id = idDe(registro);
            if (id && !forcar.has(id) && sujo(chave, registro)) pendentesLocais.set(id, registro);
          }
          const idsServidor = new Set();
          resultado = doServidor.map(registro => {
            const id = idDe(registro);
            idsServidor.add(id);
            if (pendentesLocais.has(id)) {
              conhecidos.set(id, estado.conhecidos[chave]?.get(id));
              const versaoAntiga = estado.versoes[chave]?.get(id);
              if (versaoAntiga) versoesNovas.set(id, versaoAntiga); else versoesNovas.delete(id);
              return pendentesLocais.get(id);
            }
            conhecidos.set(id, JSON.stringify(registro));
            return registro;
          });
          // Registros criados aqui e ainda não enviados continuam na lista.
          for (const [id, registro] of pendentesLocais) {
            if (!idsServidor.has(id)) resultado.unshift(registro);
          }
        }

        estado.conhecidos[chave] = conhecidos;
        estado.versoes[chave] = versoesNovas;
        delete estado.forcar[chave];
        const novo = JSON.stringify(resultado);
        if (novo !== bruto) {
          gravarLocal(chave, resultado);
          mudaram.push(chave);
        }
      }
      if (mudaram.length) avisar('upa:dados-atualizados', { colecoes: mudaram });
      return mudaram.length > 0;
    } catch (e) {
      console.warn('Persistencia: falha ao atualizar os dados do banco.', e);
      return false;
    } finally {
      estado.atualizando = false;
    }
  }

  /** Chamado pelos módulos de API sempre que salvam uma coleção. */
  function registrar(chave, lista) {
    if (!estado.online || !estado.sessaoAtiva || estado.aplicando) return;
    estado.pendentes[chave] = lista;
    clearTimeout(estado.timer);
    estado.timer = setTimeout(() => enviarPendentes(), ESPERA_ENVIO_MS);
  }

  async function enviar(chave, lista, opcoes = {}) {
    const mudados = alterados(chave, lista);
    if (mudados === null || (Array.isArray(mudados) && mudados.length === 0)) return { ok: true, status: 204, body: {} };
    estado.enviando++;
    try {
      const r = await requisitar(`/sync/${encodeURIComponent(chave)}`, {
        method: 'PUT', corpo: { lista: prepararEnvio(chave, mudados) }, ...opcoes
      });
      if (r.ok) {
        const conflitos = (r.body?.conflitos || []).map(String);
        const rejeitados = r.body?.rejeitados || {};
        // Conflitos continuam "sujos" até a próxima atualização trazer a versão do servidor.
        lembrar(chave, Array.isArray(mudados) ? mudados.filter(m => !conflitos.includes(idDe(m))) : mudados);
        lembrarVersoes(chave, r.body?.versoes);
        aplicarRenomeados(chave, r.body?.renomeados);
        if (chave === 'upa_usuarios' && Array.isArray(mudados)) {
          removerSenhasLocais(mudados.map(idDe).filter(id => id && !(id in rejeitados)));
        }
        if (conflitos.length) {
          const forcar = estado.forcar[chave] || (estado.forcar[chave] = new Set());
          conflitos.forEach(id => forcar.add(id));
          window.App?.toast?.(`${conflitos.join(', ')}: outra pessoa alterou este registro antes. A tela foi atualizada com a versão atual; refaça a alteração se ainda for necessária.`, 'warning');
          setTimeout(() => atualizar(), 0);
        }
        const recusados = Object.entries(rejeitados).filter(([id]) => !conflitos.includes(id));
        if (recusados.length) {
          console.warn(`Persistencia: registros recusados pelo servidor em ${chave}:`, Object.fromEntries(recusados));
          window.App?.toast?.(`Não foi possível gravar: ${recusados.map(([, motivo]) => motivo).join(' ')}`, 'error');
        }
      } else if (r.status !== 403) {
        console.warn(`Persistencia: falha ao gravar ${chave} no banco (HTTP ${r.status}).`, r.body?.message);
      }
      return r;
    } finally {
      estado.enviando--;
    }
  }

  /** Envia tudo o que está pendente, na ordem das dependências. */
  function enviarPendentes({ keepalive = false } = {}) {
    clearTimeout(estado.timer);
    const lote = estado.pendentes;
    estado.pendentes = {};
    const chaves = ORDEM.filter(c => c in lote);
    if (!chaves.length) return estado.envioEmCurso;
    estado.envioEmCurso = estado.envioEmCurso.then(async () => {
      for (const chave of chaves) {
        // keepalive tem limite de ~64 KB: a trilha de logs segue no envio normal.
        const usarKeepalive = keepalive && chave !== 'upa_logs';
        try { await enviar(chave, lote[chave], { keepalive: usarKeepalive }); } catch (e) {
          console.warn(`Persistencia: erro de rede ao gravar ${chave}.`, e);
        }
      }
    });
    return estado.envioEmCurso;
  }

  function urlRelatorio(tipo, filtros = {}) {
    const q = new URLSearchParams({ tipo });
    Object.entries(filtros).forEach(([k, v]) => { if (v) q.set(k, v); });
    return `backend/relatorio.php?${q.toString()}`;
  }

  return {
    iniciar,
    login,
    logout,
    me,
    trocarSenha,
    carregar,
    atualizar,
    registrar,
    enviarPendentes,
    urlRelatorio,
    get online() { return estado.online; },
    get sessaoAtiva() { return estado.sessaoAtiva; }
  };
})();

if (typeof window !== 'undefined') window.Persistencia = Persistencia;
if (typeof module !== 'undefined' && module.exports) module.exports = Persistencia;
