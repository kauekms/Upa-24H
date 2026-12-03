<?php
declare(strict_types=1);

namespace Upa\Repositorio;

use PDO;
use Throwable;
use Upa\Modelo\Entidade;
use Upa\Seguranca\ControleAcesso;

/**
 * Repositório base: grava e lê uma coleção da aplicação nas tabelas relacionais.
 *
 * - sincronizar(): recebe a lista enviada pela aplicação e faz "upsert" de
 *   cada registro (INSERT ... ON DUPLICATE KEY UPDATE), numa transação.
 *   Registros nunca são apagados por sincronização.
 * - listar(): SELECT com JOINs devolvendo os registros no formato da aplicação,
 *   filtrados conforme o perfil (o Cidadão só recebe os próprios dados).
 */
abstract class Repositorio
{
    public function __construct(protected PDO $pdo, protected Catalogo $catalogo)
    {
    }

    /** Chave da coleção usada pela aplicação (ex.: "upa_agendamentos"). */
    abstract public function chave(): string;

    /** Cria a entidade a partir de um registro da aplicação. */
    abstract protected function criar(array $registro): Entidade;

    /** Classe da entidade (para tabela() e paraApp()). */
    abstract protected function classeEntidade(): string;

    /** SELECT com os JOINs da listagem, sem WHERE nem ORDER BY. */
    abstract protected function consulta(): string;

    protected function ordem(): string
    {
        return 'ORDER BY x.id';
    }

    /** Coluna que liga o registro ao cidadão (null = coleção não visível ao Cidadão). */
    protected function colunaCidadao(): ?string
    {
        return 'x.cidadao_id';
    }

    public function vazia(): bool
    {
        $tabela = ($this->classeEntidade())::tabela();
        return (int) $this->pdo->query("SELECT COUNT(*) FROM $tabela")->fetchColumn() === 0;
    }

    public function listar(array $usuario): array
    {
        $sql = $this->consulta();
        $parametros = [];
        if (ControleAcesso::ehCidadao($usuario)) {
            $coluna = $this->colunaCidadao();
            $cidadao = $this->catalogo->cidadaoDoUsuario($usuario);
            if ($coluna === null || $cidadao === null) {
                return [];
            }
            $sql .= " WHERE $coluna = :cidadao";
            $parametros['cidadao'] = $cidadao;
        }
        $st = $this->pdo->prepare($sql . ' ' . $this->ordem());
        $st->execute($parametros);
        return $this->paraAppComVersao($st->fetchAll());
    }

    /** Versões (código → versão) dos registros devolvidos pela última listagem. */
    protected array $versoesListadas = [];

    public function versoesListadas(): array
    {
        return $this->versoesListadas;
    }

    /**
     * Versão de uma linha: muda sempre que o registro é gravado com outro
     * conteúdo (coluna "dados" e o carimbo atualizado_em). A aplicação devolve
     * a versão que conhecia ao editar; se ela não bate com a do banco, outra
     * pessoa alterou o registro nesse meio-tempo.
     */
    public static function versaoDe(array $linha): string
    {
        return md5((string) ($linha['dados'] ?? '') . '|' . (string) ($linha['atualizado_em'] ?? ''));
    }

    /** Converte as linhas para o formato da aplicação e guarda a versão de cada uma. */
    protected function paraAppComVersao(array $linhas): array
    {
        $classe = $this->classeEntidade();
        $this->versoesListadas = [];
        $lista = [];
        foreach ($linhas as $linha) {
            $this->versoesListadas[(string) $linha['codigo']] = self::versaoDe($linha);
            $lista[] = $classe::paraApp($linha);
        }
        return $lista;
    }

    /** Recusa edições feitas sobre uma versão antiga? (falso onde há outro controle, como no estoque) */
    protected function versionado(): bool
    {
        return true;
    }

    /** Códigos trocados pelo servidor nesta gravação (código enviado → código gravado). */
    protected array $renomeados = [];

    /** Registros recusados nesta gravação (código → motivo). */
    protected array $rejeitados = [];

    /** Registros recusados porque outra pessoa os alterou antes (códigos). */
    protected array $conflitos = [];

    /** Versão nova de cada registro gravado (código → versão). */
    protected array $versoes = [];

    /** @return array{renomeados: array, rejeitados: array, conflitos: array, versoes: array} */
    public function resultado(): array
    {
        return [
            'renomeados' => $this->renomeados,
            'rejeitados' => $this->rejeitados,
            'conflitos' => $this->conflitos,
            'versoes' => $this->versoes,
        ];
    }

    /** @return int quantidade de registros gravados */
    public function sincronizar(array $lista, array $usuario): int
    {
        $gravados = 0;
        $this->renomeados = [];
        $this->rejeitados = [];
        $this->conflitos = [];
        $this->versoes = [];
        $this->pdo->beginTransaction();
        try {
            foreach ($lista as $registro) {
                if (!is_array($registro)) {
                    continue;
                }
                $entidade = $this->criar($registro);
                if (!$this->permitido($entidade, $usuario)) {
                    continue;
                }
                if ($this->desatualizado($entidade)) {
                    $this->conflitos[] = (string) $entidade->codigo();
                    $this->rejeitar($entidade->codigo(), 'O registro foi alterado por outra pessoa enquanto você editava.');
                    continue;
                }
                $colunas = $this->montarColunas($entidade, $usuario);
                if ($colunas === null) {
                    continue;
                }
                $colunas = $this->ajustar($colunas, $usuario, $entidade);
                if ($colunas === null) {
                    continue;
                }
                $colunas = $this->resolverColisao($colunas, $entidade);
                $id = $this->gravar($colunas);
                $this->aposGravar($entidade, $colunas, $id);
                if ($this->versionado()) {
                    $atual = $this->existente($colunas['codigo']);
                    if ($atual !== null) {
                        $this->versoes[$colunas['codigo']] = self::versaoDe($atual);
                    }
                }
                $gravados++;
            }
            $this->pdo->commit();
        } catch (Throwable $e) {
            $this->pdo->rollBack();
            throw $e;
        }
        return $gravados;
    }

