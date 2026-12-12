const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

function load(pedidos, callPHP, vendas = []) {
    const filename = path.resolve(__dirname, '../workers/workerSaiposSync.js');
    const realRequire = createRequire(filename);
    const module = { exports: {} };
    const mocks = {
        dotenv: { config() {} },
        axios: { get: async url => ({ data: url.endsWith('/search_sales') ? vendas : pedidos }) },
        '../utils/logger': { log() {} },
        '../utils/utils': { callPHP, getConnection: async () => { throw new Error('sem banco no teste'); } },
    };
    vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
        module, exports: module.exports, console, process: { env: {} }, setTimeout,
        require: id => (Object.hasOwn(mocks, id) ? mocks[id] : realRequire(id)),
    }, { filename });
    return module.exports;
}

function conexao(eventos, config = {}, sqls = []) {
    return {
        async execute(sql, params) {
            sqls.push({ sql, params });
            if (sql.includes('SELECT config')) return [[{ config: { token: 't', faturamento: 0, ...config } }]];
            if (sql.includes('FROM products')) return [[{ codigo: '100', codigo_pdv: 'PDV1', nome: 'Burger' }]];
            return [{}];
        },
        async query(sql, params) { sqls.push({ sql, params }); return [{}]; },
        async beginTransaction() {},
        async commit() { eventos.push('commit'); },
        async rollback() { eventos.push('rollback'); },
    };
}

const item = (extras) => ({ id_sale_item: 1, desc_sale_item: 'Burger', integration_code: 'PDV1', quantity: 1, unit_price: 10, ...extras });
const pedidos = [
    { id_sale: 1, shift_date: '2026-12-10', items: [
        item({ choices: [
            { id_store_choice_item: 71, desc_sale_item_choice: 'Sem cebola', aditional_price: 0 },
            { id_store_choice_item: 72, desc_sale_item_choice: 'Bacon', aditional_price: 5 },
        ] }),
        item({ id_sale_item: 2, desc_sale_item: 'Suco', integration_code: 'X9' }),
    ] },
    { id_sale: 2, shift_date: '2026-12-09', items: [
        item({ id_sale_item: 3 }),
        item({ id_sale_item: 4, desc_sale_item: 'Suco', integration_code: 'X9' }),
        item({ id_sale_item: 5, desc_sale_item: 'Avulso', integration_code: null }),
    ] },
];
const plain = v => JSON.parse(JSON.stringify(v));

test('alerta os produtos sem vínculo uma vez e baixa o estoque de cada dia, depois do commit', async () => {
    const eventos = [];
    const chamadas = [];
    const worker = load(pedidos, async (metodo, dados) => {
        eventos.push(metodo);
        chamadas.push(plain(dados));
        return { status: 'success', message: 'ok' };
    });
    const res = await worker.ProcessStoreSaipos(conexao(eventos), 336, '2026-12-09', '2026-12-10', 'Loja');

    assert.deepEqual(eventos, ['commit', 'registerSaiposAlerts', 'importMovBySalesCons', 'importMovBySalesCons']);
    assert.deepEqual(chamadas[0], { system_unit_id: 336, alertas: [
        { codigo: '72', nome: '[Adicional] Bacon' },
        { codigo: 'X9', nome: 'Suco' },
        { codigo: '', nome: 'Avulso' },
    ] });
    assert.deepEqual(chamadas.slice(1), [
        { system_unit_id: 336, data: '2026-12-09' },
        { system_unit_id: 336, data: '2026-12-10' },
    ]);
    assert.equal(res.produtosNaoMapeados.length, 4);
});

test('falha no portal não derruba a sincronização já gravada', async () => {
    const eventos = [];
    const worker = load(pedidos, async (metodo) => {
        eventos.push(metodo);
        if (metodo === 'registerSaiposAlerts') throw new Error('portal fora');
        return 'Nenhuma movimentação encontrada.';
    });
    const res = await worker.ProcessStoreSaipos(conexao(eventos), 336, '2026-12-09', '2026-12-10', 'Loja');
    assert.equal(res.success, true);
    assert.equal(eventos.filter(e => e === 'importMovBySalesCons').length, 2);
    assert.ok(!eventos.includes('rollback'));
});

