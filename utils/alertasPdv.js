/**
 * Registra no portal os alertas de produtos vendidos sem vínculo com o cadastro.
 * O portal não repete alerta ativo. Os dados da loja já foram gravados: falha aqui só vai para o log.
 *
 * @param {object} deps { callPHP, log } do worker
 * @param {string} pdv 'Saipos' ou 'Takeat': define o método do portal (register<PDV>Alerts) e o canal do log
 * @param {number} systemUnitId ID da unidade
 * @param {{codigo: string, nome: string}[]} alertas
 */
async function registrarAlertasSemVinculo({ callPHP, log }, pdv, systemUnitId, alertas) {
    if (alertas.length === 0) return;
    const canal = pdv.toLowerCase();
    try {
        const res = await callPHP(`register${pdv}Alerts`, { system_unit_id: systemUnitId, alertas });
        if (res?.status !== 'success') {
            throw new Error(res?.message || 'resposta inesperada do portal');
        }
        log(`⚠️ [${pdv} #${systemUnitId}] ${alertas.length} produto(s) sem vínculo. ${res.message}`, canal);
    } catch (err) {
        log(`❌ [${pdv} #${systemUnitId}] Falha ao registrar alertas de produtos sem vínculo: ${err.message}`, canal);
    }
}

module.exports = { registrarAlertasSemVinculo };
