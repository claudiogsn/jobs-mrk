// Carga retroativa das chaves de NFC-e (método `comprovante` do Menew) para a Conferência de Caixa.
// Só chama o `comprovante` e grava em api_pagamentos_nfce: não mexe em pagamentos, movimento nem fechamento.
//
// Uso: node scripts/cargaComprovantesNfce.js <dt_inicio> <dt_fim> [system_unit_id]
//   ex.: node scripts/cargaComprovantesNfce.js 2026-11-01 2026-12-10
// Banco: DB_HOST/DB_USER/DB_PASS/DB_NAME do .env (DB_PORT opcional, para túnel).
require('dotenv').config();

const mysql = require('mysql2/promise');
const { DateTime } = require('luxon');
const { callMenew, loginMenew } = require('../utils/utils');
const { semLojasMrkSync } = require('../mrksync/fonte');
const { salvarComprovantesNfce } = require('../workers/workerPagamentos');

async function main() {
    const [dtIni, dtFim, unidadeArg] = process.argv.slice(2);
    if (!dtIni || !dtFim) {
        console.error('Uso: node scripts/cargaComprovantesNfce.js <dt_inicio> <dt_fim> [system_unit_id]');
        process.exit(1);
    }

    const conn = await mysql.createConnection({
        host: process.env.DB_HOST,
        port: Number(process.env.DB_PORT || 3306),
        user: process.env.DB_USER,
        password: process.env.DB_PASS,
        database: process.env.DB_NAME,
        dateStrings: true,
    });

    try {
        const params = [];
        let sql = 'SELECT id AS system_unit_id, custom_code, name FROM system_unit WHERE custom_code IS NOT NULL AND menew_integration_faturamento = 1';
        if (unidadeArg) { sql += ' AND id = ?'; params.push(Number(unidadeArg)); }
        let unidades = (await conn.execute(sql, params))[0];
        unidades = await semLojasMrkSync(unidades, 'cargaComprovantesNfce');

        let token = await loginMenew();
        if (!token) throw new Error('Falha no login da API Menew');

        const inicio = DateTime.fromISO(dtIni);
        const fim = DateTime.fromISO(dtFim);
        let total = 0;

        for (const u of unidades) {
            let daLoja = 0;
            for (let d = inicio; d <= fim; d = d.plus({ days: 1 })) {
                const dt = d.toISODate();
                let resp = await callMenew({
                    token,
                    requests: { jsonrpc: '2.0', method: 'comprovante', params: { lojas: u.custom_code, dtinicio: dt, dtfim: dt }, id: '1' },
                }, token);
                if (!resp) {
                    // Token pode ter vencido no meio de uma carga longa: um novo login e mais uma tentativa.
                    token = await loginMenew();
                    resp = token ? await callMenew({
                        token,
                        requests: { jsonrpc: '2.0', method: 'comprovante', params: { lojas: u.custom_code, dtinicio: dt, dtfim: dt }, id: '1' },
                    }, token) : null;
                }
                if (!Array.isArray(resp?.result)) {
                    console.log(`  ${u.name} ${dt}: sem resposta, mantido como estava`);
                    continue;
                }
                const n = await salvarComprovantesNfce(conn, resp.result, u.custom_code, dt, dt, u.system_unit_id);
                daLoja += n;
            }
            total += daLoja;
            console.log(`${u.name} (${u.system_unit_id}): ${daLoja} notas`);
        }
        console.log(`Total: ${total} notas em ${unidades.length} lojas`);
    } finally {
        await conn.end();
    }
}

main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
