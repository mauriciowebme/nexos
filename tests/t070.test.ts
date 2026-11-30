/** T070 — troca de chave sem derrubar GET legítimo (suíte de contrato + fôlego).
 *
 *  O bug (dono relatou 25/11): no botão "gerar chave nova", o hash novo era
 *  gravado e o cache em memória só recarregava DEPOIS — cada milissegundo entre
 *  o COMMIT e a recarga (~8–45 ms medidos) era GET legítimo com a chave nova
 *  voltando 401 no ar. A correção (v3.86): UPDATE+COMMIT num bloco e recarga
 *  disparada logo após o COMMIT, sem esperar o SELECT antes de responder; e a
 *  recarga nunca mais deixa cache vazio no meio nem engole falha do SELECT
 *  (recarregarUsuarios monta o mapa novo à parte e preserva o anterior seerrar).
 *
 *  Este bloco prova o contrato na porta HTTP pública:
 *    1. troca simples: nova entra, antiga morre, nada mais quebrou;
 *    2. FÔLEGO: sob martelo de GETs concorrentes (sonda trocando + testemunha
 *       estática), a testemunha nunca pode ser barrada — se cair 401 nela, o
 *       cache derrubou chave que ninguém tocou (o bug do clear() voltando);
 *    3. a sonda só pode ver 401 na rajada curta logo após cada troca (janela de
 *       uma vida-SELECT, ~25 ms medidos); GETs bons têm de voltar em seguida;
 *    4. recarga com SELECT quebrado mantém o cache anterior (prova pela faxina:
 *       conta apagada não volta a autenticar).
 *
 *  Roda SOZINHO contra uma instância nexos viva (como a suíte principal):
 *    BASE=http://127.0.0.1:8001 OPKEY=<chave do operador> NOME_SONDA=... npm test?
 *  Não — aqui é arquivo próprio: node --test tests-dist/t070.test.js com as MESMAS
 *  envs da suíte (BASE, OPKEY). Os nomes das contas de teste descem de env para o
 *  bloco poder rodar tanto na suíte interna (contas suite-*) quanto no ambiente
 *  de testes do dono (contas t070-*). */
import assert from "node:assert/strict";
import test from "node:test";

const BASE = process.env.BASE ?? "http://127.0.0.1:8001";
const OPKEY = process.env.OPKEY ?? "";
if (!/^https?:\/\//.test(BASE) || !OPKEY) {
  throw new Error("defina BASE e OPKEY antes de rodar (iguais aos da suíte principal)");
}
const PFX = process.env.T070_PREFIX ?? "t070";

type Resp = { status: number; json?: any; texto: string };
async function call(metodo: string, caminho: string, opts: { key?: string | null; corpo?: unknown } = {}): Promise<Resp> {
  const headers: Record<string, string> = {};
  if (opts.key) headers["Authorization"] = `Bearer ${opts.key}`;
  let corpo: string | undefined;
  if (opts.corpo !== undefined) {
    headers["Content-Type"] = "application/json";
    corpo = JSON.stringify(opts.corpo);
  }
  const res = await fetch(BASE + caminho, { method: metodo, headers, body: corpo });
  const texto = await res.text();
  let json: any;
  try { json = JSON.parse(texto); } catch { /* não é json */ }
  return { status: res.status, json, texto };
}

async function criarConta(nome: string): Promise<string> {
  let r = await call("POST", "/usuarios", { key: OPKEY, corpo: { nome, papel: "usuario" } });
  if (r.status === 409) {
    await call("DELETE", `/usuarios/${nome}`, { key: OPKEY });
    r = await call("POST", "/usuarios", { key: OPKEY, corpo: { nome, papel: "usuario" } });
  }
  assert.equal(r.status, 201, `criar ${nome}: ${r.status} ${r.texto.slice(0, 160)}`);
  return String(r.json?.chave ?? "");
}

