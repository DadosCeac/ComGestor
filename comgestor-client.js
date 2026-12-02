(function () {
  const CONVEX_URL = "https://compassionate-platypus-707.convex.cloud";

  async function getToken() {
    if (!window.Clerk || typeof window.Clerk.load !== "function") {
      throw new Error("O Clerk não foi carregado.");
    }

    await window.Clerk.load();
    if (!window.Clerk.isSignedIn || !window.Clerk.session) {
      throw new Error("Sessão não autenticada.");
    }

    const token = await window.Clerk.session.getToken();
    if (!token) throw new Error("Não foi possível obter o token de sessão do Clerk.");
    return token;
  }

  async function callConvex(kind, path, args) {
    const token = await getToken();
    const response = await fetch(`${CONVEX_URL}/api/${kind}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ path, args }),
    });

    let result;
    try {
      result = await response.json();
    } catch {
      throw new Error(`Resposta inválida do Convex (HTTP ${response.status}).`);
    }

    if (!result || !response.ok || result.status !== "success") {
      const message = result?.errorMessage || `Falha na chamada Convex (HTTP ${response.status}).`;
      if (/Could not find public function/i.test(message)) {
        throw new Error("O recurso de sugestões ainda não está disponível no Convex publicado.");
      }
      if (/not authenticated|unauthenticated|invalid.*token|token.*invalid/i.test(message)) {
        throw new Error("O Convex recusou o token de sessão do Clerk. Confira a integração Convex e os claims do token de sessão.");
      }
      throw new Error(message);
    }
    return result.value;
  }

  async function minhaSessao() {
    return callConvex("query", "usuarios:minhaSessao", {});
  }

  async function listarCards(quadros) {
    const resultados = await Promise.all(quadros.map(async (quadro) => {
      const documentos = await callConvex("query", "cards:listarPorQuadro", { quadro_id: quadro.id });
      return documentos.map((documento) => ({ documento, quadro }));
    }));

    let idLocal = 1;
    return resultados.flat().map(({ documento, quadro }) => {
      const dados = documento.dados_interface && typeof documento.dados_interface === "object"
        ? documento.dados_interface
        : {};
      const areaOrigem = documento.quadro_nome || quadro.nome;
      const areasCompartilhadas = [
        ...(documento.visibilidade === "PESSOAS_ESPECIFICAS"
          ? []
          : String(dados.sharedWith || "").split(",").map((area) => area.trim())),
        ...(documento.areas_compartilhadas || []),
      ].filter((area, index, list) => area && area !== "Equipe" && area !== areaOrigem && list.indexOf(area) === index);
      const usuariosCompartilhados = [
        ...String(dados.selectedUsers || "").split(",").map((nome) => nome.trim().replace(/^@/, "")),
        ...(documento.usuarios_compartilhados || []).map((usuario) => usuario.nome),
      ].filter((nome, index, list) => nome && list.indexOf(nome) === index);
      return {
        ...dados,
        id: idLocal++,
        _convexId: documento._id,
        _convexBoardId: documento.quadro_id,
        title: dados.title || documento.titulo,
        desc: dados.desc || documento.descricao || "",
        area: areaOrigem,
        createdArea: dados.createdArea || areaOrigem,
        colorArea: dados.colorArea || areaOrigem,
        sharedWith: areasCompartilhadas.join(", "),
        sharedAreas: areasCompartilhadas,
        sharedUsers: usuariosCompartilhados,
        responsible: documento.responsavel_atual?.nome || dados.responsible || areaOrigem,
        _responsavelAtualId: documento.responsavel_atual?.id,
        urgencia: documento.urgente ? "Sim" : "Não",
        visibility: documento.visibilidade === "PESSOAS_ESPECIFICAS" ? "selected" : "area",
        status: dados.status || "A Fazer",
        archived: Boolean(dados.archived || documento.suspenso_indeterminado),
        actions: Array.isArray(dados.actions) ? dados.actions : [],
        comments: Array.isArray(dados.comments) ? dados.comments : [],
        tags: Array.isArray(dados.tags) ? dados.tags : [],
        history: Array.isArray(dados.history) ? dados.history : [],
      };
    });
  }

  async function persistirCard(card, quadro) {
    const nomesSelecionados = String(card.selectedUsers || "")
      .split(",")
      .map((nome) => nome.trim().replace(/^@/, ""))
      .filter(Boolean);
    const compartilharCom = nomesSelecionados.map((nome) => {
      const usuario = (window.COMGESTOR_SESSION?.usuarios || []).find(
        (item) => item.nome.toLowerCase() === nome.toLowerCase()
      );
      if (!usuario) throw new Error(`Não foi possível localizar o usuário ${nome} para compartilhar.`);
      return usuario.email;
    });
    return callConvex("mutation", "cards:persistirDoApp", {
      card_id: card._convexId,
      quadro_id: quadro.id,
      titulo: card.title,
      descricao: card.desc || undefined,
      urgente: card.urgencia === "Sim",
      visibilidade: card.visibility === "selected" ? "PESSOAS_ESPECIFICAS" : "EQUIPE_INTEIRA",
      suspenso_indeterminado: card.status === "Suspenso",
      dados_interface: card,
      compartilhar_com: compartilharCom,
    });
  }

  async function reordenarCard(cardId, statusNome, antesDeCardId) {
    return callConvex("mutation", "cards:reordenar", {
      card_id: cardId,
      status_nome: statusNome,
      antes_de_card_id: antesDeCardId,
    });
  }

  async function transferirCard(cardId, quadroDestino) {
    return callConvex("mutation", "cards:transferir", {
      card_id: cardId,
      quadro_destino_id: quadroDestino.id,
    });
  }

  async function compartilharCard(cardId, quadroDestino) {
    return callConvex("mutation", "cards:compartilharComQuadro", {
      card_id: cardId,
      quadro_destino_id: quadroDestino.id,
    });
  }

  async function compartilharComUsuario(cardId, usuarioId) {
    return callConvex("mutation", "cards:compartilharComUsuario", {
      card_id: cardId,
      usuario_id: usuarioId,
    });
  }

  async function atribuirResponsavel(cardId, usuarioId) {
    return callConvex("mutation", "cards:atribuirResponsavel", {
      card_id: cardId,
      responsavel_id: usuarioId,
    });
  }

  async function listarSugestoes() {
    return callConvex("query", "sugestoes:listar", {});
  }

  async function criarSugestao(texto) {
    return callConvex("mutation", "sugestoes:criar", { texto });
  }

  async function comentarSugestao(sugestaoId, texto) {
    return callConvex("mutation", "sugestoes:comentar", { sugestao_id: sugestaoId, texto });
  }

  async function alternarCurtidaSugestao(sugestaoId) {
    return callConvex("mutation", "sugestoes:alternarCurtida", { sugestao_id: sugestaoId });
  }

  async function responderPesquisaSatisfacao(nota) {
    return callConvex("mutation", "sugestoes:responderPesquisa", { nota });
  }

  function temPermissao(codigo) {
    return Object.prototype.hasOwnProperty.call(
      window.COMGESTOR_SESSION?.permissoes || {},
      codigo
    );
  }

  function exigirPermissao(codigo) {
    if (temPermissao(codigo)) return true;
    if (typeof window.toast === "function") {
      window.toast(`Seu perfil não possui a permissão ${codigo}.`);
    }
    return false;
  }

  window.ComGestorConvex = {
    callConvex,
    alternarCurtidaSugestao,
    comentarSugestao,
    criarSugestao,
    exigirPermissao,
    listarCards,
    listarSugestoes,
    minhaSessao,
    persistirCard,
    reordenarCard,
    responderPesquisaSatisfacao,
    compartilharCard,
    compartilharComUsuario,
    atribuirResponsavel,
    temPermissao,
    transferirCard,
  };
})();
