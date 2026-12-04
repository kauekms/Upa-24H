#!/usr/bin/env node
/**
 * Teste de integração com o banco real (XAMPP: Apache + MySQL ligados).
 *   npm run test:xampp
 *
 * Pré-requisitos: banco criado com database/01_estrutura.sql e 02_dados.sql e
 * a pasta do projeto publicada no Apache como http://localhost/upa24h/
 * (ver README). Pode ser executado várias vezes: os dados criados usam
 * datas/horários aleatórios e nada é apagado.
 *
 * Verifica: login validado no MySQL, permissões por perfil no servidor,
 * gravação das telas nas tabelas, leitura do banco pela aplicação e os
 * três relatórios (incluindo os mestre-detalhe).
 */
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { abrirNavegador, esperar } = require('./cdp.js');

const BASE = (process.env.UPA_URL || 'http://localhost/upa24h').replace(/\/$/, '');
const API = `${BASE}/backend/api.php`;
const MYSQL = path.join(process.env.XAMPP_DIR || 'C:\\xampp', 'mysql', 'bin', 'mysql.exe');

let falhas = 0;
let total = 0;
function verificar(condicao, descricao, detalhe = '') {
  total++;
  if (condicao) console.log(`  ✔ ${descricao}`);
  else { falhas++; console.log(`  ✖ ${descricao}${detalhe ? `\n      ${detalhe}` : ''}`); }
}

/** Executa SQL no MySQL do XAMPP e devolve as linhas (colunas separadas por TAB). */
function sql(consulta) {
  const saida = execFileSync(MYSQL, ['-uroot', '-N', '--default-character-set=utf8mb4', 'upa24h', '-e', consulta], { encoding: 'utf8' });
  return saida.trim() ? saida.trim().split(/\r?\n/).map(l => l.split('\t')) : [];
}
const um = consulta => sql(consulta)[0]?.[0];

/** Cliente HTTP com cookie de sessão (um por perfil). */
function cliente() {
  let cookie = '';
  return async function req(rota, { method = 'GET', corpo, url } = {}) {
    const res = await fetch(url || `${API}${rota}`, {
      method,
      headers: { ...(cookie ? { Cookie: cookie } : {}), ...(corpo ? { 'Content-Type': 'application/json' } : {}) },
      body: corpo ? JSON.stringify(corpo) : undefined
    });
    // Após o login o PHP renova o id da sessão: vale o último cookie enviado.
    const cookies = res.headers.getSetCookie?.() || [];
    if (cookies.length) cookie = cookies[cookies.length - 1].split(';')[0];
    const texto = await res.text();
    let body = texto;
    try { body = JSON.parse(texto); } catch { /* HTML do relatório */ }
    return { status: res.status, body };
  };
}