test('com o estoque desligado na integração não alerta nem baixa', async () => {
    const eventos = [];
    const worker = load(pedidos, async (metodo) => { eventos.push(metodo); });
    await worker.ProcessStoreSaipos(conexao(eventos, { estoque: 0 }), 336, '2026-12-10', '2026-12-10', 'Loja');
    assert.deepEqual(eventos, ['commit']);
});

for (const faturamento of [0, 1]) {
    test(`venda cancelada sai do ranking, da baixa e dos alertas (faturamento=${faturamento})`, async () => {
        const sqls = [];
        const chamadas = [];
        const lista = [
            { id_sale: 1, shift_date: '2026-12-10', items: [item({ id_sale_item: 1, quantity: 2 })] },
            { id_sale: 2, shift_date: '2026-12-10', items: [
                item({ id_sale_item: 2, quantity: 5 }),
                item({ id_sale_item: 3, desc_sale_item: 'Suco', integration_code: 'X9' }),
            ] },
            { id_sale: 3, shift_date: '2026-12-09', items: [item({ id_sale_item: 4 })] },
        ];
        const vendas = [{ id_sale: 1, canceled: 'N' }, { id_sale: 2, canceled: 'Y' }, { id_sale: 3, canceled: 'Y' }];
        const worker = load(lista, async (metodo, dados) => {
            chamadas.push([metodo, plain(dados)]);
            return { status: 'success', message: 'ok' };
        }, vendas);
        const res = await worker.ProcessStoreSaipos(conexao([], { faturamento }, sqls), 336, '2026-12-09', '2026-12-10', 'Loja');

        assert.equal(res.totalItensVendidos, 2);
        const gravadas = sqls.find(q => q.sql.includes('INSERT INTO sales')).params[0];
        assert.deepEqual(plain(gravadas.map(l => l[0])), ['saipos-336-item-1']);
        const bi = sqls.find(q => q.sql.includes('INSERT INTO _bi_sales')).params[0];
        assert.deepEqual(plain(bi.map(l => l.slice(0, 3))), [['2026-12-10 00:00:00', 100, 2]]);

        // Limpa o que foi gravado antes do cancelamento
        const apagadas = sqls.find(q => q.sql.includes('DELETE FROM sales')).params;
        assert.deepEqual(plain(apagadas), [336, ['saipos-336-item-2', 'saipos-336-item-3', 'saipos-336-item-4']]);
        const biApagados = sqls.filter(q => q.sql.includes('DELETE FROM _bi_sales')).map(q => plain(q.params));
        assert.deepEqual(biApagados, [[336, '336', '2026-12-09', '2026-12-10']]);
        assert.deepEqual(chamadas, [['importMovBySalesCons', { system_unit_id: 336, data: '2026-12-10' }]]);
    });
}

test('item e adicional excluídos da venda saem do sales e do _bi_sales', async () => {
    const sqls = [];
    const lista = [{ id_sale: 1, shift_date: '2026-12-10', items: [
        item({ id_sale_item: 1, choices: [{ id_sale_item_choice: 8, integration_code: 'PDV1', deleted: 'S' }] }),
        item({ id_sale_item: 2, deleted: 'S' }),
    ] }];
    const worker = load(lista, async () => ({ status: 'success', message: 'ok' }));
    await worker.ProcessStoreSaipos(conexao([], {}, sqls), 336, '2026-12-10', '2026-12-10', 'Loja');

    const apagadas = sqls.find(q => q.sql.includes('DELETE FROM sales')).params;
    assert.deepEqual(plain(apagadas), [336, ['saipos-336-choice-8', 'saipos-336-item-2']]);
    const ordem = sqls.map(q => q.sql).filter(q => q.includes('_bi_sales')).map(q => q.trim().split(' ')[0]);
    assert.deepEqual(ordem, ['DELETE', 'INSERT']);
    assert.equal(sqls.find(q => q.sql.includes('INSERT INTO _bi_sales')).params[0][0][2], 1);
});
