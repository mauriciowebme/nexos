import { useState, type FormEvent } from "react";
import type { SessaoApi } from "../hooks/useSessao";

export function Login({ sessao }: { sessao: SessaoApi }) {
  const [chave, setChave] = useState("");
  const [ver, setVer] = useState(false);
  const [indo, setIndo] = useState(false);

  async function enviar(ev: FormEvent) {
    ev.preventDefault();
    setIndo(true);
    try {
      await sessao.entrar(chave.trim());
    } catch {
      /* a mensagem já está em sessao.erro */
    } finally {
      setIndo(false);
    }
  }

  return (
    <form id="formLogin" className="nx-login-cartao" autoComplete="on" onSubmit={enviar}>
      <div className="nx-login-marca">
        <div className="nx-login-wordmark">
          <span className="nx-marca-simbolo" aria-hidden="true">◆</span>
          <span>nexos</span>
        </div>
        <p>memória de documentos com busca semântica</p>
      </div>

      <h1 className="nx-login-titulo">Entrar</h1>
      <p className="nx-login-instrucao">
        A chave identifica a conta. Chave de usuário vê só as gavetas dela; chave de <b>administrador</b> vê todas as contas.
      </p>

      <label className="nx-login-rotulo" htmlFor="loginKey">Chave de acesso</label>
      <div className="relative">
        <svg className="nx-login-cadeado" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="5" y="10" width="14" height="11" rx="2" />
          <path d="M8 10V7a4 4 0 0 1 8 0v3m-4 5v2" />
        </svg>
        <input
          id="loginKey"
          className="campo nx-login-chave"
          type={ver ? "text" : "password"}
          autoComplete="current-password"
          placeholder="a chave do serviço"
          autoFocus
          value={chave}
          onChange={(e) => setChave(e.target.value)}
        />
        <button
          type="button"
          id="btnOlho"
          className="nx-login-olho"
          title={ver ? "ocultar segredo" : "mostrar segredo"}
          aria-label={ver ? "ocultar segredo" : "mostrar segredo"}
          onClick={() => setVer((v) => !v)}
        >
          <svg className="h-[18px] w-[18px]" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            {ver ? (
              <path d="m3 3 18 18M10.6 10.6a2 2 0 0 0 2.8 2.8M9.9 5.2A10 10 0 0 1 12 5c4.2 0 7.6 2.7 10 7a18 18 0 0 1-3.1 3.8M6.6 6.6C4.8 7.8 3.3 9.6 2 12c2.4 4.3 5.8 7 10 7 1.8 0 3.4-.5 4.9-1.4" />
            ) : (
              <>
                <path d="M2 12c2.4-4.3 5.8-7 10-7s7.6 2.7 10 7c-2.4 4.3-5.8 7-10 7s-7.6-2.7-10-7Z" />
                <circle cx="12" cy="12" r="3" />
              </>
            )}
          </svg>
        </button>
      </div>

      <p id="loginErro" role="alert" className="nx-login-erro">
        {sessao.erro}
      </p>

      <button type="submit" id="btnEntrar" className="btn btn-primario nx-login-entrar" disabled={indo}>
        {indo ? "entrando…" : "Entrar"}
      </button>

      <p className="nx-login-sessao">
        A sessão fica guardada neste navegador por 7 dias — em aparelho compartilhado, saia ao terminar. Chave errada repetida demais é bloqueada pelo servidor.
      </p>
    </form>
  );
}
