const test = require('node:test');
const assert = require('node:assert/strict');
const { salvarComprovantesNfce } = require('../workers/workerPagamentos');

function connFalsa() {
    const chamadas = [];
    return {
        chamadas,
        beginTransaction: async () => chamadas.push(['begin']),
        commit: async () => chamadas.push(['commit']),
        rollback: async () => chamadas.push(['rollback']),
        execute: async (sql, params) => chamadas.push(['execute', sql, params]),
        query: async (sql, params) => chamadas.push(['query', sql, params]),
    };
}

const comprovante = (extra = {}) => ({
    idOperacao: '256250-20261210.1-7.66095',
    idLoja: 256250,
    nfNumero: 158329,
    nfSerie: 6,
    denominacao: 'NFCe',
    valor: 200.2,
    chaveNfe: '29261214472550000118650060001583299900512836',
    emissao: '2026-12-10 20:26:11',
    dataMovimento: '2026-12-10',
    cancelado: false,
    inutilizado: false,
    ...extra,
});

test('grava uma linha por nota com a chave e o id_operacao do pagamento', async () => {
    const conn = connFalsa();
    const n = await salvarComprovantesNfce(conn, [comprovante()], 256250, '2026-12-10', '2026-12-10', 11);
    assert.equal(n, 1);
    const del = conn.chamadas.find((c) => c[0] === 'execute');
    assert.deepEqual(del[2], [11, '2026-12-10', '2026-12-10']);
    const [linha] = conn.chamadas.find((c) => c[0] === 'query')[2][0];
    assert.deepEqual(linha, [
        11, '256250', '256250-20261210.1-7.66095', '2026-12-10', 'NFCe', 158329, 6,
        '29261214472550000118650060001583299900512836', 200.2, 0, 0, '2026-12-10 20:26:11',
    ]);
    assert.equal(conn.chamadas.at(-1)[0], 'commit');
});

test('chave inválida vira nula e nota cancelada é marcada', async () => {
    const conn = connFalsa();
    await salvarComprovantesNfce(conn, [comprovante({ chaveNfe: '123', cancelado: 'true', nfNumero: null })], 256250, '2026-12-10', '2026-12-10', 11);
    const [linha] = conn.chamadas.find((c) => c[0] === 'query')[2][0];
    assert.equal(linha[5], null);
    assert.equal(linha[7], null);
    assert.equal(linha[9], 1);
});

test('dia sem notas limpa o dia e não insere nada', async () => {
    const conn = connFalsa();
    const n = await salvarComprovantesNfce(conn, [], 256250, '2026-12-10', '2026-12-10', 11);
    assert.equal(n, 0);
    assert.ok(conn.chamadas.some((c) => c[0] === 'execute'));
    assert.ok(!conn.chamadas.some((c) => c[0] === 'query'));
});

test('erro no insert desfaz a limpeza do dia', async () => {
    const conn = connFalsa();
    conn.query = async () => { throw new Error('falhou'); };
    await assert.rejects(salvarComprovantesNfce(conn, [comprovante()], 256250, '2026-12-10', '2026-12-10', 11));
    assert.equal(conn.chamadas.at(-1)[0], 'rollback');
});
