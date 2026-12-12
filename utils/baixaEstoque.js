/**
 * Dispara a baixa de estoque das vendas, dia a dia, a partir do _bi_sales.
 * Chamar depois do commit: o portal lê o _bi_sales por outra conexão.
 * O portal refaz o documento do dia (v-AAAAMMDD), então reprocessar não duplica a baixa.
 * As vendas já foram gravadas: falha aqui só vai para o log.
 *
 * @param {object} deps { callPHP, log } do worker
 * @param {string} pdv Nome do PDV usado nas mensagens (ex.: 'Saipos'); em minúsculas é o canal do log
 * @param {number} systemUnitId ID da unidade
 * @param {string[]} datas Dias com venda (AAAA-MM-DD)
 */
async function baixarEstoqueVendas({ callPHP, log }, pdv, systemUnitId, datas) {
    const canal = pdv.toLowerCase();
    for (const data of datas) {
        try {
            const res = await callPHP('importMovBySalesCons', { system_unit_id: systemUnitId, data });
            if (res?.status !== 'success') {
                // O portal devolve texto puro quando não há o que baixar (ex.: sem ficha técnica)
                throw new Error(res?.message || (typeof res === 'string' ? res : 'resposta inesperada do portal'));
            }
            log(`📉 [${pdv} #${systemUnitId}] Baixa de estoque de ${data}: ${res.message}`, canal);
        } catch (err) {
            log(`⚠️ [${pdv} #${systemUnitId}] Baixa de estoque de ${data} não realizada: ${err.message}`, canal);
        }
    }
}

module.exports = { baixarEstoqueVendas };
