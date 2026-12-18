/* Ponte CDP do navegador DO CLIENTE (máquina do usuário).
 *
 * Por que existe: o `navegador` do servidor (src/navegador.ts) abre o chromium DELE.
 * Para programar/testar o site na máquina do dono — clique real, DOM, console — o
 * navegador tem que ser o dela. Este arquivo é enviado pela tunnel e rodado lá:
 *
 *     node ponte.js <acao> <args-json-em-base64>
 *
 * Sai UMA linha JSON no stdout. Sem dependências: usa fetch + WebSocket globais
 * (node >= 21; abaixo disso avisa e para). O navegador fica VIVO entre as chamadas
 * (user-data-dir próprio + porta de debug); cada chamada só conecta, age e sai.
 */
"use strict";
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const TETO_TEXTO = 12000;
const TETO_JSON_BYTES = 19000; // cabe inteiro no stdout de 20000 da ferramenta
const NAV_DIR = path.join(os.tmpdir(), "nexos-nav");
const PERFIL = path.join(NAV_DIR, "perfil");

const dormir = (ms) => new Promise((r) => setTimeout(r, ms));

function sair(o) {
  let linha = JSON.stringify(o);
  if (Buffer.byteLength(linha) >= TETO_JSON_BYTES) {
    linha = JSON.stringify({ ok: false, erro: "resposta do navegador excede o limite de saída", truncado: true });
  }
  process.stdout.write(linha + "\n", () => process.exit(0));
}

function sairComPrevia(o, campo, texto, quandoTruncado = {}) {
  if (texto.length <= TETO_TEXTO && Buffer.byteLength(JSON.stringify(o)) < TETO_JSON_BYTES) return sair(o);
  const parcial = { ...o, ...quandoTruncado, truncado: true };
  let ini = 0;
  let fim = Math.min(texto.length, TETO_TEXTO);
  while (ini < fim) {
    const meio = Math.ceil((ini + fim) / 2);
    parcial[campo] = texto.slice(0, meio);
    if (Buffer.byteLength(JSON.stringify(parcial)) < TETO_JSON_BYTES) ini = meio;
    else fim = meio - 1;
  }
  parcial[campo] = texto.slice(0, ini);
  return sair(parcial);
}

function falhar(msg, extra) {
  throw Object.assign(new Error(String(msg)), { extra });
}

function argsDe(linha) {
  const b64 = String(linha || "").trim();
  if (!b64) return {};
  /* "@caminho" = argumentos num arquivo JSON (expressão grande, ou uso manual no terminal) */
  if (b64.startsWith("@")) {
    try {
      return JSON.parse(fs.readFileSync(b64.slice(1), "utf8"));
    } catch (e) {
      falhar("nao consegui ler os argumentos do arquivo " + b64.slice(1) + ": " + (e && e.message));
    }
  }
  try {
    return JSON.parse(Buffer.from(b64, "base64").toString("utf8"));
  } catch {
    falhar("argumentos ilegiveis (esperado JSON em base64)");
  }
}

function httpGet(url, ms) {
  return new Promise((res) => {
    const req = http.get(url, { timeout: ms || 1200 }, (r) => {
      let corpo = "";
      r.setEncoding("utf8");
      r.on("data", (c) => (corpo += c));
      r.on("end", () => {
        try {
          res({ ok: r.statusCode >= 200 && r.statusCode < 300, json: JSON.parse(corpo), status: r.statusCode });
        } catch {
          res({ ok: false, status: r.statusCode });
        }
      });
    });
    req.on("timeout", () => { req.destroy(); res({ ok: false }); });
    req.on("error", () => res({ ok: false }));
  });
}

const BIN_ARQ = path.join(NAV_DIR, "bin.txt");

function acharNavegador(a) {
  if (a.navegador) return a.navegador;
  /* o caminho já descoberto numa chamada anterior: cada ação é um processo novo, então sem
     isso a máquina fora do padrão (Linux sem chromium em /usr/bin) perde o navegador depois
     que ele morre — e o modelo teria de passar `navegador` de novo em toda chamada. */
  try {
    const salvo = fs.readFileSync(BIN_ARQ, "utf8").trim();
    if (salvo && fs.existsSync(salvo)) return salvo;
  } catch { /* segue */ }
  const win = [
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  ];
  const lin = [
    "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome",
    "/usr/bin/microsoft-edge", "/usr/bin/brave-browser",
  ];
  for (const p of process.platform === "win32" ? win : lin) {
    try { if (fs.existsSync(p)) return p; } catch { /* segue */ }
  }
  return "";
}