async function testesApi() {
  console.log('\n=== API e permissões no servidor ===');
  const anon = cliente();
  const st = await anon('/status');
  verificar(st.body?.banco === true, 'backend responde e o banco MySQL está conectado');
  verificar((await anon('/sync')).status === 401, 'dados não são entregues sem login (401)');
  verificar((await anon('/auth/login', { method: 'POST', corpo: { identificador: '111.444.777-35', senha: 'errada' } })).status === 401,
    'senha incorreta é recusada pelo servidor (401)');
  verificar(Number(um("SELECT COUNT(*) FROM logs_auditoria WHERE acao = 'Falha de login'")) > 0, 'falha de login registrada na tabela logs_auditoria');

  // Cidadão: só os próprios dados, sem relatórios e sem trocar o próprio perfil
  const cid = cliente();
  const lc = await cid('/auth/login', { method: 'POST', corpo: { identificador: '33366699957', senha: 'paciente123' } });
  verificar(lc.status === 200 && lc.body.user?.perfil === 'Paciente', `cidadão autenticado no MySQL (perfil ${lc.body.user?.perfil})`);
  const dados = (await cid('/sync')).body.colecoes || {};
  const outros = (dados.upa_agendamentos || []).filter(a => a.cpf !== '333.666.999-57');
  verificar(outros.length === 0, `cidadão recebe só os próprios agendamentos (${(dados.upa_agendamentos || []).length} dele, ${outros.length} de outros)`);
  verificar((dados.upa_usuarios || []).length === 1 && (dados.upa_logs || []).length === 0 && (dados.upa_vacinacao_estoque || []).length === 0,
    'cidadão não recebe outras contas, logs nem estoque');
  verificar((await cid('/relatorios')).status === 403, 'cidadão não acessa relatórios gerenciais (403)');
  const proprio = dados.upa_usuarios[0];
  await cid('/sync/upa_usuarios', { method: 'PUT', corpo: { lista: [{ ...proprio, perfil: 'Administrador' }] } });
  verificar(um("SELECT p.nome FROM usuarios u JOIN perfis p ON p.id = u.perfil_id WHERE u.cpf = '333.666.999-57'") === 'Paciente',
    'cidadão não consegue se promover a Administrador');
  verificar((await cid('/sync/upa_vacinacao_estoque', { method: 'PUT', corpo: { lista: [] } })).status === 403,
    'cidadão não grava estoque de vacinas (403)');

  // Recepção: relatórios sim, parâmetros de estoque mínimo não
  const rec = cliente();
  await rec('/auth/login', { method: 'POST', corpo: { identificador: '444.777.000-83', senha: 'recep123' } });
  verificar((await rec('/relatorios')).status === 200, 'recepção acessa a lista de relatórios');
  verificar((await rec('/sync/upa_vacinacao_minimos', { method: 'PUT', corpo: { lista: {} } })).status === 403,
    'recepção não altera estoque mínimo (403, exclusivo do Administrador)');
  verificar(Number(um("SELECT COUNT(*) FROM logs_auditoria WHERE acao = 'Acesso negado'")) > 0, 'acessos negados ficam na auditoria');
}

