const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

function load(pedidos, callPHP, vendas = [], extras = {}) {
    const filename = path.resolve(__dirname, '../workers/workerSaiposSync.js');
    const realRequire = createRequire(filename);
    const module = { exports: {} };
    const mocks = {
        dotenv: { config() {} },
        axios: { get: extras.axiosGet || (async url => ({ data: url.endsWith('/search_sales') ? vendas : pedidos })) },
        '../utils/logger': { log() {} },
        '../utils/utils': { callPHP, getConnection: extras.getConnection || (async () => { throw new Error('sem banco no teste'); }) },
    };
    vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
        module, exports: module.exports, console, process: { env: extras.env || {} }, setTimeout,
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

test('recupera só os dias sem dado da janela, sem voltar para antes do cadastro', () => {
    const worker = load([], async () => ({}));
    const dias = (...args) => plain(worker.diasParaSincronizar(...args));

    // Ontem sempre entra; dos 7 dias anteriores, só os que ficaram sem dado
    assert.deepEqual(
        dias(['2026-12-17'], '2026-12-17', 7, new Set(['2026-12-10', '2026-12-12', '2026-12-15'])),
        ['2026-12-11', '2026-12-13', '2026-12-14', '2026-12-16', '2026-12-17']
    );
    // Loja cadastrada no dia 14 não busca dia anterior ao cadastro
    assert.deepEqual(dias(['2026-12-17'], '2026-12-17', 7, new Set(), '2026-12-14'),
        ['2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17']);
    // Sem intervalo pedido: só as pendências até a véspera da referência
    assert.deepEqual(dias([], '2026-12-18', 3, new Set(['2026-12-16'])), ['2026-12-15', '2026-12-17']);
    // Sem recuperação: só o que foi pedido
    assert.deepEqual(dias(['2026-12-17'], '2026-12-17', 0, new Set()), ['2026-12-17']);
});

test('503 da Saipos é tentado de novo; 401 não', async () => {
    const erro = status => Object.assign(new Error(`Request failed with status code ${status}`), { response: { status } });

    let chamadas = 0;
    const worker = load([], async () => ({ status: 'success', message: 'ok' }), [], {
        env: { SAIPOS_ESPERAS_MS: '0,0,0' },
        axiosGet: async () => {
            chamadas++;
            if (chamadas <= 2) throw erro(503);
            return { data: [] };
        },
    });
    const eventos = [];
    await worker.ProcessStoreSaipos(conexao(eventos, { faturamento: 1, estoque: 0 }), 336, '2026-12-10', '2026-12-10', 'Loja');
    assert.equal(chamadas, 3);
    assert.deepEqual(eventos, ['commit']);

    let chamadas401 = 0;
    const semAcesso = load([], async () => ({}), [], {
        env: { SAIPOS_ESPERAS_MS: '0,0,0' },
        axiosGet: async () => { chamadas401++; throw erro(401); },
    });
    const eventos401 = [];
    await assert.rejects(
        semAcesso.ProcessStoreSaipos(conexao(eventos401, { faturamento: 1, estoque: 0 }), 336, '2026-12-10', '2026-12-10', 'Loja'),
        /401/
    );
    assert.equal(chamadas401, 1);
    assert.deepEqual(eventos401, ['rollback']);
});

test('a varredura recupera o dia perdido, segue nos outros dias e acusa a falha', async () => {
    const erro503 = Object.assign(new Error('Request failed with status code 503'), { response: { status: 503 } });
    const consultados = [];
    const sqls = [];
    const eventos = [];
    const base = conexao(eventos, { faturamento: 1, estoque: 0 }, sqls);
    const conn = {
        ...base,
        async execute(sql, params) {
            if (sql.includes('FROM unit_integracoes ui')) {
                return [[{ system_unit_id: 58, unit_name: 'Pacajus', custom_code: '58', cadastrada_em: '2026-12-14' }]];
            }
            if (sql.includes('FROM movimento_caixa')) return [[{ dia: '2026-12-15' }]];
            if (sql.includes('FROM _bi_sales') && sql.includes('SELECT DISTINCT')) return [[]];
            return base.execute(sql, params);
        },
        async end() {},
    };
    const worker = load([], async () => ({ status: 'success', message: 'ok' }), [], {
        env: { SAIPOS_ESPERAS_MS: '0' },
        getConnection: async () => conn,
        axiosGet: async (url, { params }) => {
            const dia = params.p_filter_date_start.slice(0, 10);
            consultados.push(dia);
            if (dia === '2026-12-14') throw erro503;
            return { data: [] };
        },
    });

    const res = plain(await worker.ProcessJobSaiposAll('2026-12-17', '2026-12-17', { recuperarDias: 7 }));
    // Dia 15 já tinha dado; 14 (duas tentativas), 16 e 17 são consultados
    assert.deepEqual(consultados, ['2026-12-14', '2026-12-14', '2026-12-16', '2026-12-17']);
    assert.equal(res.diasSincronizados, 2);
    assert.equal(res.processadas, 0);
    assert.deepEqual(res.falhas.map(f => f.dia), ['2026-12-14']);
    const marcouErro = sqls.filter(q => q.sql.includes("status = 'ERRO'"));
    assert.equal(marcouErro.length, 1);
    assert.match(marcouErro[0].params[0], /2026-12-14: .*503/);
    // O erro é a última gravação de status: o dia que deu certo depois não o esconde
    const ultimoStatus = sqls.filter(q => /SET status = '(ERRO|CONECTADA)'/.test(q.sql)).pop();
    assert.match(ultimoStatus.sql, /'ERRO'/);

    await assert.rejects(worker.ExecuteVarreduraSaipos('2026-12-17', '2026-12-17', { recuperarDias: 7 }), /1 dia\(s\) não sincronizado/);
});
