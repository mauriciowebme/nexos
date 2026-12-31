/**
 * v3.97 (T072) — unidade do estado do chat (o módulo puro, sem React e sem rede).
 *
 * Por que existe: os defeitos do T072 nascem no ESTADO (`frontend/src/lib/conversa.ts`), e a
 * suíte de contrato só exercita rotas — nenhum teste tocava este arquivo. Aqui o transporte é
 * injetado, então dá para provar "a tarefa é registrada na conversa que pediu" e "a pergunta do
 * turno em curso sobrevive ao semear" sem subir servidor nem navegador.
 *
 * Roda com `npm run test:conversa`.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  chaveConversa, definirConversa, definirModeloDoChat, enviar, estado, pedirParada, reativar, registrarTarefa, repetirUltima, semear, tarefaViva,
  capturaNaJanela, estadoFechoVoz, falaExpirada, JANELA_VOZ_MS, JUNTA_FALA_MS,
  nomeDoCartao, podeContinuarFala, retirarVozDaFila, tarefasQueSumiram, textoFechoVoz, VALIDADE_FALA_MS, type Transportar,
  rotuloDasTarefas, saudacao, quandoCurto,
} from "../frontend/src/lib/conversa";
import type { EventoTransporte, SegmentoRastro } from "../frontend/src/lib/conversa";
import { enderecoDe, lerEndereco } from "../frontend/src/lib/rota";
import { decidirFala, JANELA_ATIVACAO_MS, localizarAtivacao } from "../frontend/src/lib/conversa";

const TENANT = "teste";

test("T072 — o transporte recebe a CHAVE da conversa (id da tarefa vai para ela, não para a gaveta)", async () => {
  const chave = chaveConversa(TENANT, "c11");
  definirConversa(chave, 11);
  let recebida = "";
  await new Promise<void>((resolve) => {
    void enviar(chave, "pergunta A", "gaveta-x", TENANT, async (_pedido, _onEvent, chaveDoTurno) => {
      recebida = String(chaveDoTurno ?? "");
      resolve();
      return { resposta: "ok" };
    });
  });
  assert.equal(recebida, chave, "a chave passada ao transporte é a da conversa, não a da gaveta");
});

/* v3.108 — o reenvio escolhe o mesmo caminho da voz e volta ao texto quando o modo está desligado. */
test("v3.108 — tentar de novo preserva voz e deixa o envio de texto sem voz", async () => {
  for (const [nome, originalVoz, modoLigado, repeticaoVoz] of [
    ["voz", true, true, true],
    ["texto", false, true, undefined],
    ["desligado", true, false, undefined],
  ] as const) {
    const chave = chaveConversa(TENANT, `repetir-${nome}`);
    const texto = "Pergunta para repetir";
    const memoria = "gaveta-x";
    const pedidos: Parameters<Transportar>[0][] = [];
    let dadosVoz: Record<string, unknown> | null = null;
    let concluirReenvio: () => void;
    const reenviado = new Promise<void>((resolve) => { concluirReenvio = resolve; });
    const transportar: Transportar = async (pedido, emitir) => {
      pedidos.push(pedido);
      if (pedidos.length === 1) {
        emitir({ tipo: "erro", detalhe: "falha de teste" });
        return {};
      }
      if (!repeticaoVoz) concluirReenvio();
      return { resposta: "ok", conversa_id: 108, tarefa_id: "tarefa-voz" };
    };
    await new Promise<void>((resolve) => {
      enviar(chave, texto, memoria, TENANT, transportar, undefined, undefined, {
        ...(originalVoz ? { voz: true } : {}), aoTerminar: () => resolve(),
      });
    });
    assert.equal(estado(chave).fila.length, 0);
    assert.equal(estado(chave).msgs.at(-1)?.falha, true);

    const enviarComandoVoz = (comando: string) => {
      enviar(chave, comando, memoria, TENANT, transportar, undefined, undefined, {
        voz: true,
        aoTerminar: (dados) => {
          dadosVoz = dados;
          concluirReenvio();
        },
      });
    };
    const resultado = repetirUltima(chave, memoria, TENANT, transportar, modoLigado ? enviarComandoVoz : undefined);
    assert.equal(resultado, modoLigado ? "enviada" : "voz-em-texto");
    assert.deepEqual(pedidos.map(p => p.pergunta), [texto, texto]);
    assert.equal(pedidos[0]?.voz, originalVoz ? true : undefined);
    assert.equal(pedidos[1]?.voz, repeticaoVoz);
    assert.equal("voz" in pedidos[1], Boolean(repeticaoVoz));
    await reenviado;
    if (repeticaoVoz) assert.equal(dadosVoz?.tarefa_id, "tarefa-voz");
  }
});