async function testesNavegador() {
  console.log('\n=== Aplicação no navegador com o banco ===');
  const navegador = await abrirNavegador();
  const p = navegador.pagina;
  try {
    await p.navegar(`${BASE}/index.html`);
    await p.avaliar('localStorage.clear(); sessionStorage.clear(); location.reload()');
    await p.aguardar('document.getElementById("login-form-element")', 15000);
    verificar(await p.avaliar('Persistencia.online === true'), 'aplicação detecta o backend PHP + MySQL');

    await p.avaliar(`(() => {
      document.getElementById('login-username').value = '111.444.777-35';
      document.getElementById('login-password').value = 'admin';
      document.getElementById('login-form-element').requestSubmit();
    })()`);
    await p.aguardar('App.usuario && !document.getElementById("login-overlay")', 20000);
    await p.avaliar('Persistencia.enviarPendentes()');
    await esperar(800);
    verificar(/Banco MySQL conectado/.test(await p.avaliar('document.querySelector(".sidebar-versao").textContent')),
      'menu indica "Banco MySQL conectado"');

    const contagens = Object.fromEntries(['agendamentos', 'consultas', 'exames', 'lotes', 'campanhas', 'aplicacoes_vacina', 'cidadaos', 'logs_auditoria']
      .map(t => [t, Number(um(`SELECT COUNT(*) FROM ${t}`))]));
    verificar(Object.values(contagens).every(n => n > 0), `tabelas preenchidas pela aplicação ${JSON.stringify(contagens)}`);

    // Novo agendamento pela tela → linha na tabela agendamentos (com JOIN no cidadão)
    const dias = 10 + Math.floor(Math.random() * 300);
    const hora = `${String(7 + Math.floor(Math.random() * 10)).padStart(2, '0')}:${['00', '15', '30', '45'][Math.floor(Math.random() * 4)]}`;
    const antes = await p.avaliar('AgendamentosAPI.getAll().map(a => a.id)');
    await p.avaliar(`(() => {
      App.showNovoAgendamentoModal();
      const cpf = document.getElementById('ag-cpf');
      cpf.value = '33366699957';
      cpf.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('ag-data').value = Util.dataLocalISO(new Date(Date.now() + ${dias} * 86400000));
      document.getElementById('ag-horario').value = '${hora}';
      document.getElementById('modal-confirm-btn').click();
    })()`);
    await p.aguardar('!document.getElementById("app-modal").classList.contains("active")', 6000).catch(() => {});
    const novo = (await p.avaliar('AgendamentosAPI.getAll().map(a => a.id)')).find(id => !antes.includes(id));
    await p.avaliar('Persistencia.enviarPendentes()');
    await esperar(500);
    const linha = sql(`SELECT a.codigo, c.nome, u.nome FROM agendamentos a JOIN cidadaos c ON c.id = a.cidadao_id
                       LEFT JOIN unidades u ON u.id = a.unidade_id WHERE a.codigo = '${String(novo).replace(/'/g, '')}'`)[0];
    verificar(novo && linha?.[1] === 'Maria da Silva Santos', `agendamento ${novo} criado na tela foi gravado no MySQL (${linha?.join(' · ')})`);

    // Alteração feita direto no banco aparece na aplicação (o MySQL é a fonte dos dados)
    sql(`UPDATE agendamentos SET status = 'Confirmado' WHERE codigo = '${String(novo).replace(/'/g, '')}'`);
    await p.avaliar('location.reload()');
    await p.aguardar('App.usuario && document.querySelector("#screen-container .page")', 20000);
    const status = await p.avaliar(`AgendamentosAPI.getAll().find(a => a.id === ${JSON.stringify(novo)})?.status`);
    verificar(status === 'Confirmado', `alteração feita no banco aparece na aplicação após recarregar (status ${status})`);

    // Tela de relatórios e documentos gerados pelo servidor
    await p.avaliar('App.goTo("relatorios")');
    await p.aguardar('document.querySelector("#page-relatorios")');
    verificar(await p.avaliar('document.querySelector("[data-box=relatorios-offline]").hidden && !document.querySelector("form[data-relatorio] button").disabled'),
      'tela Relatórios habilitada com o banco conectado');
    const relatorio = async (tipo, filtros = {}) => p.avaliar(`fetch(Persistencia.urlRelatorio(${JSON.stringify(tipo)}, ${JSON.stringify(filtros)})).then(async r => ({ status: r.status, html: await r.text() }))`);
    const ficha = await relatorio('ficha-cidadao', { cpf: '333.666.999-57' });
    verificar(ficha.status === 200 && ficha.html.includes('Maria da Silva Santos') && ficha.html.includes(novo),
      'relatório mestre-detalhe "Ficha do cidadão" traz o cidadão e o agendamento criado');
    const ag = await relatorio('agendamentos', { unidade: 'Unidade Centro' });
    verificar(ag.status === 200 && ag.html.includes('Totais por unidade') && ag.html.includes('Unidade Centro'), 'relatório "Agendamentos por período" com filtros e totais');
    const est = await relatorio('estoque-vacinas');
    verificar(est.status === 200 && est.html.includes('Doses aplicadas deste lote') && /LOT-/.test(est.html), 'relatório mestre-detalhe "Estoque de vacinas por lote"');
    verificar(Number(um("SELECT COUNT(*) FROM logs_auditoria WHERE modulo = 'RELATORIOS'")) > 0, 'emissão de relatório registrada na auditoria');

    const erros = p.limparErros().filter(e => !/favicon/i.test(e));
    verificar(erros.length === 0, 'nenhum erro de JavaScript no navegador', erros.join(' | '));

    await p.avaliar('App.sair()');
    await p.aguardar('document.getElementById("login-overlay")');
    const me = await p.avaliar(`fetch('backend/api.php/auth/me').then(r => r.status)`);
    verificar(me === 401, 'logout encerra a sessão também no servidor');
  } finally {
    await navegador.fechar();
  }
}

/**
 * Integridade com vários usuários ao mesmo tempo: códigos repetidos, CPF
 * duplicado, agendamento de outra pessoa, autoria dos logs, baixas
 * simultâneas no estoque e conta desativada com sessão aberta.
 */
