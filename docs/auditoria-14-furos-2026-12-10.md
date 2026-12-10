# Auditoria dos 14 furos de app feito no vibe coding (10/12/2026)

Checklist fixo do agente `auditor`, rodado contra o banco de produção (`jbdmkbivmflauushiqca`, via Management API, só leitura) e o código em `feat/modo-pos`. Resultado: nenhum furo explorável. Um endurecimento pequeno entrou no PR (item 11).

| # | Ataque | Resultado | Evidência |
|---|---|---|---|
| 1 | `/admin` na URL | OK | A tela de admin é só front. Tudo que ela lê ou escreve passa por policy com `is_admin()` no banco (`audit_log`, `config`, `email_queue`, `salas_pendentes`, UPDATE de `reclamacoes`). Abrir a tela sem ser admin dá lista vazia e escrita recusada. |
| 2 | Trocar o ID (IDOR) | OK | `alunos`, `materias`, `push_subscriptions` e `reclamacoes` filtram por `auth.uid()` em USING e WITH CHECK. `apagar-conta` e `push-teste` tiram o usuário do JWT (`getUser`), nunca do corpo. |
| 3 | API key no browser | OK | `web/config.js` só tem a chave `sb_publishable_...` e a VAPID pública. Nenhum `service_role`, `sb_secret_` ou JWT de serviço em `web/`. |
| 4 | Editar o preço | N/A | O app não vende nada. |
| 5 | Pedir -1 itens | OK | Única quantidade é o número de matérias por aluno, com teto no trigger `quota_por_aluno` (advisory lock por aluno, conta no servidor). |
| 6 | Forjar pagamento | N/A | Sem pagamento. |
| 7 | Cupom 100 vezes | N/A | Sem cupom. |
| 8 | Virar admin no cadastro | OK | INSERT em `alunos` exige `role = 'aluno'` e `not bloqueado` no WITH CHECK. No UPDATE, o trigger `alunos_guarda_colunas` recusa mudança de `role`, `bloqueado`, `email`, `id`, `criado` e aceite dos termos (42501). É o conserto do furo de agosto. |
| 9 | Adivinhar código de login | N/A | Login só pelo Google (`external_email_enabled: false`, telefone e anônimo desligados). Não existe OTP nem senha para adivinhar. |
| 10 | Prompt injection no assistente | N/A | O app não tem assistente de IA. |
| 11 | Script no nome (XSS) | OK, endurecido | Todo dado de planilha e de usuário que entra em `innerHTML` passa por `esc()`. O único valor sem escape era `data-curso`, vindo de `salas.curso` (só migration escreve). Ganhou `esc()` mesmo assim. CSP `default-src 'self'` e `X-Frame-Options: DENY` em `web/_headers`. |
| 12 | Upload que não é foto | N/A | Nenhum `input type=file` nem Storage. |
| 13 | `.env` no Git | OK neste repo | `git log --all` não tem nenhum `.env`; gitleaks roda no CI. O vazamento de 2026 foi no repo do v1 (`app-salas`): a rotação das 4 credenciais aparecia como pendente na última anotação do Cérebro, não conferi hoje. |
| 14 | Query direto no banco | OK | Nenhuma tabela de `public` com RLS desligado. As 9 funções `security definer` que `anon` executa são gatilhos (não chamáveis por RPC) ou leitura pública de propósito (`estado_publico`, `total_alunos`, `is_admin`). As edge functions usam REST/RPC, sem SQL montado com texto. |
