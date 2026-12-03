<?php
declare(strict_types=1);

namespace Upa\Repositorio;

use Upa\Modelo\Agendamento;
use Upa\Modelo\Entidade;
use Upa\Seguranca\ControleAcesso;

final class AgendamentoRepositorio extends Repositorio
{
    public function chave(): string
    {
        return 'upa_agendamentos';
    }

    protected function classeEntidade(): string
    {
        return Agendamento::class;
    }

    protected function criar(array $registro): Entidade
    {
        return new Agendamento($registro);
    }

    protected function consulta(): string
    {
        return 'SELECT x.*, c.nome AS cidadao_nome, c.cpf AS cidadao_cpf, p.nome AS profissional_nome,
                       e.nome AS especialidade_nome, u.nome AS unidade_nome
                FROM agendamentos x
                JOIN cidadaos c ON c.id = x.cidadao_id
                LEFT JOIN profissionais p ON p.id = x.profissional_id
                LEFT JOIN especialidades e ON e.id = x.especialidade_id
                LEFT JOIN unidades u ON u.id = x.unidade_id';
    }

    /** Situações que o Cidadão pode dar ao próprio agendamento: aceitar ou recusar. */
    private const STATUS_DO_CIDADAO = ['Confirmado', 'Cancelado'];

    /**
     * O Cidadão só grava agendamentos que JÁ existem no banco e são dele
     * (conferido pela linha gravada, não pelo CPF enviado). Ele não cria
     * agendamentos nem altera os de outras pessoas.
     */
    protected function permitido(Entidade $entidade, array $usuario): bool
    {
        if (!ControleAcesso::ehCidadao($usuario)) {
            return true;
        }
        $atual = $this->existente($entidade->codigo());
        $cidadao = $this->catalogo->cidadaoDoUsuario($usuario);
        return $atual !== null && $cidadao !== null && (int) $atual['cidadao_id'] === $cidadao;
    }

    /**
     * Para o Cidadão, as colunas vêm da linha já gravada: ele não muda data,
     * horário, profissional nem unidade, só aceita (Confirmado) ou recusa
     * (Cancelado). Um agendamento já cancelado não volta a ficar ativo.
     */
    protected function montarColunas(Entidade $entidade, array $usuario): ?array
    {
        if (!ControleAcesso::ehCidadao($usuario)) {
            return parent::montarColunas($entidade, $usuario);
        }
        $atual = $this->existente($entidade->codigo());
        if ($atual === null) {
            return null;
        }
        $status = (string) $entidade->atributo('status');
        if ($atual['status'] === 'Cancelado' || !in_array($status, self::STATUS_DO_CIDADAO, true)) {
            $status = $atual['status'];
        }
        $dados = json_decode((string) ($atual['dados'] ?? ''), true) ?: [];
        foreach ($entidade->atributos() as $chave => $valor) {
            if (!in_array($chave, ['id', 'paciente', 'cpf', 'data', 'horario', 'hora', 'especialidade', 'medico', 'unidade'], true)) {
                $dados[$chave] = $valor;
            }
        }
        $dados['status'] = $status;
        return [
            'codigo'           => $atual['codigo'],
            'cidadao_id'       => (int) $atual['cidadao_id'],
            'profissional_id'  => $atual['profissional_id'] === null ? null : (int) $atual['profissional_id'],
            'especialidade_id' => $atual['especialidade_id'] === null ? null : (int) $atual['especialidade_id'],
            'unidade_id'       => $atual['unidade_id'] === null ? null : (int) $atual['unidade_id'],
            'data'             => $atual['data'],
            'horario'          => $atual['horario'],
            'status'           => $status,
            'dados'            => json_encode($dados, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES),
        ];
    }

    /** Alimenta a associação N:N profissional x unidade com os atendimentos reais. */
    protected function aposGravar(Entidade $entidade, array $colunas, int $id): void
    {
        $this->catalogo->vincular('profissional_unidade', 'profissional_id', $colunas['profissional_id'], 'unidade_id', $colunas['unidade_id']);
    }
}
