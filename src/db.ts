/** Postgres: pool, espera de boot e schema (idêntico ao da v1.x). */
import { Pool, PoolClient, QueryResult, QueryResultRow } from "pg";
import { CONFIG, log } from "./config";

export const pool = new Pool({
  host: CONFIG.dbHost,
  port: CONFIG.dbPort,
  user: CONFIG.dbUser,
  password: CONFIG.dbPassword,
  database: CONFIG.dbName,
  max: 10,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000,
});

pool.on("error", (e) => log(`pool erro: ${e.message}`));

export async function q<T extends QueryResultRow = QueryResultRow>(
  sql: string,
  params: unknown[] = [],
): Promise<QueryResult<T>> {
  return pool.query<T>(sql, params as never[]);
}

/** Executa um bloco em transação (BEGIN/COMMIT/ROLLBACK). */
export async function tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (e) {
    try {
      await client.query("ROLLBACK");
    } catch {
      /* conexão já perdida */
    }
    throw e;
  } finally {
    client.release();
  }
}

/** Espera o Postgres aceitar conexão (no boot o Docker religa sem ordem). */
export async function waitDb(): Promise<void> {
  let ultimo: unknown = null;
  for (let tentativa = 1; tentativa <= CONFIG.dbWaitTries; tentativa++) {
    try {
      await pool.query("SELECT 1");
      if (tentativa > 1) log(`Postgres respondeu na tentativa ${tentativa}`);
      return;
    } catch (e) {
      ultimo = e;
      const msg = (e as Error).message.split("\n")[0].slice(0, 160);
      log(`aguardando Postgres (${tentativa}/${CONFIG.dbWaitTries}): ${msg}`);
      await new Promise((r) => setTimeout(r, CONFIG.dbWaitSeconds * 1000));
    }
  }
  throw new Error(
    `Postgres indisponivel apos ${CONFIG.dbWaitTries} tentativas de ${CONFIG.dbWaitSeconds}s: ${ultimo}`,
  );
}

const n = (v: unknown): number => Number(v ?? 0);