async function testesIntegridade() {
  console.log('\n=== Integridade com vários usuários ===');
  const entrar = async (id, senha) => {
    const c = cliente();
    await c('/auth/login', { method: 'POST', corpo: { identificador: id, senha } });
    return c;
  };
  const adm = await entrar('11144477735', 'admin');
  const rec = await entrar('44477700083', 'recep123');
  const cid = await entrar('33366699957', 'paciente123');
  const sufixo = String(Date.now()).slice(-6);

  // Dois navegadores geram o mesmo código para agendamentos diferentes
  const codigo = `#8${sufixo}`;
  const base = { data: '10/12/2030', especialidade: 'Clínica Geral', medico: 'Dr. Manoel Joaquim', unidade: 'Unidade Centro', status: 'Pendente' };
  await rec('/sync/upa_agendamentos', { method: 'PUT', corpo: { lista: [{ ...base, id: codigo, paciente: 'Luciana Ferreira', cpf: '123.456.789-00', horario: '08:00', criadoEm: `${sufixo}-a` }] } });
  const r2 = await adm('/sync/upa_agendamentos', { method: 'PUT', corpo: { lista: [{ ...base, id: codigo, paciente: 'Marcos Oliveira', cpf: '987.654.321-00', horario: '08:30', criadoEm: `${sufixo}-b` }] } });
  const novo = r2.body.renomeados?.[codigo];
  const pacienteDe = c => um(`SELECT ci.nome FROM agendamentos a JOIN cidadaos ci ON ci.id = a.cidadao_id WHERE a.codigo = '${c}'`);
  verificar(pacienteDe(codigo) === 'Luciana Ferreira' && novo && pacienteDe(novo) === 'Marcos Oliveira',
    `código repetido não sobrescreve: o segundo agendamento virou ${novo}`);

  // Cidadão tenta tomar o agendamento de outra pessoa ou criar um novo
  await cid('/sync/upa_agendamentos', { method: 'PUT', corpo: { lista: [
    { ...base, id: codigo, paciente: 'Maria da Silva Santos', cpf: '333.666.999-57', horario: '08:00', status: 'Cancelado' },
    { ...base, id: `#7${sufixo}`, paciente: 'Maria da Silva Santos', cpf: '333.666.999-57', horario: '09:00', unidade: `Unidade X${sufixo}` }
  ] } });
  verificar(pacienteDe(codigo) === 'Luciana Ferreira' && um(`SELECT status FROM agendamentos WHERE codigo = '${codigo}'`) === 'Pendente',
    'cidadão não altera agendamento de outra pessoa');
  verificar(um(`SELECT COUNT(*) FROM agendamentos WHERE codigo = '#7${sufixo}'`) === '0' && um(`SELECT COUNT(*) FROM unidades WHERE nome = 'Unidade X${sufixo}'`) === '0',
    'cidadão não cria agendamento nem unidade pela API');

  // Cadastro com CPF de outra conta é recusado
  const contaAntes = um("SELECT CONCAT(codigo, '|', nome) FROM usuarios WHERE cpf = '222.555.888-46'");
  const rCpf = await adm('/sync/upa_usuarios', { method: 'PUT', corpo: { lista: [{ id: `x-${sufixo}`, nome: 'Pessoa Nova', cpf: '222.555.888-46', email: `n${sufixo}@x.com`, senha: 'x123', perfil: 'Cidadão' }] } });
  verificar(um("SELECT CONCAT(codigo, '|', nome) FROM usuarios WHERE cpf = '222.555.888-46'") === contaAntes && rCpf.body.rejeitados?.[`x-${sufixo}`],
    'CPF já cadastrado não sobrescreve a conta existente');

  // Log enviado pelo cidadão fica no nome dele
  await cid('/sync/upa_logs', { method: 'PUT', corpo: { lista: [{ id: `LOG-${sufixo}`, dataHora: '02/12/2026 10:00:00', acao: 'Teste de autoria', usuario: 'Administrador do Sistema', tipo: 'Erro' }] } });
  verificar(um(`SELECT usuario FROM logs_auditoria WHERE codigo = 'LOG-${sufixo}'`) === 'Maria da Silva Santos', 'log é gravado no nome de quem está logado');

  // Duas salas de vacina dão baixa no mesmo lote partindo da mesma quantidade
  const lote = (await adm('/sync')).body.colecoes.upa_vacinacao_estoque.find(l => l.quantidade >= 2);
  const q0 = lote.quantidade;
  for (const c of [rec, adm]) {
    await c('/sync/upa_vacinacao_estoque', { method: 'PUT', corpo: { lista: [{ ...lote, quantidade: q0 - 1, _quantidadeBase: q0 }] } });
  }
  const q2 = Number(um(`SELECT quantidade FROM lotes WHERE codigo = '${lote.id}'`));
  verificar(q2 === q0 - 2, `baixas simultâneas no lote ${lote.id} somam (${q0} → ${q2})`);
  await adm('/sync/upa_vacinacao_estoque', { method: 'PUT', corpo: { lista: [{ ...lote, quantidade: q0, _quantidadeBase: q2 }] } });

  // Conta desativada perde a sessão que já estava aberta
  const idRec = um("SELECT id FROM usuarios WHERE cpf = '444.777.000-83'");
  sql(`UPDATE usuarios SET status = 'Inativo' WHERE id = ${idRec}`);
  const negado = (await rec('/sync')).status;
  sql(`UPDATE usuarios SET status = 'Ativo' WHERE id = ${idRec}`);
  verificar(negado === 401, `conta desativada perde a sessão aberta (HTTP ${negado})`);
}

