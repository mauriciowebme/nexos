import test from "node:test";
import assert from "node:assert/strict";
import { vereditoGit, statusEdicaoLocal, limparRuidoGit, arquivoAusente } from "../dist/git_veredito.js";

/* As amostras abaixo são as respostas REAIS da JPPC em 02/12/2026 durante a
   varredura ao vivo das ferramentas (commit da 3.91.2). */

test("3.91.2 repo sem nenhum commit é estado normal, não falha", () => {
  const bruto = "git.exe : fatal: your current branch 'master' does not have any commits yet";
  assert.equal(vereditoGit(bruto), "sem-commit");
});

test("3.91.2 aviso de LF/CRLF no meio do diff não é falha nem some do texto", () => {
  const bruto = [
    "git.exe : warning: in the working copy of 'app.js', LF will be replaced by CRLF the next time Git touches it",
    "diff --git a/app.js b/app.js",
    "--- a/app.js",
    "+++ b/app.js",
    "@@ -7,4 +7,4 @@",
    "-// ponto de entrada",
    "+// ponto de entrada (alterado)",
  ].join("\n");
  assert.equal(vereditoGit(bruto), "ok");
  const limpo = limparRuidoGit(bruto);
  assert.ok(!/warning: in the working copy/.test(limpo), "o aviso sai da entrega");
  assert.ok(/@@ -7,4 \+7,4 @@/.test(limpo) && /ponto de entrada \(alterado\)/.test(limpo), "o diff continua inteiro");
});

test("3.91.2 pasta sem .git vira erro de uso (422), não 502", () => {
  const bruto = "fatal: not a git repository (or any of the parent directories): .git";
  assert.equal(vereditoGit(bruto), "nao-repo");
});

test("3.91.2 máquina sem git instalado é ambiente, não servidor", () => {
  const bruto = "& : O termo 'git' não é reconhecido como nome de cmdlet, função, arquivo de script ou programa operável.";
  assert.equal(vereditoGit(bruto), "sem-git");
});

test("3.91.2 edição ambígua ou sem casamento é erro de uso (422)", () => {
  assert.equal(statusEdicaoLocal("MULTIPLOS: 2 ocorrencias — use replace_all"), 422);
  assert.equal(statusEdicaoLocal("NAO ENCONTRADO: busca com 0 ocorrencias"), 422);
  assert.equal(statusEdicaoLocal("arquivo nao existe"), 422);
  assert.equal(statusEdicaoLocal("parece binario (NUL no conteudo) — use escrever_arquivo"), 422);
});

test("3.91.2 prazo estourado na edição continua sendo falha de servidor (502)", () => {
  assert.equal(statusEdicaoLocal("PRAZO ESGOTADO: o cliente da maquina matou o comando no limite de 30s"), 502);
});
test("3.91.2 leitura de arquivo que não existe é erro de uso, com mensagem limpa", () => {
  const bruto = 'Exceção ao chamar "OpenRead" com "1" argumento(s): "Não foi possível localizar o arquivo \'C:\\teste\\sweep-prog\\nao-existe.txt\'"';
  assert.equal(arquivoAusente(bruto), true);
  assert.equal(arquivoAusente("open ...: no such file or directory"), true);
  assert.equal(arquivoAusente("PRAZO ESGOTADO: o cliente da maquina matou o comando"), false);
});