export async function initDb(dim: number): Promise<void> {
  await q(`CREATE EXTENSION IF NOT EXISTS vector`);
  await q(
    `CREATE TABLE IF NOT EXISTS chunks (
      id BIGSERIAL PRIMARY KEY,
      tenant TEXT NOT NULL,
      memoria TEXT NOT NULL DEFAULT '',
      doc_id TEXT NOT NULL,
      title TEXT,
      body TEXT NOT NULL,
      embedding VECTOR(${dim}) NOT NULL,
      ingested_at TIMESTAMPTZ NOT NULL DEFAULT now())`,
  );
  await q(`ALTER TABLE chunks ADD COLUMN IF NOT EXISTS tenant TEXT NOT NULL DEFAULT 'default'`);
  await q(`ALTER TABLE chunks ADD COLUMN IF NOT EXISTS memoria TEXT NOT NULL DEFAULT ''`);
  await q(`ALTER TABLE chunks ADD COLUMN IF NOT EXISTS last_accessed_at TIMESTAMPTZ`);
  await q(`ALTER TABLE chunks ADD COLUMN IF NOT EXISTS access_count INT NOT NULL DEFAULT 0`);
  await q(`ALTER TABLE chunks ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ`);
  await q(`CREATE INDEX IF NOT EXISTS chunks_embedding_idx ON chunks USING hnsw(embedding vector_cosine_ops)`);
  await q(`CREATE INDEX IF NOT EXISTS chunks_scope_idx ON chunks (tenant, memoria)`);

  await q(
    `CREATE TABLE IF NOT EXISTS ingest_jobs (
      id BIGSERIAL PRIMARY KEY,
      tenant TEXT NOT NULL,
      memoria TEXT NOT NULL DEFAULT '',
      doc_id TEXT NOT NULL,
      title TEXT,
      content TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'na_fila',
      chunks_total INT NOT NULL DEFAULT 0,
      chunks_feitos INT NOT NULL DEFAULT 0,
      erro TEXT,
      criado_em TIMESTAMPTZ NOT NULL DEFAULT now(),
      finalizado_em TIMESTAMPTZ)`,
  );
  await q(`CREATE INDEX IF NOT EXISTS ingest_jobs_status_idx ON ingest_jobs (status, id)`);

  await q(
    `CREATE TABLE IF NOT EXISTS documents (
      tenant TEXT NOT NULL,
      memoria TEXT NOT NULL DEFAULT '',
      doc_id TEXT NOT NULL,
      title TEXT,
      content TEXT NOT NULL,
      size_bytes BIGINT NOT NULL DEFAULT 0,
      origem TEXT NOT NULL DEFAULT 'direto',
      criado_em TIMESTAMPTZ NOT NULL DEFAULT now(),
      atualizado_em TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (tenant, memoria, doc_id))`,
  );

  /* Arquivo ORIGINAL enviado (pdf/docx/xlsx...). Fica fora de `documents` de
     propósito: o worker recria a linha de `documents` a cada reindexação e não
     pode encostar no binário. */
  await q(
    `CREATE TABLE IF NOT EXISTS arquivos (
      tenant TEXT NOT NULL,
      memoria TEXT NOT NULL DEFAULT '',
      doc_id TEXT NOT NULL,
      nome TEXT NOT NULL,
      mime TEXT NOT NULL DEFAULT 'application/octet-stream',
      tipo TEXT NOT NULL DEFAULT '',
      tamanho BIGINT NOT NULL DEFAULT 0,
      conteudo BYTEA NOT NULL,
      criado_em TIMESTAMPTZ NOT NULL DEFAULT now(),
      atualizado_em TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (tenant, memoria, doc_id))`,
  );
  /* v2.5: o texto deste documento veio de OCR (imagem ou PDF escaneado)?
     A API e o painel usam para avisar "confira no original". */
  await q(`ALTER TABLE arquivos ADD COLUMN IF NOT EXISTS ocr BOOLEAN NOT NULL DEFAULT false`);

  /* Gavetas registradas: permite gaveta vazia (criada à mão) aparecer no mapa
     antes do primeiro documento. */
  await q(
    `CREATE TABLE IF NOT EXISTS gavetas (
      tenant TEXT NOT NULL,
      memoria TEXT NOT NULL,
      criado_em TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (tenant, memoria))`,
  );
  /* v3.18: metadados da gaveta — titulo de exibição (renomear/T015, auto T016),
     fixada no topo (T019) e arquivada fora da lista (T019). */
  await q(`ALTER TABLE gavetas ADD COLUMN IF NOT EXISTS titulo TEXT`);
  await q(`ALTER TABLE gavetas ADD COLUMN IF NOT EXISTS fixada BOOLEAN NOT NULL DEFAULT false`);
  await q(`ALTER TABLE gavetas ADD COLUMN IF NOT EXISTS arquivada BOOLEAN NOT NULL DEFAULT false`);

  /* v3.3: estado do em-andamento do chat (tarefa no servidor + reanexar). */
  await q(
    `CREATE TABLE IF NOT EXISTS chat_tarefas (
      id TEXT PRIMARY KEY,
      tenant TEXT NOT NULL,
      memoria TEXT NOT NULL DEFAULT '',
      pergunta TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'rodando',
      parcial TEXT NOT NULL DEFAULT '',
      ferramentas JSONB,
      aviso TEXT,
      criado_em TIMESTAMPTZ NOT NULL DEFAULT now(),
      atualizado_em TIMESTAMPTZ NOT NULL DEFAULT now())`,
  );
  /* v3.46: arquivos que a pessoa anexou no turno (id/nome/bytes) — a tarefa roda
     depois do request, então isso precisa morar na linha, não na memória */
  await q(`ALTER TABLE chat_tarefas ADD COLUMN IF NOT EXISTS anexos JSONB`);
  /* v3.137: `conversa_id` já nasce aqui (o mesmo ALTER está em provider.ts) — a retomada no
     boot (`retomarSubagentesInterrompidos`) roda antes do initProvider e filtra por ele. */
  await q(`ALTER TABLE chat_tarefas ADD COLUMN IF NOT EXISTS conversa_id BIGINT`);

  /* v3.23: telas geradas sobrevivem ao reanexar (o card volta no `fim` da tarefa) */
  await q(`ALTER TABLE chat_tarefas ADD COLUMN IF NOT EXISTS telas JSONB`);
  /* v3.44: prints/arquivos que a máquina mandou durante o turno */
  await q(`ALTER TABLE chat_tarefas ADD COLUMN IF NOT EXISTS anexos JSONB`);
  /* v3.119.3: trilha em construção — recarregar no meio do turno devolve o rastro já feito */
  await q(`ALTER TABLE chat_tarefas ADD COLUMN IF NOT EXISTS rastro JSONB`);

  /* v3.103: tarefas privadas do agente de voz. */
  await q(`ALTER TABLE chat_tarefas ADD COLUMN IF NOT EXISTS tipo TEXT NOT NULL DEFAULT 'chat'`);
  await q(`ALTER TABLE chat_tarefas ADD COLUMN IF NOT EXISTS turno_id UUID`);
  await q(`ALTER TABLE chat_tarefas ADD COLUMN IF NOT EXISTS subagente_operador BOOLEAN NOT NULL DEFAULT false`);
  await q(`ALTER TABLE chat_tarefas ADD COLUMN IF NOT EXISTS subagente_provedor_operador BOOLEAN NOT NULL DEFAULT false`);

  /* v3.113 (T077): ordem própria da fila do subagente — `subagente_mover` reordena por ela
     (criado_em fica só como histórico). Nasce numerada por (criado_em, id), que é a ordem
     que a fila tinha antes de existir a coluna, e a sequência segue do maior valor. */
  await q(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns
      WHERE table_name = 'chat_tarefas' AND column_name = 'ordem') THEN
      ALTER TABLE chat_tarefas ADD COLUMN ordem BIGSERIAL;
      WITH numeradas AS (SELECT id, row_number() OVER (ORDER BY criado_em, id) AS rn FROM chat_tarefas)
      UPDATE chat_tarefas t SET ordem = n.rn FROM numeradas n WHERE t.id = n.id;
      PERFORM setval(pg_get_serial_sequence('chat_tarefas', 'ordem'),
        (SELECT COALESCE(max(ordem), 0) + 1 FROM chat_tarefas), false);
    END IF;
  END $$`);
  /* v3.113 (T077): carimbo da CONCLUSÃO — é por ele que o cursor do fecho anda (a ordem da
     fila pode mudar depois, a hora em que cada tarefa fechou não). */
  await q(`ALTER TABLE chat_tarefas ADD COLUMN IF NOT EXISTS terminado_em TIMESTAMPTZ`);
  /* v3.121.0 — grupo de anúncio: na delegação o principal decide se o pedido novo é o mesmo
     trabalho de tarefas já na fila; quem compartilha o mesmo `grupo_fecho` (id da âncora)
     espera o grupo inteiro terminar e sai num anúncio só. NULL = sai sozinha. */
  await q(`ALTER TABLE chat_tarefas ADD COLUMN IF NOT EXISTS grupo_fecho UUID`);
  /* v3.127 (T089): nome curto da tarefa (3–5 palavras, dado pelo modelo na mesma chamada do
     `delegar`) — é o que o cartão mostra em "Em execução · <nome>". NULL = cartão corta o pedido. */
  await q(`ALTER TABLE chat_tarefas ADD COLUMN IF NOT EXISTS nome TEXT`);
  /* v3.129.0 — o texto do fecho mora na tarefa (e não só na mensagem publicada): o grupo de
     anúncio segura os textos até a última tarefa terminar e publica UMA mensagem só; a voz lê
     o texto/resumo de cada tarefa daqui, mesmo quando ela não teve mensagem própria. */
  await q(`ALTER TABLE chat_tarefas ADD COLUMN IF NOT EXISTS texto_fecho TEXT`);
  await q(`ALTER TABLE chat_tarefas ADD COLUMN IF NOT EXISTS resumo_voz_fecho TEXT`);
  /* v3.140 (T094) — RETORNO DURÁVEL do executor: o resultado completo (estado, resposta, aviso,
     fatos/fontes, arquivos, telas, erro) gravado ANTES de anunciar a conclusão. A execução
     concluída separa-se da entrega publicada: a fila solta a vaga sem esperar o texto final, e o
     PRINCIPAL redige/publica a entrega sobre este retorno. `entregue` é a chave de deduplicação
     por tarefa/grupo e o que o boot usa para reprocessar a entrega sem reexecutar. */
  await q(`ALTER TABLE chat_tarefas ADD COLUMN IF NOT EXISTS retorno JSONB`);
  await q(`ALTER TABLE chat_tarefas ADD COLUMN IF NOT EXISTS entregue BOOLEAN NOT NULL DEFAULT false`);
  /* v3.137 — RETOMADA do subagente interrompido pelo restart: `retrato` guarda o contexto do
     turno (mensagens + contadores) gravado a cada rodada e apagado no fecho; `retomadas` conta
     quantas vezes o boot já devolveu esta tarefa para a fila (teto em `MAX_RETOMADAS`). */
  await q(`ALTER TABLE chat_tarefas ADD COLUMN IF NOT EXISTS retrato JSONB`);
  await q(`ALTER TABLE chat_tarefas ADD COLUMN IF NOT EXISTS retomadas INT NOT NULL DEFAULT 0`);
  /* v3.147 (T095) — FALAS DURÁVEIS: o ajuste/correção que a pessoa (ou o principal) manda à
     tarefa vive no banco, não só no Map do processo. `estado` separa RECEBIDA (confirmada na
     entrada) de APLICADA (consumida pelo executor na rodada): reinício antes do consumo não
     perde o ajuste; depois do consumo não o aplica duas vezes. `ordem` preserva a sequência. */
  await q(
    `CREATE TABLE IF NOT EXISTS chat_falas (
      id BIGSERIAL PRIMARY KEY,
      tarefa_id TEXT NOT NULL,
      tenant TEXT NOT NULL,
      conversa_id BIGINT,
      texto TEXT NOT NULL,
      estado TEXT NOT NULL DEFAULT 'recebida',
      criado_em TIMESTAMPTZ NOT NULL DEFAULT now(),
      aplicado_em TIMESTAMPTZ)`,
  );
  await q(`CREATE INDEX IF NOT EXISTS chat_falas_pend_idx ON chat_falas (tarefa_id, estado, id)`);
  /* v3.147 (T095) — DÚVIDA do executor ao principal: `duvida` guarda a pergunta em linguagem
     natural; `aguardando` marca a tarefa que parou esperando esclarecimento (não executa e não
     ocupa a vaga — o índice parcial de uma rodando por conversa só conta status='rodando'). */
  await q(`ALTER TABLE chat_tarefas ADD COLUMN IF NOT EXISTS duvida TEXT`);
  await q(`ALTER TABLE chat_tarefas ADD COLUMN IF NOT EXISTS aguardando BOOLEAN NOT NULL DEFAULT false`);
  /* v3.147 (T098) — VÍNCULO de dependência: B usa o resultado real de A. `depende_de` guarda o
     id da tarefa da mesma conversa cujo retorno B precisa; NULL = pedido independente. */
  await q(`ALTER TABLE chat_tarefas ADD COLUMN IF NOT EXISTS depende_de TEXT`);
  await q(`UPDATE chat_tarefas SET terminado_em = atualizado_em
   WHERE terminado_em IS NULL AND status NOT IN ('rodando', 'na_fila')`);

  // container pode ter morrido no meio de um job: devolve pra fila
  await q(`UPDATE ingest_jobs SET status = 'na_fila', chunks_feitos = 0 WHERE status = 'processando'`);

  // migração: documentos anteriores (só chunks) são reconstruídos
  const r = await q(
    `INSERT INTO documents (tenant, memoria, doc_id, title, content, size_bytes, origem, criado_em, atualizado_em)
     SELECT c.tenant, c.memoria, c.doc_id, max(c.title),
            string_agg(c.body, ' ' ORDER BY c.id),
            sum(octet_length(c.body)), 'reconstruido',
            min(c.ingested_at), max(c.ingested_at)
     FROM chunks c
     WHERE NOT EXISTS (SELECT 1 FROM documents d
       WHERE d.tenant = c.tenant AND d.memoria = c.memoria AND d.doc_id = c.doc_id)
     GROUP BY c.tenant, c.memoria, c.doc_id`,
  );
  if (r.rowCount) log(`documents: ${r.rowCount} doc(s) reconstruido(s) de chunks`);
}

export { n };

/** Boot: processo reiniciou = tarefa rodando virou falha; terminadas antigas saem.
 *  v3.137: o subagente interrompido COM retrato já voltou para a fila antes desta função
 *  (`retomarSubagentesInterrompidos`, em tarefa.ts) — aqui o retrato é descartado. */
export async function limparTarefas(): Promise<void> {
  await q(`UPDATE chat_tarefas SET status = 'falhou', aviso = 'processo reiniciou',
    terminado_em = clock_timestamp(),
    atualizado_em = CASE WHEN tipo = 'subagente' THEN now() ELSE atualizado_em END,
    retrato = NULL
    WHERE status = 'rodando'`);
  await q(`DELETE FROM chat_tarefas WHERE status NOT IN ('rodando', 'na_fila')
    AND atualizado_em < now() - interval '10 minutes'
    AND NOT (retorno IS NOT NULL AND entregue = false)`);
}