async function versao(porta) {
  const r = await httpGet(`http://127.0.0.1:${porta}/json/version`, 900);
  return r.ok ? r.json : null;
}

async function garantirNavegador(a) {
  const porta = Number(a.porta) || 9378;
  let v = await versao(porta);
  if (v) return { porta, versao: v };
  const bin = acharNavegador(a);
  if (!bin) falhar("nenhum navegador (Edge/Chrome/Chromium) encontrado nesta maquina — passe `navegador` com o caminho");
  fs.mkdirSync(PERFIL, { recursive: true });
  const semSandbox = process.platform !== "win32";
  const comoRoot = semSandbox && typeof process.getuid === "function" && process.getuid() === 0;
  const flags = [
    `--remote-debugging-port=${porta}`,
    `--user-data-dir=${PERFIL}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-mode",
    "--disable-extensions",
    "--disable-sync",
    "--disable-features=Translate,msEdgeSidebarV2,msEdgeIdentityOnStartup",
    "--remote-allow-origins=*",
    "about:blank",
  ];
  /* visivel=true abre a janela no desktop do dono; headless por padrao (leve) */
  if (a.visivel) { if (a.navegadorJanela !== false) flags.unshift("--window-position=40,40"); }
  else flags.unshift("--headless=new", "--disable-gpu");
  /* Sandbox: root (container Linux) já pede desligado. E há máquina onde o kernel não deixa
     criar o sandbox (usuário comum, userns bloqueado: "No usable sandbox!") — o navegador
     morre calado e a porta nunca abre. Então: tenta com o sandbox ligado e, se não subir,
     tenta de novo desligado, dizendo na resposta (nunca falhar sem a segunda cartada). */
  const desligado = [...flags, "--no-sandbox", "--disable-dev-shm-usage"];
  const tentativas = [comoRoot ? desligado : flags];
  if (semSandbox && !comoRoot) tentativas.push(desligado);

  let nota = "";
  for (const fl of tentativas) {
    const filho = spawn(bin, fl, { detached: true, stdio: "ignore", windowsHide: !a.visivel });
    filho.on("error", () => undefined);
    filho.unref();
    for (let i = 0; i < 30; i++) {
      await dormir(250);
      v = await versao(porta);
      if (v) {
        try {
          fs.mkdirSync(NAV_DIR, { recursive: true });
          fs.writeFileSync(BIN_ARQ, bin);
        } catch { /* segue: só perde a memória do caminho */ }
        return { porta, versao: v, subiu: true, bin, ...(nota ? { nota } : {}) };
      }
    }
    if (fl.includes("--no-sandbox")) break;
    nota = "a maquina nao deixa criar o sandbox do navegador (userns bloqueado) — abri com --no-sandbox";
  }
  falhar("o navegador nao abriu a porta de depuracao — veja se o Edge/Chrome esta bloqueado por politica ou antivirus", { bin, tentativas: tentativas.length });
}

async function alvos(porta) {
  const r = await httpGet(`http://127.0.0.1:${porta}/json/list`, 1200);
  return r.ok && Array.isArray(r.json) ? r.json : [];
}

async function pagina(porta, criar) {
  const lista = await alvos(porta);
  const pag = lista.filter((t) => t.type === "page");
  if (pag.length) return pag.find((t) => !/^(edge|chrome|devtools|about:)/i.test(t.url || "")) || pag[0];
  if (!criar) return null;
  const r = await httpGet(`http://127.0.0.1:${porta}/json/new?about:blank`, 3000);
  if (r.ok && r.json && r.json.webSocketDebuggerUrl) return r.json;
  for (let i = 0; i < 20; i++) {
    await dormir(200);
    const l2 = (await alvos(porta)).filter((t) => t.type === "page");
    if (l2.length) return l2[0];
  }
  return null;
}

function erroCdp(codigo, mensagem) {
  return Object.assign(new Error(mensagem), { codigo });
}

async function conectar(pag, prazo) {
  if (typeof WebSocket !== "function") falhar("node antigo: rode com node >= 21 (WebSocket global)");
  if (Date.now() >= prazo) throw erroCdp("prazo_cdp", "prazo da ponte esgotado antes de conectar ao CDP");
  const ws = new WebSocket(pag.webSocketDebuggerUrl);
  const pend = new Map();
  let seq = 0;
  const fechou = () => erroCdp("conexao_cdp", "conexão CDP encerrada; o resultado de uma ação pendente é desconhecido");
  const rejeitarPendentes = () => {
    for (const { t, rej } of pend.values()) {
      clearTimeout(t);
      rej(fechou());
    }
    pend.clear();
  };
  ws.addEventListener("close", rejeitarPendentes);
  ws.addEventListener("error", rejeitarPendentes);
  ws.addEventListener("message", (ev) => {
    let m;
    try { m = JSON.parse(String(ev.data)); } catch { return; }
    if (m.id && pend.has(m.id)) {
      const { res, rej, t } = pend.get(m.id);
      pend.delete(m.id);
      clearTimeout(t);
      m.error ? rej(new Error(m.error.message)) : res(m.result);
    }
  });
  const fim = () => {
    rejeitarPendentes();
    try { ws.close(); } catch { /* ja fechou */ }
  };
  try {
    await new Promise((res, rej) => {
      const ms = Math.min(8000, Math.max(0, prazo - Date.now()));
      const abrir = () => { limpar(); res(); };
      const fechar = () => { limpar(); rej(fechou()); };
      const t = setTimeout(() => {
        limpar();
        rej(erroCdp("prazo_cdp", `CDP não abriu a conexão em ${ms}ms`));
      }, ms);
      const limpar = () => {
        clearTimeout(t);
        ws.removeEventListener("open", abrir);
        ws.removeEventListener("close", fechar);
        ws.removeEventListener("error", fechar);
      };
      ws.addEventListener("open", abrir);
      ws.addEventListener("close", fechar);
      ws.addEventListener("error", fechar);
    });
  } catch (e) {
    fim();
    throw e;
  }
  const cmd = (method, params) =>
    new Promise((res, rej) => {
      if (ws.readyState !== WebSocket.OPEN) return rej(fechou());
      const ms = prazo - Date.now();
      const semResposta = () => erroCdp("prazo_cdp", `CDP ${method}: prazo esgotado; resultado desconhecido`);
      if (ms <= 0) return rej(semResposta());
      const id = ++seq;
      const t = setTimeout(() => {
        pend.delete(id);
        rej(semResposta());
      }, ms);
      pend.set(id, { res, rej, t });
      try {
        ws.send(JSON.stringify({ id, method, params: params || {} }));
      } catch (e) {
        clearTimeout(t);
        pend.delete(id);
        rej(e);
      }
    });
  return { cmd, fim };
}

async function avaliar(c, expressao, comPromise) {
  const r = await c.cmd("Runtime.evaluate", {
    expression: expressao,
    returnByValue: true,
    awaitPromise: Boolean(comPromise),
    userGesture: true,
  });
  if (r && r.exceptionDetails) {
    const d = r.exceptionDetails;
    throw new Error((d.exception && (d.exception.description || d.exception.value)) || d.text || "erro na pagina");
  }
  return r && r.result ? r.result.value : undefined;
}

async function esperarPronto(c, teto) {
  const limite = Date.now() + (Number(teto) || 20000);
  while (Date.now() < limite) {
    try {
      if ((await avaliar(c, "document.readyState")) === "complete") return true;
    } catch (e) {
      if (e.codigo) throw e; // conexão encerrada ou prazo do CDP
    }
    await dormir(120);
  }
  return false;
}

function jsDeClique(a) {
  const alvo = JSON.stringify(String(a.texto || ""));
  return `(() => {
    const t = ${alvo}.trim().toLowerCase();
    const cand = [...document.querySelectorAll('a,button,[role=button],input[type=submit],input[type=button],label,summary,[onclick]')];
    const vis = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    const achado = cand.find(e => vis(e) && ((e.innerText || e.value || e.getAttribute('aria-label') || '').trim().toLowerCase() === t))
      || cand.find(e => vis(e) && ((e.innerText || e.value || e.getAttribute('aria-label') || '').trim().toLowerCase().includes(t)));
    if (!achado) return { ok: false, motivo: 'nenhum elemento clicavel com esse texto', vistos: cand.filter(vis).slice(0, 15).map(e => (e.innerText || e.value || '').trim().slice(0, 40)).filter(Boolean) };
    achado.scrollIntoView({ block: 'center' });
    achado.click();
    return { ok: true, clicado: (achado.innerText || achado.value || achado.tagName).trim().slice(0, 80) };
  })()`;
}

async function principal() {
  const acao = String(process.argv[2] || "").trim().toLowerCase();
  const a = argsDe(process.argv[3]);
  const prazo = Date.now() + (Number(a.prazo_ponte_ms) || 55000);

  if (!acao) falhar('passe a acao: abrir, ir, texto, html, avaliar, clicar, preencher, esperar, capturar, abas, fechar, estado');
  if (acao === "estado") {
    const porta = Number(a.porta) || 9378;
    const v = await versao(porta);
    return sair({ ok: true, vivo: Boolean(v), navegador: v ? v.Browser : null, porta });
  }
  if (acao === "fechar") {
    const porta = Number(a.porta) || 9378;
    const v = await versao(porta);
    if (!v) return sair({ ok: true, ja_fechado: true });
    const c = await conectar({ webSocketDebuggerUrl: v.webSocketDebuggerUrl }, prazo);
    let erro;
    try {
      await c.cmd("Browser.close", {});
    } catch (e) {
      erro = e;
    } finally {
      c.fim();
    }
    await dormir(800);
    if (erro && await versao(porta)) throw erro;
    return sair({ ok: true, fechado: true });
  }

  const nav = await garantirNavegador(a);
  const porta = nav.porta;
  const alvo = await pagina(porta, acao === "abrir" || acao === "ir");
  if (!alvo) falhar("nao consegui abrir/achar uma aba de pagina no navegador");
  const c = await conectar(alvo, prazo);

  try {
    if (a.largura || a.altura) {
      await c.cmd("Emulation.setDeviceMetricsOverride", {
        width: Number(a.largura) || 1280,
        height: Number(a.altura) || 800,
        deviceScaleFactor: Number(a.escala) || 1,
        mobile: Boolean(a.celular),
      });
    }
    await c.cmd("Runtime.enable", {});
    await c.cmd("Page.enable", {});

    if (acao === "abrir" || acao === "ir") {
      const url = String(a.url || "").trim();
      if (!url) falhar("informe a url");
      const urlFinal = /^[a-z]+:/i.test(url) ? url : `https://${url}`;
      const t0 = Date.now();
      await c.cmd("Page.navigate", { url: urlFinal });
      const carregou = await esperarPronto(c, a.timeout_ms);
      const titulo = await avaliar(c, "document.title").catch(() => "");
      const url2 = await avaliar(c, "location.href").catch(() => urlFinal);
      return sair({ ok: true, acao, url: url2, titulo, carregou, ms: Date.now() - t0, porta, alvo: alvo.id });
    }

    if (acao === "texto" || acao === "html") {
      const sel = String(a.seletor || "").trim();
      const expr = sel
        ? `(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; return ${acao === "texto" ? "(e.innerText || '')" : "e.outerHTML"}; })()`
        : `document.${acao === "texto" ? "body ? document.body.innerText : ''" : "documentElement.outerHTML"}`;
      const valor = await avaliar(c, expr);
      const titulo = await avaliar(c, "document.title").catch(() => "");
      const url = await avaliar(c, "location.href").catch(() => "");
      if (valor === null) return sair({ ok: false, erro: `seletor nao achou nada: ${sel}`, url, titulo });
      const txt = String(valor).replace(/\n{3,}/g, "\n\n").trim();
      return sairComPrevia({
        ok: true, acao, url, titulo, seletor: sel || null,
        chars: txt.length, truncado: false,
        [acao]: txt.slice(0, TETO_TEXTO),
      }, acao, txt);
    }

    if (acao === "avaliar") {
      const expr = String(a.expressao || a.expressao_b64 ? a.expressao || Buffer.from(String(a.expressao_b64), "base64").toString("utf8") : "").trim();
      if (!expr) falhar("informe expressao (ou expressao_b64)");
      const valor = (await avaliar(c, expr, true)) ?? null;
      const txt = JSON.stringify(valor);
      return sairComPrevia({ ok: true, acao, valor, json: txt, truncado: false }, "json", txt, { valor: null });
    }

    if (acao === "clicar") {
      const expr = a.seletor
        ? `(() => { const e = document.querySelector(${JSON.stringify(String(a.seletor))}); if (!e) return { ok: false, motivo: 'seletor nao achou nada' }; e.scrollIntoView({ block: 'center' }); e.click(); return { ok: true, clicado: (e.innerText || e.value || e.tagName).trim().slice(0, 80) }; })()`
        : jsDeClique(a);
      const r = await avaliar(c, expr);
      await dormir(Number(a.espera_ms) || 350);
      const url = await avaliar(c, "location.href").catch(() => "");
      return sair({ ...(r || { ok: false, erro: "sem resposta do clique" }), acao, url });
    }

    if (acao === "preencher") {
      const sel = String(a.seletor || "").trim();
      if (!sel) falhar("informe o seletor do campo");
      const valor = String(a.valor === undefined ? "" : a.valor);
      const expr = `(() => {
        const e = document.querySelector(${JSON.stringify(sel)});
        if (!e) return { ok: false, motivo: 'seletor nao achou nada' };
        e.focus();
        const proto = e instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const set = Object.getOwnPropertyDescriptor(proto, 'value').set;
        set.call(e, ${JSON.stringify(valor)});
        e.dispatchEvent(new Event('input', { bubbles: true }));
        e.dispatchEvent(new Event('change', { bubbles: true }));
        return { ok: true, campo: (e.name || e.id || e.tagName), valor_atual: e.value };
      })()`;
      const r = await avaliar(c, expr);
      if (r && r.ok && a.enter) {
        await c.cmd("Input.dispatchKeyEvent", { type: "keyDown", windowsVirtualKeyCode: 13, key: "Enter", code: "Enter" });
        await c.cmd("Input.dispatchKeyEvent", { type: "keyUp", windowsVirtualKeyCode: 13, key: "Enter", code: "Enter" });
        await dormir(600);
      }
      const url = await avaliar(c, "location.href").catch(() => "");
      return sair({ ...(r || { ok: false }), acao, url });
    }

    if (acao === "esperar") {
      const sel = String(a.seletor || "").trim();
      const teto = Number(a.timeout_ms) || 10000;
      const inicio = Date.now();
      if (!sel) {
        const pronto = await esperarPronto(c, teto);
        return sair({ ok: pronto, acao, motivo: pronto ? "pagina carregada" : "nao carregou no tempo", ms: Date.now() - inicio });
      }
      while (Date.now() - inicio < teto) {
        const achou = await avaliar(c, `Boolean(document.querySelector(${JSON.stringify(sel)}))`).catch((e) => {
          if (e.codigo) throw e;
          return false;
        });
        if (achou) return sair({ ok: true, acao, seletor: sel, ms: Date.now() - inicio });
        await dormir(150);
      }
      return sair({ ok: false, acao, seletor: sel, motivo: "elemento nao apareceu no tempo", ms: Date.now() - inicio });
    }

    if (acao === "capturar") {
      const nome = a.caminho || path.join(NAV_DIR, `pagina-${Date.now()}.png`);
      fs.mkdirSync(path.dirname(nome), { recursive: true });
      const r = await c.cmd("Page.captureScreenshot", { format: "png", captureBeyondViewport: Boolean(a.pagina_toda) });
      const b64 = r && r.data ? String(r.data) : "";
      if (!b64) falhar("o navegador nao devolveu imagem");
      fs.writeFileSync(nome, Buffer.from(b64, "base64"));
      const vis = await avaliar(c, "JSON.stringify({w: innerWidth, h: innerHeight, titulo: document.title, url: location.href})").catch(() => "{}");
      return sair({ ok: true, acao, arquivo: nome, bytes: fs.statSync(nome).size, tela: JSON.parse(vis || "{}") });
    }

    if (acao === "abas") {
      const lista = await alvos(porta);
      c.fim();
      return sair({
        ok: true, acao,
        abas: lista.filter((t) => t.type === "page").map((t) => ({ id: t.id, url: t.url, titulo: t.title })),
      });
    }

    falhar(`acao desconhecida: ${acao}`);
  } finally {
    try { c.fim(); } catch { /* ja fechou */ }
  }
}

principal().catch((e) => sair({
  ok: false, erro: String(e?.message ?? e).slice(0, 600),
  ...(e?.codigo ? { codigo: e.codigo } : {}), ...e?.extra,
}));