test("T072 — 'parar' acha a tarefa na chave da conversa (botão deixa de ser mudo)", () => {
  const chave = chaveConversa(TENANT, "c12");
  definirConversa(chave, 12);
  /* o transporte real faz isso; aqui o registro é direto para provar o estado */
  registrarTarefa(chave, "tarefa-12");
  const snap = estado(chave);
  assert.equal(snap.tarefaId, "tarefa-12");
  /* `pedirParada` exige `rodando`: o turno é quem marca. Sem turno, devolve "" e não mexe no botão. */
  assert.equal(pedirParada(chave), "");
});

test("T072 — a pergunta do turno em curso sobrevive ao semear (não some ao voltar na conversa)", async () => {
  const chave = chaveConversa(TENANT, "c13");
  definirConversa(chave, 13);
  /* transporte que segura o turno: a promise só resolve no fim do teste */
  let soltar: () => void = () => {};
  const segura = new Promise<void>((r) => {
    soltar = r;
  });
  void enviar(chave, "pergunta do turno vivo", "gaveta-x", TENANT, async () => {
    await segura;
    return { resposta: "pronto" };
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(estado(chave).rodando, true, "o turno está rodando");

  /* histórico vazio como o servidor devolve no meio do turno (a mensagem só é gravada no fim) */
  semear(chave, []);
  const textos = estado(chave).msgs.map((m) => m.texto);
  assert.ok(textos.includes("pergunta do turno vivo"), "a pergunta continua na tela: " + JSON.stringify(textos));

  soltar();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(estado(chave).rodando, false);
});

test("T072 — reativar IGNORA tarefa de outra conversa (o fantasma de A dentro de B)", async () => {
  const chave = chaveConversa(TENANT, "c14");
  definirConversa(chave, 14);
  let chamou = 0;
  await reativar(
    chave,
    { id: "tarefa-de-outra", pergunta: "pergunta da conversa 99", parcial: "", conversaId: 99 },
    async () => {
      chamou++;
      return { resposta: "não devia" };
    },
  );
  assert.equal(chamou, 0, "não abre leitor para tarefa de outra conversa");
  assert.equal(estado(chave).msgs.length, 0, "nada foi empurrado na tela");
  assert.equal(estado(chave).rodando, false);
});

test("T072 — reativar da PRÓPRIA conversa adota, e o segundo leitor não abre", async () => {
  const chave = chaveConversa(TENANT, "c15");
  definirConversa(chave, 15);
  let chamou = 0;
  let soltar: () => void = () => {};
  const segura = new Promise<void>((r) => {
    soltar = r;
  });
  const correr = async () => {
    chamou++;
    await segura;
    return { resposta: "fim" };
  };
  const t = { id: "tarefa-15", pergunta: "pergunta 15", parcial: "", conversaId: 15 };
  const primeira = reativar(chave, t, correr);
  /* mesma tarefa, chamada concorrente (trocar de conversa e voltar) */
  await reativar(chave, t, correr);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(chamou, 1, "um leitor só para o mesmo stream");
  soltar();
  await primeira;
  assert.equal(estado(chave).rodando, false);
  assert.equal(tarefaViva(chave), "");
});

test("v3.106 — rascunho (conversa nova) manda conversa_id 0 e adota o id que o servidor cria", async () => {
  /* a chave do rascunho não tem conversa definida: é o estado de quem clicou "+ nova conversa" */
  const chave = chaveConversa(TENANT, "rascunho:106");
  let pedida: unknown = "nao-mandou";
  await new Promise<void>((resolve) => {
    void enviar(chave, "pergunta da conversa nova", "gaveta-x", TENANT, async (pedido) => {
      pedida = (pedido as { conversa_id?: unknown }).conversa_id;
      resolve();
      return { resposta: "ok", conversa_id: 106 };
    });
  });
  assert.equal(pedida, 0, "rascunho pede conversa NOVA (zero) — nunca a mais recente da gaveta");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(estado(chave).conversaId, 106, "a conversa adota o id criado pelo servidor");
});

/* v3.118.0: começo da captura, envelhecimento e continuação têm relógios próprios. */
test("v3.118.0 — ativação usa o início da captura, inclusive entre duas janelas", () => {
  const janelas = [{ inicio: 1000, fim: 1000 + JANELA_VOZ_MS }, { inicio: 50_000, fim: 95_000 }];
  assert.equal(capturaNaJanela(45_999, janelas), true);
  assert.equal(capturaNaJanela(46_000, janelas), false);
  assert.equal(capturaNaJanela(49_999, janelas), false);
  assert.equal(capturaNaJanela(50_000, janelas), true);
});

test("v3.118.0 — validade na fila começa no fim e independe da janela", () => {
  const fim = 61_000;
  assert.equal(falaExpirada({ fim }, fim + VALIDADE_FALA_MS - 1), false);
  assert.equal(falaExpirada({ fim }, fim + VALIDADE_FALA_MS), true);
});

test("v3.118.0 — continuação usa o início capturado e exige a mesma sessão", () => {
  const sessao = Symbol();
  const anterior = { sessao, conversaId: 118, ordem: 1, inicio: 1000, fim: 3000, naJanela: true };
  assert.equal(podeContinuarFala(anterior, { sessao, inicio: anterior.fim + JUNTA_FALA_MS }), true);
  assert.equal(podeContinuarFala(anterior, { sessao, inicio: anterior.fim + JUNTA_FALA_MS + 1 }), false);
  assert.equal(podeContinuarFala(anterior, { sessao, inicio: anterior.inicio - 1 }), false);
  assert.equal(podeContinuarFala(anterior, { sessao: Symbol(), inicio: 3100 }), false);
});

test("v3.118.0 — desligar tira apenas voz não enviada da sessão", async () => {
  const chave = chaveConversa(TENANT, "retirar-voz");
  const sessao = Symbol();
  const fim = performance.now();
  const captura = { sessao, conversaId: 118, ordem: 1, inicio: fim - 1200, fim, naJanela: true };
  const pedidos: string[] = [];
  let liberar!: () => void;
  const rodando = new Promise<void>((resolve) => { liberar = resolve; });
  const transportar: Transportar = async ({ pergunta, conversa_id }) => {
    pedidos.push(pergunta);
    if (pergunta === "voz enviada") {
      assert.equal(conversa_id, 118);
      await rodando;
    }
    return { resposta: "ok", conversa_id: 118 };
  };
  enviar(chave, "voz enviada", "", TENANT, transportar, undefined, undefined, { voz: true, captura });
  enviar(chave, "voz na fila", "", TENANT, transportar, undefined, undefined, { voz: true, captura });
  const acabou = new Promise<void>((resolve) => {
    enviar(chave, "texto na fila", "", TENANT, transportar, undefined, undefined, { aoTerminar: () => resolve() });
  });
  assert.equal(retirarVozDaFila(chave, Symbol()), 0);
  assert.equal(retirarVozDaFila(chave, sessao, fim + VALIDADE_FALA_MS - 1), 0);
  assert.equal(retirarVozDaFila(chave, sessao), 1);
  assert.equal(estado(chave).msgs.some((m) => m.texto === "voz na fila"), false);
  liberar();
  await acabou;
  assert.deepEqual(pedidos, ["voz enviada", "texto na fila"]);
});

test("v3.118.0 — a saída da fila avisa a expiração e segue para o próximo pedido", async () => {
  const chave = chaveConversa(TENANT, "expirar-voz");
  const fim = performance.now() - VALIDADE_FALA_MS;
  const captura = { sessao: Symbol(), conversaId: 118, ordem: 1, inicio: fim - 1200, fim, naJanela: true };
  const pedidos: string[] = [];
  const transportar: Transportar = async ({ pergunta }) => {
    pedidos.push(pergunta);
    return { resposta: "ok", conversa_id: 118 };
  };
  enviar(chave, "em execução", "", TENANT, transportar);
  const aviso = new Promise<string | undefined>((resolve) => {
    enviar(chave, "fala antiga", "", TENANT, transportar, undefined, undefined, {
      voz: true, captura, aoTerminar: (_dados, erro) => resolve(erro),
    });
  });
  const acabou = new Promise<void>((resolve) => {
    enviar(chave, "próximo pedido", "", TENANT, transportar, undefined, undefined, { aoTerminar: () => resolve() });
  });
  assert.equal(await aviso, "Uma fala expirou na fila.");
  await acabou;
  assert.equal(estado(chave).msgs.some((m) => m.texto === "fala antiga"), false);
  assert.deepEqual(pedidos, ["em execução", "próximo pedido"]);
});

test("v3.118.0 — fecho fala o desfecho e os nomes das entregas", () => {
  assert.equal(estadoFechoVoz("pronto", "Resultado"), "terminou");
  assert.equal(estadoFechoVoz("erro", "Cancelei a tarefa em andamento."), "cancelado");
  assert.equal(estadoFechoVoz("erro", "Há um resultado parcial.\nA tarefa foi cancelada pelo usuário."), "cancelado");
  assert.equal(estadoFechoVoz("erro", "Não consegui entregar o resultado da tarefa."), "falhou");
  assert.equal(estadoFechoVoz("erro", "Execução interrompida.", true), "cancelado");
  assert.equal(textoFechoVoz("terminou", "Pronto.", "", ["resumo.pdf"]), "Tarefa concluída. Entrega: resumo.pdf. Pronto.");
  assert.equal(textoFechoVoz("terminou", "Pronto.\n\n[entregou: mapa.csv (anexo, id: x)]",
    "Pronto.\n\n[entregou: mapa.csv (anexo, id: x)]", []), "Tarefa concluída. Entrega: mapa.csv. Pronto.");
});

test("v3.119.3 — religar no meio do turno devolve o rastro já feito (snapshot `rastro`)", async () => {
  const chave = chaveConversa(TENANT, "c1193");
  definirConversa(chave, 1193);
  const segmentos: SegmentoRastro[] = [
    { tipo: "pensamento", texto: "pensei", ms: 900, em: 0 },
    { tipo: "narracao", texto: "falei", em: 900 },
    { tipo: "ferramenta", servidor: "agente", nome: "health", ok: true, ms: 50, em: 1200 },
  ];
  const correr = async (_id: string, onEvent: (e: EventoTransporte) => void) => {
    onEvent({ tipo: "parcial", texto: "pedaço" });
    onEvent({ tipo: "rastro", segmentos });
    return { resposta: "fim" };
  };
  await reativar(
    chave,
    { id: "tarefa-1193", pergunta: "pergunta 1193", parcial: "pedaço", conversaId: 1193 },
    correr,
  );
  const bolha = estado(chave).msgs.find((m) => m.papel === "assistant");
  assert.ok(bolha, "bolha da resposta existe");
  const rastro = bolha?.rastro ?? [];
  assert.equal(rastro.length, 3, "a trilha religada traz os 3 passos já feitos");
  assert.equal(rastro[0].tipo, "pensamento");
  assert.equal(rastro[2].tipo, "ferramenta");
});

/* v3.122.1 — o chip "1 tarefa" ficava preso quando o id da tarefa já não existia no servidor:
   a linha terminada sai no boot e a aba restaurada do sessionStorage devolve o id como pendente;
   o fecho nunca chega. A lista de pendentes do servidor decide quem ainda existe. */
test("v3.122.1 — a tarefa que o servidor não lista mais como pendente é fantasma e sai da lista", () => {
  assert.deepEqual(tarefasQueSumiram(["a", "b"], ["b", "c"]), ["a"], "só o id que o servidor não tem");
  assert.deepEqual(tarefasQueSumiram(["a", "b"], ["a", "b"]), [], "tudo pendente no servidor = nada some");
  assert.deepEqual(tarefasQueSumiram(["a"], []), ["a"], "conversa sem tarefa aberta: o id local é fantasma");
  assert.deepEqual(tarefasQueSumiram([], ["a"]), [], "lista local vazia não inventa nada");
});

/* v3.122.3 — o endereço carrega a conversa aberta (#/chat/123 · #/chat/novo): era o que
   faltava para o F5 cair na MESMA conversa em vez da mais recente da gaveta. */
test("v3.122.3 — o endereço diz a tela e a conversa (ida e volta)", () => {
  assert.deepEqual(lerEndereco("#/chat/123"), { vista: "chat", conversa: 123, novo: false });
  assert.deepEqual(lerEndereco("#/chat/novo"), { vista: "chat", conversa: null, novo: true });
  assert.deepEqual(lerEndereco("#/chat"), { vista: "chat", conversa: null, novo: false });
  assert.deepEqual(lerEndereco("#/arquivos"), { vista: "arquivos", conversa: null, novo: false });
  assert.deepEqual(lerEndereco(""), { vista: null, conversa: null, novo: false });
  /* lixo depois de /chat não pode virar conversa */
  assert.deepEqual(lerEndereco("#/chat/abc"), { vista: "chat", conversa: null, novo: false });
  assert.deepEqual(lerEndereco("#/chat/0"), { vista: "chat", conversa: null, novo: false });
  assert.deepEqual(lerEndereco("#/chat/12/34"), { vista: "chat", conversa: null, novo: false });
  /* links antigos continuam caindo na tela nova */
  assert.deepEqual(lerEndereco("#/buscar"), { vista: "arquivos", conversa: null, novo: false });
  assert.deepEqual(lerEndereco("#/painel"), { vista: "chat", conversa: null, novo: false });
  /* e o endereço do estado fecha a volta */
  assert.equal(enderecoDe("chat", 123, false), "#/chat/123");
  assert.equal(enderecoDe("chat", null, true), "#/chat/novo");
  assert.equal(enderecoDe("chat", null, false), "#/chat");
  assert.equal(enderecoDe("arquivos", 123, false), "#/arquivos");
  for (const h of ["#/chat/7", "#/chat/novo", "#/chat", "#/maquinas"]) {
    const r = lerEndereco(h);
    assert.equal(enderecoDe(r.vista as string, r.conversa, r.novo), h, "ida e volta de " + h);
  }
});

/* v3.123 — modo de ativação da conversa por voz (escolha da conta em Configurações):
   "palavra" (padrão) = a frase traz Nexos/Nexus; "janela" = 45 s de sempre.
   v3.124: a palavra vale em qualquer ponto e, sozinha, abre JANELA_ATIVACAO_MS. */
test("v3.123 — decidirFala: modo palavra (padrão) aceita a palavra, a continuação ou a janela curta", () => {
  const base = { naJanela: false, modo: "palavra" as const };
  assert.equal(decidirFala({ ...base, ativou: true, continua: false }), "aceita");
  assert.equal(decidirFala({ ...base, ativou: false, continua: false }), "sem-palavra");
  /* continuação da frase retida entra sem repetir a palavra */
  assert.equal(decidirFala({ ...base, ativou: false, continua: true }), "aceita");
  /* v3.124: captura feita dentro da janela curta aberta pela palavra sozinha entra */
  assert.equal(decidirFala({ ...base, naJanela: true, ativou: false, continua: false }), "aceita");
  assert.equal(JANELA_VOZ_MS, 45_000);
  assert.equal(JANELA_ATIVACAO_MS, 10_000);
});

/* v3.124 — a palavra é achada em QUALQUER ponto da frase: o que veio antes é descartado
   e o que vem depois é o pedido; sem pedido = a palavra sozinha (abre a janela curta). */
test("v3.124 — localizarAtivacao: acha a palavra em qualquer ponto e devolve só o que vem depois", () => {
  assert.deepEqual(localizarAtivacao("Nexos, me mostra as vendas de ontem"), { achou: true, pedido: "me mostra as vendas de ontem" });
  assert.deepEqual(localizarAtivacao("aí Nexos, me mostra as vendas"), { achou: true, pedido: "me mostra as vendas" });
  assert.deepEqual(localizarAtivacao("né nexos faz isso"), { achou: true, pedido: "faz isso" });
  assert.deepEqual(localizarAtivacao("ei Nexos"), { achou: true, pedido: "" });
  assert.deepEqual(localizarAtivacao("Nexos."), { achou: true, pedido: "" });
  assert.deepEqual(localizarAtivacao("é o nexus que eu quis dizer"), { achou: true, pedido: "que eu quis dizer" });
  /* "Nexus" e "necos" também valem (o Whisper troca a palavra) */
  assert.deepEqual(localizarAtivacao("Nexus, quanto é 2 mais 2"), { achou: true, pedido: "quanto é 2 mais 2" });
  /* não é chamado quando a palavra mora dentro de outra ("anexos", "conexo") nem quando falta pedido */
  assert.deepEqual(localizarAtivacao("manda os anexos por favor"), { achou: false, pedido: "" });
  assert.deepEqual(localizarAtivacao("o conexo aqui é outro"), { achou: false, pedido: "" });
  assert.deepEqual(localizarAtivacao("nada de palavra aqui"), { achou: false, pedido: "" });
});

test("v3.123 — decidirFala: modo janela (desligado) mantém os 45 s de hoje", () => {
  const base = { modo: "janela" as const, continua: false };
  assert.equal(decidirFala({ ...base, ativou: true, naJanela: false }), "aceita");
  assert.equal(decidirFala({ ...base, ativou: false, naJanela: true }), "aceita");
  assert.equal(decidirFala({ ...base, ativou: false, naJanela: false }), "janela-fechada");
  assert.equal(decidirFala({ ...base, ativou: false, naJanela: false, continua: true }), "aceita");
});


test("v3.127 — nomeDoCartao: nome do modelo cortado em 60; sem nome, vazio (v3.139.2: sem fallback do pedido)", () => {
  assert.equal(nomeDoCartao("  Filtro da Himalayan 450 ", "pedido inteiro comprido"), "Filtro da Himalayan 450");
  assert.equal(nomeDoCartao("", "Trocar o óleo"), "", "sem nome não inventa nome com o pedido");
  assert.equal(nomeDoCartao(null, "Trocar o óleo"), "");
  assert.equal(nomeDoCartao(undefined, "   "), "");
  const nomeLongo = "Investigar a ocupação de disco do servidor SrvIAGO e preparar um plano de limpeza detalhado";
  const corte = nomeDoCartao(nomeLongo, "");
  assert.ok(corte.length <= 61 && corte.endsWith("…"), "corte de 60 + reticências: " + corte);
  assert.ok(nomeLongo.startsWith(corte.slice(0, -1)), "corte é prefixo exato do nome");
});


test("v3.139 — o modelo escolhido na conversa vai no corpo do PRÓXIMO turno e some quando limpo", async () => {
  const chave = chaveConversa(TENANT, "c139");
  definirConversa(chave, 139);
  const visto: Array<Record<string, unknown>> = [];
  const manda = async (texto: string) => {
    await new Promise<void>((resolve) => {
      void enviar(chave, texto, "gaveta-m", TENANT, async (pedido) => {
        visto.push(pedido as unknown as Record<string, unknown>);
        resolve();
        return { resposta: "ok" };
      });
    });
    await new Promise((r) => setTimeout(r, 20));
  };
  definirModeloDoChat({ provedor: "litellm", modelo: "Clauricio" });
  await manda("pergunta com modelo trocado");
  assert.equal(visto[0].modelo, "Clauricio");
  assert.equal(visto[0].provedor, "litellm");
  definirModeloDoChat(null);
  await manda("pergunta de volta ao padrão");
  assert.equal("modelo" in visto[1], false, "sem escolha, o corpo volta ao padrão da conta");
  assert.equal("provedor" in visto[1], false);
});

/* v3.140.2 — o chip do rodapé é SÓ da fila de execução: áudio é áudio, tem a sua própria linha. */
test("v3.140.2 — o rótulo do chip conta só tarefas (áudio não entra na conta)", () => {
  assert.equal(rotuloDasTarefas(1), "1 tarefa");
  assert.equal(rotuloDasTarefas(3), "3 tarefas");
  assert.equal(rotuloDasTarefas(0), "0 tarefas");
});

/* v3.142 — a tela de nova conversa cumprimenta pela hora e mostra quando foi cada conversa. */
test("v3.142 — saudação segue a hora do relógio", () => {
  assert.equal(saudacao(0), "Bom dia");
  assert.equal(saudacao(11), "Bom dia");
  assert.equal(saudacao(12), "Boa tarde");
  assert.equal(saudacao(17), "Boa tarde");
  assert.equal(saudacao(18), "Boa noite");
  assert.equal(saudacao(23), "Boa noite");
});

test("v3.142 — quandoCurto: hoje com hora, ontem com hora, dia/mês no resto", () => {
  const agora = new Date(2026, 11, 31, 20, 30);
  assert.equal(quandoCurto(new Date(2026, 11, 31, 9, 5).toISOString(), agora), "hoje 09:05");
  assert.equal(quandoCurto(new Date(2026, 11, 30, 14, 2).toISOString(), agora), "ontem 14:02");
  assert.equal(quandoCurto(new Date(2026, 11, 27, 10, 0).toISOString(), agora), "27/12");
  assert.equal(quandoCurto("nao-e-data", agora), "");
});
