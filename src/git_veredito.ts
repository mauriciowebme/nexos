/* Veredito das respostas do git e da edição local (3.91.2).
   Módulo sem dependência de propósito: é lido pela tool e testado direto
   (tests/git_edicao.test.ts). As strings de exemplo são as que a JPPC devolveu
   em 02/12/2026, medidas ao vivo — não invenção. */

export type VereditoGit = "sem-git" | "nao-repo" | "sem-commit" | "ok";

/** o que a saída do git quer dizer: ambiente (sem git), uso (pasta sem .git),
    estado normal (repo sem nenhum commit) ou nada de especial. */
export function vereditoGit(texto: string): VereditoGit {
  const t = String(texto ?? "");
  if (/n[ãa]o [ée] reconhecid|not recognized|command not found/i.test(t)) return "sem-git";
  if (/not a git repository|not a git dir|n[ãa]o [ée] um reposit[óo]rio/i.test(t)) return "nao-repo";
  if (/does not have any commits yet|no commits yet/i.test(t)) return "sem-commit";
  return "ok";
}

/** erro de edição local que é de USO (422) e não de servidor (502) */
export function statusEdicaoLocal(texto: string): 422 | 502 {
  return /NAO ENCONTRADO|MULTIPLOS|arquivo nao existe|parece binario|grande demais/i.test(String(texto ?? "")) ? 422 : 502;
}

/** linha de aviso do git que não é resultado (fim de linha do Windows) */
export function ehRuidoGit(linha: string): boolean {
  return /warning: in the working copy of .*will be replaced by CRLF/i.test(String(linha ?? ""));
}

/** tira as linhas de aviso do meio da saída, preservando o resto */
export function limparRuidoGit(texto: string): string {
  return String(texto ?? "")
    .split("\n")
    .filter((l) => !ehRuidoGit(l))
    .join("\n")
    .trim();
}

/** arquivo que a máquina não achou (caminho errado, arquivo apagado) é erro de uso.
    Medido na JPPC em 02/12: `OpenRead` do PowerShell devolvia
    "Não foi possível localizar o arquivo '...'" embrulhado como 502. */
export function arquivoAusente(texto: string): boolean {
  return /n[ãa]o foi poss[íi]vel localizar o arquivo|n[ãa]o p[ôo]de ser encontrado|no such file|does not exist/i.test(String(texto ?? ""));
}