    /** A aplicação editou uma versão que já não é a do banco? */
    protected function desatualizado(Entidade $entidade): bool
    {
        if (!$this->versionado() || $entidade->versao() === null) {
            return false;
        }
        $atual = $this->existente($entidade->codigo());
        return $atual !== null && self::versaoDe($atual) !== $entidade->versao();
    }

    /** Colunas a gravar para o registro (por padrão, as da própria entidade). */
    protected function montarColunas(Entidade $entidade, array $usuario): ?array
    {
        return $entidade->colunas($this->catalogo);
    }

    /** Linha atual da tabela com este código, ou null se ainda não existe. */
    protected function existente(?string $codigo): ?array
    {
        if ($codigo === null) {
            return null;
        }
        $tabela = ($this->classeEntidade())::tabela();
        $st = $this->pdo->prepare("SELECT * FROM $tabela WHERE codigo = ? LIMIT 1");
        $st->execute([$codigo]);
        $linha = $st->fetch();
        return $linha === false ? null : $linha;
    }

    protected function rejeitar(?string $codigo, string $motivo): void
    {
        $this->rejeitados[(string) $codigo] = $motivo;
    }

    /**
     * Dois navegadores podem gerar o mesmo código para registros diferentes
     * (ex.: dois agendamentos "#10301" criados ao mesmo tempo). Se o código já
     * existe no banco e o carimbo de criação ("criadoEm") é outro, o registro
     * recebido é novo: ganha o próximo código livre, em vez de sobrescrever o
     * que já está gravado.
     */
    protected function resolverColisao(array $colunas, Entidade $entidade): array
    {
        $criadoEm = $entidade->atributo('criadoEm');
        if (!is_string($criadoEm) || $criadoEm === '') {
            return $colunas;
        }
        $atual = $this->existente($colunas['codigo']);
        if ($atual === null) {
            return $colunas;
        }
        $dadosAtuais = json_decode((string) ($atual['dados'] ?? ''), true) ?: [];
        $criadoAtual = $dadosAtuais['criadoEm'] ?? null;
        if (!is_string($criadoAtual) || $criadoAtual === '' || $criadoAtual === $criadoEm) {
            return $colunas;
        }
        $antigo = $colunas['codigo'];
        $novo = $this->proximoCodigo($antigo);
        $colunas['codigo'] = $novo;
        if (isset($colunas['dados'])) {
            $dados = json_decode((string) $colunas['dados'], true) ?: [];
            $dados['id'] = $novo;
            $colunas['dados'] = json_encode($dados, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
        }
        $this->renomeados[$antigo] = $novo;
        return $colunas;
    }

    /** "#10301" → próximo "#NNNNN" livre na tabela; sem número no fim, acrescenta um sufixo. */
    protected function proximoCodigo(string $codigo): string
    {
        $tabela = ($this->classeEntidade())::tabela();
        if (!preg_match('/^(.*?)(\d+)$/', $codigo, $m)) {
            return $codigo . '-' . bin2hex(random_bytes(3));
        }
        [, $prefixo, $numero] = $m;
        $st = $this->pdo->prepare("SELECT codigo FROM $tabela WHERE codigo LIKE ?");
        $st->execute([addcslashes($prefixo, '%_\\') . '%']);
        $maior = (int) $numero;
        foreach ($st->fetchAll(\PDO::FETCH_COLUMN) as $existente) {
            $resto = substr((string) $existente, strlen($prefixo));
            if (ctype_digit($resto)) {
                $maior = max($maior, (int) $resto);
            }
        }
        return $prefixo . str_pad((string) ($maior + 1), strlen($numero), '0', STR_PAD_LEFT);
    }

    /** O usuário pode gravar este registro? (o Cidadão, por exemplo, só os próprios) */
    protected function permitido(Entidade $entidade, array $usuario): bool
    {
        return !ControleAcesso::ehCidadao($usuario);
    }

    /** Ajuste final das colunas conforme quem grava (ex.: impedir troca de perfil). Null = não gravar. */
    protected function ajustar(array $colunas, array $usuario, Entidade $entidade): ?array
    {
        return $colunas;
    }

    /** Upsert pela chave única "codigo"; devolve o id da linha. */
    protected function gravar(array $colunas): int
    {
        $tabela = ($this->classeEntidade())::tabela();
        $nomes = array_keys($colunas);
        $atualizar = implode(', ', array_map(fn ($c) => "$c = VALUES($c)", $nomes));
        $sql = sprintf(
            'INSERT INTO %s (%s) VALUES (%s) ON DUPLICATE KEY UPDATE %s, id = LAST_INSERT_ID(id)',
            $tabela,
            implode(', ', $nomes),
            implode(', ', array_map(fn ($c) => ":$c", $nomes)),
            $atualizar
        );
        $this->pdo->prepare($sql)->execute($colunas);
        return (int) $this->pdo->lastInsertId();
    }

    /** Gancho para manter tabelas associativas (N:N) após gravar. */
    protected function aposGravar(Entidade $entidade, array $colunas, int $id): void
    {
    }

    protected static function digitos(?string $valor): string
    {
        return preg_replace('/\D/', '', (string) $valor);
    }
}
