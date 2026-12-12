const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

function load(sessoes, callPHP, logs = []) {
    const filename = path.resolve(__dirname, '../workers/workerTakeatSync.js');
    const realRequire = createRequire(filename);
    const module = { exports: {} };
    const mocks = {
        dotenv: { config() {} },
        axios: { get: async () => ({ data: sessoes }) },
        '../utils/logger': { log: msg => logs.push(msg) },
        '../utils/utils': { callPHP, getConnection: async () => { throw new Error('sem banco no teste'); } },
    };
    vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
        module, exports: module.exports, console, process: { env: {} }, setTimeout,
        require: id => (Object.hasOwn(mocks, id) ? mocks[id] : realRequire(id)),
    }, { filename });
    return module.exports;
}

// Token recente na config: o takeatAuth real reaproveita e não chama a API da Takeat
function conexao(eventos, config = {}) {
    return {
        async execute(sql) {
            if (sql.includes('config, status, ativo')) {
                return [[{ config: { token: 't', token_created_at: new Date().toISOString(), ...config } }]];
            }
            if (sql.includes('FROM products')) return [[{ codigo: '100', codigo_pdv: '900', nome: 'Burger' }]];
            return [{}];
        },
        async query() { return [{}]; },
        async beginTransaction() {},
        async commit() { eventos.push('commit'); },
        async rollback() { eventos.push('rollback'); },
    };
}

const sessao = (id, completed_at, productId = 900) => ({
    id, status: 'completed', start_time: completed_at, completed_at, total_price: '10',
    bills: [{ order_baskets: [{ orders: [{ id, amount: 1, price: '10', total_price: '10', product: { id: productId, name: `Produto ${productId}` } }] }] }],
});
const sessoes = [
    sessao(1, '2026-12-10T15:00:00Z'),
    sessao(2, '2026-12-10T16:00:00Z'),
    sessao(3, '2026-12-10T01:00:00Z'), // 22h do dia 09 em Brasília
    sessao(4, '2026-12-11T04:00:00Z'), // 1h do dia 11: fora do período pedido
    sessao(5, '2026-12-10T17:00:00Z', 901), // sem vínculo
];
const plain = v => JSON.parse(JSON.stringify(v));
const sincronizar = (worker, conn) => worker.ProcessStoreTakeat(conn, 336, '2026-12-09', '2026-12-10', 'Loja');

test('baixa o estoque uma vez por dia com venda do período, depois do commit', async () => {
    const eventos = [];
    const chamadas = [];
    const worker = load(sessoes, async (metodo, dados) => {
        eventos.push(metodo);
        chamadas.push(plain(dados));
        return { status: 'success', message: 'ok' };
    });
    const res = await sincronizar(worker, conexao(eventos));

    assert.deepEqual(eventos, ['commit', 'importMovBySalesCons', 'importMovBySalesCons']);
    assert.deepEqual(chamadas, [
        { system_unit_id: 336, data: '2026-12-09' },
        { system_unit_id: 336, data: '2026-12-10' },
    ]);
    assert.deepEqual(plain(res.produtosNaoMapeados), [{ codigo_pdv: '901', nome: 'Produto 901' }]);
});

test('falha na baixa vai para o log e não derruba a sincronização já gravada', async () => {
    const respostas = [
        () => { throw new Error('portal fora'); },
        () => 'Nenhuma movimentação encontrada.',
        () => null, // callPHP devolve null quando a requisição falha
        () => ({ status: 'erro', message: 'Erro ao importar movimentações' }),
    ];
    const logs = [];
    const eventos = [];
    const worker = load(sessoes, async () => respostas.shift()(), logs);

    assert.equal((await sincronizar(worker, conexao(eventos))).success, true);
    assert.equal((await sincronizar(worker, conexao(eventos))).success, true);

    assert.deepEqual(eventos, ['commit', 'commit']);
    const falhas = logs.filter(l => l.includes('não realizada'));
    assert.equal(falhas.length, 4);
    assert.match(falhas[0], /\[Takeat #336\].*2026-12-09.*portal fora/);
    assert.match(falhas[1], /2026-12-10.*Nenhuma movimentação encontrada/);
    assert.match(falhas[2], /resposta inesperada do portal/);
    assert.match(falhas[3], /Erro ao importar movimentações/);
});

test('com o estoque desligado na integração não baixa', async () => {
    const eventos = [];
    const worker = load(sessoes, async (metodo) => { eventos.push(metodo); });
    await sincronizar(worker, conexao(eventos, { estoque: 0 }));
    assert.deepEqual(eventos, ['commit']);
});
