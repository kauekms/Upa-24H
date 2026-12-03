<?php
declare(strict_types=1);

namespace Upa\Repositorio;

use Upa\Modelo\Entidade;
use Upa\Modelo\Lote;

/** Estoque de vacinas (coleção "upa_vacinacao_estoque" da aplicação). */
final class LoteRepositorio extends Repositorio
{
    public function chave(): string
    {
        return 'upa_vacinacao_estoque';
    }

    protected function classeEntidade(): string
    {
        return Lote::class;
    }

    protected function criar(array $registro): Entidade
    {
        return new Lote($registro);
    }

    protected function consulta(): string
    {
        return 'SELECT x.*, v.nome AS vacina_nome, u.nome AS unidade_nome
                FROM lotes x
                JOIN vacinas v ON v.id = x.vacina_id
                JOIN unidades u ON u.id = x.unidade_id';
    }

    /** No estoque, a concorrência é tratada pela diferença de quantidade (abaixo). */
    protected function versionado(): bool
    {
        return false;
    }

    /**
     * A aplicação envia, junto com a quantidade nova, a quantidade que ela
     * conhecia antes ("_quantidadeBase"). O servidor aplica só a diferença
     * sobre o valor atual do banco: duas salas de vacina dando baixa no mesmo
     * lote ao mesmo tempo não apagam a baixa uma da outra.
     */
    protected function ajustar(array $colunas, array $usuario, Entidade $entidade): ?array
    {
        $base = $entidade->atributo('_quantidadeBase');
        if (!is_numeric($base)) {
            return $colunas;
        }
        $atual = $this->existente($colunas['codigo']);
        if ($atual !== null) {
            $colunas['quantidade'] = max(0, (int) $atual['quantidade'] + $colunas['quantidade'] - (int) $base);
        }
        return $colunas;
    }

    /** Estoque é informação interna: não é enviado ao Cidadão. */
    protected function colunaCidadao(): ?string
    {
        return null;
    }
}