/** CPF válido aleatório (para cadastros de teste que não colidem entre execuções). */
function gerarCpf() {
  const n = Array.from({ length: 9 }, () => Math.floor(Math.random() * 10));
  const dv = base => { const s = base.reduce((t, d, i) => t + d * (base.length + 1 - i), 0) % 11; return s < 2 ? 0 : 11 - s; };
  n.push(dv(n)); n.push(dv(n));
  const d = n.join('');
  return `${d.slice(0, 3)}.${d.slice(3, 6)}.${d.slice(6, 9)}-${d.slice(9)}`;
}

/**
 * Dois navegadores abertos ao mesmo tempo (Administrador e Recepção):
 * alteração de um aparece sozinha no outro, edição sobre dado antigo vira
 * conflito (sem sobrescrever), hashes de senha não ficam no navegador, troca
 * de senha pelo servidor e conta desativada sai da tela aberta.
 */
async function testesDoisNavegadores() {
  console.log('\n=== Dois usuários ao mesmo tempo no navegador ===');
  const api = cliente();
  await api('/auth/login', { method: 'POST', corpo: { identificador: '11144477735', senha: 'admin' } });
  const sufixo = String(Date.now()).slice(-6);
  const ag1 = `#6${sufixo}`;
  const ag2 = `#5${sufixo}`;
  const base = { paciente: 'Luciana Ferreira', cpf: '123.456.789-00', data: '15/12/2031', especialidade: 'Clínica Geral', medico: 'Dr. Manoel Joaquim', unidade: 'Unidade Centro', status: 'Pendente', badge: 'b-yellow' };
  await api('/sync/upa_agendamentos', { method: 'PUT', corpo: { lista: [{ ...base, id: ag1, horario: '07:00' }, { ...base, id: ag2, horario: '07:15' }] } });

  const entrar = async (cpf, senha) => {
    const nav = await abrirNavegador();
    const p = nav.pagina;
    await p.navegar(`${BASE}/index.html`);
    await p.avaliar('localStorage.clear(); sessionStorage.clear(); location.reload()');
    await p.aguardar('document.getElementById("login-form-element")', 15000);
    await p.avaliar(`(() => {
      document.getElementById('login-username').value = '${cpf}';
      document.getElementById('login-password').value = '${senha}';
      document.getElementById('login-form-element').requestSubmit();
    })()`);
    await p.aguardar('App.usuario && !document.getElementById("login-overlay")', 20000);
    await p.avaliar(`App.goTo('agendamentos')`);
    await p.avaliar(`(() => { window.__avisos = []; const t = App.toast.bind(App); App.toast = (m, k) => { window.__avisos.push(m); return t(m, k); }; })()`);
    return nav;
  };
  const navA = await entrar('111.444.777-35', 'admin');
  const navR = await entrar('444.777.000-83', 'recep123');
  const A = navA.pagina;
  const R = navR.pagina;
  try {
    verificar(await A.avaliar(`JSON.parse(localStorage.upa_usuarios).every(u => !('senha' in u))`),
      'hashes de senha não chegam ao navegador (nem para o Administrador)');

    // A Recepção localiza o cidadão pelo CPF no agendamento (a lista de contas vem do banco)
    await R.avaliar(`(() => { App.showNovoAgendamentoModal(); const c = document.getElementById('ag-cpf'); c.value = '33366699957'; c.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await esperar(300);
    const achou = await R.avaliar(`[...document.querySelectorAll('#app-modal input')].some(i => i.value === 'Maria da Silva Santos')`);
    await R.avaliar('App.closeModal()');
    verificar(achou, 'Recepção localiza o cidadão pelo CPF ao criar agendamento');
    verificar(await R.avaliar(`(() => { const u = JSON.parse(localStorage.upa_usuarios); return u.some(x => x.perfil === 'Cidadão' || x.perfil === 'Paciente') && !u.some(x => x.perfil === 'Administrador') && u.every(x => !('senha' in x)); })()`),
      'equipe recebe as contas de cidadão (sem senha) e não as de outros funcionários');

    // Alteração do Administrador aparece sozinha na tela aberta da Recepção
    await A.avaliar(`AgendamentosAPI.confirmar('${ag1}').then(() => Persistencia.enviarPendentes())`);
    const t0 = Date.now();
    let recebeu = true;
    try {
      await R.aguardar(`AgendamentosAPI.getAll().find(a => a.id === '${ag1}')?.status === 'Confirmado'`, 30000);
    } catch { recebeu = false; }
    verificar(recebeu, `alteração de outro usuário aparece sem recarregar (${Math.round((Date.now() - t0) / 1000)}s)`);

    // Edição sobre versão antiga: recusada, sem desfazer a do outro
    await A.avaliar(`AgendamentosAPI.cancelar({ id: '${ag2}', justificativa: 'Teste de conflito' }).then(() => Persistencia.enviarPendentes())`);
    await R.avaliar(`AgendamentosAPI.confirmar('${ag2}').then(() => Persistencia.enviarPendentes())`);
    await R.aguardar(`AgendamentosAPI.getAll().find(a => a.id === '${ag2}')?.status === 'Cancelado'`, 10000).catch(() => {});
    verificar(um(`SELECT status FROM agendamentos WHERE codigo = '${ag2}'`) === 'Cancelado',
      'edição feita sobre dado desatualizado não sobrescreve a de outra pessoa');
    verificar(await R.avaliar(`AgendamentosAPI.getAll().find(a => a.id === '${ag2}')?.status === 'Cancelado' && window.__avisos.some(m => /outra pessoa alterou/.test(m))`),
      'quem editou o dado antigo é avisado e recebe a versão atual');

    // Troca de senha pelo servidor; depois disso, editar o próprio perfil continua funcionando
    const trocar = (atual, nova) => R.avaliar(`(async () => {
      const root = document.createElement('div');
      root.innerHTML = '<input id="senha-atual" value="${atual}"><input id="senha-nova" value="${nova}"><input id="senha-confirma" value="${nova}">';
      await App.alterarSenha(root);
      return window.__avisos[window.__avisos.length - 1];
    })()`);
    verificar(/incorreta/i.test(await trocar('errada1', 'novaSenha9')), 'troca de senha com senha atual errada é recusada pelo servidor');
    await trocar('recep123', 'novaSenha9');
    const comNova = await cliente()('/auth/login', { method: 'POST', corpo: { identificador: '44477700083', senha: 'novaSenha9' } });
    const tel = `(11) 9${sufixo.slice(0, 4)}-${sufixo.slice(2)}`;
    await R.avaliar(`(UsuariosAPI.atualizarDados(App.usuario.id, { telefone: '${tel}' }), Persistencia.enviarPendentes())`);
    await trocar('novaSenha9', 'recep123');
    verificar(comNova.status === 200 && um("SELECT telefone FROM usuarios WHERE cpf = '444.777.000-83'") === tel,
      'troca de senha validada no servidor e o perfil segue editável depois dela');

    // Cadastro: o hash da conta nova vai ao banco e sai do navegador
    const cpf = gerarCpf();
    await A.avaliar(`UsuariosAPI.processarCadastro({ perfil: 'Cidadão', nome: 'Teste ${sufixo}', cpf: '${cpf}', email: 't${sufixo}@exemplo.com', senha: 'abc12345', sus: '898001${sufixo}000', nascimento: '1990-05-10' }).then(() => Persistencia.enviarPendentes())`);
    verificar(/^pbkdf2:/.test(um(`SELECT senha_hash FROM usuarios WHERE cpf = '${cpf}'`) || '') &&
      await A.avaliar(`JSON.parse(localStorage.upa_usuarios).every(u => !('senha' in u))`),
      'conta cadastrada é gravada com hash e o hash não fica no navegador');

    // Conta desativada: a tela aberta volta para o login sozinha
    sql("UPDATE usuarios SET status = 'Inativo' WHERE cpf = '444.777.000-83'");
    let saiu = true;
    try { await R.aguardar('document.getElementById("login-form-element")', 30000); } catch { saiu = false; }
    sql("UPDATE usuarios SET status = 'Ativo' WHERE cpf = '444.777.000-83'");
    verificar(saiu, 'conta desativada é desconectada da tela que estava aberta');

    // 403 (senha errada) e 401 (conta desativada) foram provocados pelo próprio teste.
    const erros = [...A.limparErros(), ...R.limparErros()].filter(e => !/status of (401|403).*\/(auth\/senha|sync|auth\/me)/.test(e));
    verificar(erros.length === 0, 'nenhum erro de JavaScript nos dois navegadores', erros.join(' | '));
  } finally {
    sql("UPDATE usuarios SET status = 'Ativo' WHERE cpf = '444.777.000-83'");
    await navA.fechar();
    await navR.fechar();
  }
}

function testesEstrutura() {
  console.log('\n=== Estrutura do banco ===');
  const tabelas = Number(um("SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = 'upa24h'"));
  verificar(tabelas >= 6, `banco relacional com ${tabelas} tabelas (mínimo 6)`);
  const fks = Number(um("SELECT COUNT(*) FROM information_schema.referential_constraints WHERE constraint_schema = 'upa24h'"));
  verificar(fks > 0, `${fks} chaves estrangeiras (relacionamentos 1:N)`);
  verificar(Number(um('SELECT COUNT(*) FROM profissional_unidade')) > 0 && Number(um('SELECT COUNT(*) FROM campanha_unidade')) > 0,
    'tabelas associativas N:N preenchidas (profissional_unidade, campanha_unidade)');
  verificar(Number(um("SELECT COUNT(*) FROM usuarios WHERE senha_hash NOT LIKE 'pbkdf2:%'")) === 0, 'nenhuma senha em texto puro no banco');
}

(async () => {
  try {
    await testesApi();
    await testesNavegador();
    await testesIntegridade();
    await testesDoisNavegadores();
    testesEstrutura();
  } catch (err) {
    falhas++;
    console.error('\nFalha inesperada:', err.message);
    if (/ECONNREFUSED|fetch failed/i.test(err.message)) console.error('O Apache do XAMPP está ligado e o projeto publicado em', BASE, '?');
  }
  console.log(`\n${total - falhas}/${total} verificações passaram.`);
  process.exit(falhas ? 1 : 0);
})();
