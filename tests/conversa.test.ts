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
  chaveConversa, definirConversa, enviar, estado, pedirParada, reativar, registrarTarefa, repetirUltima, semear, tarefaViva,
  type Transportar,
} from "../frontend/src/lib/conversa";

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