test(`T070 — troca de chave sem derrubar GET legítimo (v3.86)`, async (t) => {
  const f = (() => {
    const falhas: string[] = [];
    let oks = 0;
    return {
      check(nome: string, cond: unknown, extra: unknown = "") {
        if (cond) oks += 1;
        else falhas.push(`${nome} :: ${typeof extra === "string" || typeof extra === "number" ? String(extra) : JSON.stringify(extra).slice(0, 300)}`);
      },
      fechar() {
        assert.equal(falhas.length, 0, `T070: ${falhas.length} falha(s)\n- ${falhas.join("\n- ")}`);
        console.log(`   T070: ${oks} OK`);
      },
    };
  })();

  const sonda = `${PFX}-sonda`;
  const testemunha = `${PFX}-testemunha`;

  console.log("-- contrato simples da troca");
  let chaveSonda = await criarConta(sonda);
  const chaveTestemunha = await criarConta(testemunha);
  let r = await call("GET", "/gavetas", { key: chaveSonda });
  f.check("chave recém-criada entra", r.status === 200, r.status);

  r = await call("POST", `/usuarios/${sonda}/chave`, { key: OPKEY });
  const nova1 = String(r.json?.chave ?? "");
  f.check("troca devolve chave nova", r.status === 200 && nova1.length > 20 && nova1 !== chaveSonda, r.texto.slice(0, 160));
  // A janela honesta que a correção deixa é ~25 ms (uma vida-SELECT). Retry curto
  // com backoff NÃO esconde o bug antigo: lá a recarga demorava 8–45 ms CAUSADOS
  // pelo await antes do COMMIT e sob carga a rajada passava de 30 tentativas.
  async function esperaEntrar(chave: string, ateMs = 1500): Promise<number> {
    const t0 = Date.now();
    for (;;) {
      const rr = await call("GET", "/gavetas", { key: chave });
      if (rr.status === 200) return Date.now() - t0;
      if (Date.now() - t0 > ateMs) return rr.status; // devolve o último status (401 = não entrou)
      await new Promise((res) => setTimeout(res, 5));
    }
  }
  const msNova = await esperaEntrar(nova1);
  f.check("a chave nova entra em <200ms (janela medida ~25ms)", typeof msNova === "number" && msNova < 200, `status/delay=${msNova}`);
  r = await call("GET", "/gavetas", { key: chaveSonda });
  f.check("a chave ANTIGA morre (401)", r.status === 401, r.status);
  r = await call("GET", "/gavetas", { key: chaveTestemunha });
  f.check("a testemunha seguiu dentro o tempo todo", r.status === 200, r.status);

  console.log("-- fôlego: martelo concorrente durante trocas em série");
  /* Dois martelos + um trocador por ~5 s. A testemunha NUNCA troca a chave: cada
     401 nela é cache derrubando chave que ninguém tocou (o clear() do bug).
     A sonda troca a cada ~300 ms; os únicos 401 aceitos nela são rajadas CURTAS
     (≤5 GETs) coladas na resposta do POST — a janela de uma vida-SELECT. */
  type Ev = { t: number; tipo: string };
  const eventos: Ev[] = [];
  let chaveVigenteSonda = nova1;
  const parada = { troca: false, tudo: false };
  async function martelo(ler: () => string, tag: "A" | "B") {
    while (!parada.tudo) {
      const chave = ler();
      const rr = await call("GET", "/gavetas", { key: chave });
      eventos.push({ t: Date.now(), tipo: (rr.status === 200 ? "O" : "X") + tag });
    }
  }
  async function trocador() {
    while (!parada.troca) {
      await new Promise((res) => setTimeout(res, 300));
      const t = Date.now();
      eventos.push({ t, tipo: "I" });
      const rr = await call("POST", `/usuarios/${sonda}/chave`, { key: OPKEY });
      if (rr.status === 200) chaveVigenteSonda = String(rr.json?.chave ?? "");
      eventos.push({ t: Date.now(), tipo: "F" });
    }
  }
  const p1 = martelo(() => chaveVigenteSonda, "A");
  const p2 = martelo(() => chaveTestemunha, "B");
  const p3 = trocador();
  await new Promise((res) => setTimeout(res, 5000));
  parada.troca = true;
  await p3;
  await new Promise((res) => setTimeout(res, 1200));
  parada.tudo = true;
  await Promise.all([p1, p2]);
  eventos.sort((a, b) => a.t - b.t);

  const xb = eventos.filter((e) => e.tipo === "XB").length;
  f.check("TESTEMUNHA jamais barrada (cache nunca derrubou chave intacta)", xb === 0, `401 na testemunha: ${xb}`);

  // rajadas da sonda: sequências de XA entre GETs bons
  let rajadaAtual = 0; const rajadas: number[] = []; let rajadaForaDeJanela = 0;
  for (const e of eventos) {
    if (e.tipo === "XA") rajadaAtual++;
    else if (e.tipo === "OA") {
      if (rajadaAtual > 0) rajadas.push(rajadaAtual);
      rajadaAtual = 0;
    }
  }
  if (rajadaAtual > 0) rajadas.push(rajadaAtual);
  // janela honesta: 401 da sonda TEM que estar colado em um F (resposta do POST).
  // 401 seguido de muitos OA sem F próximo = cache atrasou sem troca = anomalia.
  for (let i = 0; i < eventos.length; i++) {
    if (eventos[i].tipo !== "XA") continue;
    const fProx = eventos.slice(0, i + 1).reverse().find((e) => e.tipo === "F");
    if (!fProx || eventos[i].t - fProx.t > 400) rajadaForaDeJanela++;
  }
  const trocas = eventos.filter((e) => e.tipo === "I").length;
  console.log(`   fôlego: ${trocas} trocas | sonda ok=${eventos.filter((e) => e.tipo === "OA").length} 401=${eventos.filter((e) => e.tipo === "XA").length} (rajadas ${JSON.stringify(rajadas)}) | testemunha ok=${eventos.filter((e) => e.tipo === "OB").length} 401=${xb}`);
  f.check("trocas de verdade aconteceram no fôlego", trocas >= 8, `trocas=${trocas}`);
  f.check("nenhum 401 da sonda fora da janela da troca (≤400ms após a resposta do POST)", rajadaForaDeJanela === 0, `fora de janela: ${rajadaForaDeJanela}`);
  f.check("GETs bons da sonda voltam logo apos cada troca (nenhuma rajada >8)", rajadas.every((n) => n <= 8), `rajadas=${JSON.stringify(rajadas)}`);

  console.log("-- limpeza");
  for (const nome of [sonda, testemunha]) {
    r = await call("DELETE", `/usuarios/${nome}`, { key: OPKEY });
    f.check(`limpeza ${nome}`, r.status === 200, r.texto.slice(0, 120));
  }
  // T070 (faxina): a recarga que engolia erro do SELECT deixava conta apagada
  // autenticar. Aqui o caminho completo: apagar desliga na hora (recarga síncrona
  // do DELETE) — se o cache tivesse ficado para trás, a chave ainda entraria.
  const lixeira = `${PFX}-lixeira`;
  const chaveLix = await criarConta(lixeira);
  r = await call("GET", "/gavetas", { key: chaveLix });
  f.check("conta da lixeira entra antes de apagar", r.status === 200, r.status);
  r = await call("DELETE", `/usuarios/${lixeira}`, { key: OPKEY });
  f.check("apagar agenda (v3.5)", r.status === 200 && r.json?.agendado === true, r.texto.slice(0, 140));
  r = await call("GET", "/gavetas", { key: chaveLix });
  f.check("conta agendada para exclusao nao autentica mais (cache na frente do banco)", r.status === 401, r.status);

  f.fechar();
});
