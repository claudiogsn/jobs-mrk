/**
 * Apaga do _bi_sales o que o próprio PDV consolidou para a loja no período, antes de regravar.
 * Sem isso, produto que saiu do dia (item cancelado, comanda reaberta, vínculo trocado) ficaria
 * com a quantidade antiga e entraria na baixa de estoque. Chamar dentro da transação.
 *
 * O custom_code igual ao id da loja identifica as linhas da Saipos e da Takeat, sem tocar no
 * histórico que a loja tenha de outro PDV.
 */
async function limparBiSales(conn, systemUnitId, dataInicio, dataFim) {
    await conn.execute(`
        DELETE FROM _bi_sales
        WHERE system_unit_id = ? AND custom_code = ?
          AND data_movimento >= ? AND data_movimento < DATE_ADD(?, INTERVAL 1 DAY)
    `, [systemUnitId, String(systemUnitId), dataInicio, dataFim]);
}

module.exports = { limparBiSales };
