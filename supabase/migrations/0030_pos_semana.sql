-- ibsala v5: a pós guarda a última semana, um lote por dia da planilha
--
-- Até aqui `mapa_pos` guardava UM lote: cada captura apagava tudo o que não
-- fosse dela. Em 10/12/2026 o Josh pediu o modo pós (switch no rodapé) com as
-- aulas dos últimos 7 dias, e o histórico não existia.
--
-- Agora a troca apaga só o lote anterior DO MESMO DIA da fonte (a planilha é
-- editada ao longo do dia, e a captura das 21h substitui a das 9h) e o que
-- tiver `data_fonte` de mais de 6 dias atrás. O lote recém-inserido nunca é
-- apagado, nem quando a planilha está parada numa data velha: a 0024 continua
-- valendo, a tela sempre mostra o que a fonte diz, com a data.
--
-- `estado_publico` manda as linhas do dia mais recente primeiro. A marca já
-- olhava o conteúdo inteiro da tabela (0028), então muda sozinha com o lote
-- novo de qualquer dia. A pós segue fora da conta de salas livres.
--
-- Rollback: `create or replace` das duas funções com o corpo da 0019
-- (substituir_lote_pos) e da 0028 (estado_publico). Linhas antigas que ficarem
-- na tabela somem na primeira captura depois do rollback.

create or replace function public.substituir_lote_pos(
  linhas jsonb, p_data date, p_batch uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  inseridas int := 0;
  apagadas  int := 0;
  limite    date := (now() at time zone 'America/Sao_Paulo')::date - 6;
begin
  if p_data is null or p_batch is null then
    raise exception 'lote da pós exige data da fonte e batch' using errcode = '22004';
  end if;

  insert into public.mapa_pos (
    data_fonte, batch_id, sala_raw, sala_canon, curso, coluna_c_raw,
    disciplina, professor, horario, modalidade, afeta_ocupacao)
  select p_data, p_batch,
         l ->> 'sala_raw', l ->> 'sala_canon', l ->> 'curso', l ->> 'coluna_c_raw',
         l ->> 'disciplina', l ->> 'professor', l ->> 'horario', l ->> 'modalidade',
         coalesce((l ->> 'afeta_ocupacao')::boolean, false)
    from jsonb_array_elements(coalesce(linhas, '[]'::jsonb)) l;
  get diagnostics inseridas = row_count;

  delete from public.mapa_pos
   where batch_id is distinct from p_batch
     and (data_fonte = p_data or data_fonte < limite);
  get diagnostics apagadas = row_count;

  return jsonb_build_object('inseridas', inseridas, 'apagadas', apagadas);
end;
$$;

revoke all on function public.substituir_lote_pos(jsonb, date, uuid)
  from public, anon, authenticated;
grant execute on function public.substituir_lote_pos(jsonb, date, uuid) to service_role;

create or replace function public.estado_publico(marca text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  dia    date := (now() at time zone 'America/Sao_Paulo')::date;
  agora  text;
  base   jsonb;
begin
  select md5(
    coalesce((select md5(string_agg(
                         coalesce(m.turma, '') || '|' || coalesce(m.codigo, '') || '|' ||
                         coalesce(m.disciplina, '') || '|' || coalesce(m.horario, '') || '|' ||
                         coalesce(m.professor, '') || '|' || coalesce(m.sala, '') || '|' ||
                         coalesce(m.sala_canon, ''), E'\n' order by m.id))
                       from public.mapa_dia m where m.data = dia), '') ||
    '|' || coalesce((select md5(string_agg(
                         s.sala || s.predio || s.modalidade || coalesce(s.curso, '') ||
                         coalesce(s.codinome, ''), ',' order by s.sala))
                       from public.salas s where s.ativa), '') ||
    '|' || coalesce((select md5(string_agg(
                         coalesce(p.sala_raw, '') || '|' || coalesce(p.sala_canon, '') || '|' ||
                         coalesce(p.curso, '') || '|' || coalesce(p.disciplina, '') || '|' ||
                         coalesce(p.professor, '') || '|' || coalesce(p.horario, '') || '|' ||
                         coalesce(p.modalidade, '') || '|' || coalesce(p.data_fonte::text, ''),
                         E'\n' order by p.id))
                       from public.mapa_pos p), '')
  ) into agora;

  base := jsonb_build_object(
    'dia', dia,
    'marca', agora,
    'config', coalesce((
      select jsonb_agg(jsonb_build_object('key', c.key, 'value', c.value))
        from public.config c
       where c.key in ('travado', 'ultima_captura')), '[]'::jsonb),
    'total', public.total_alunos()
  );

  if marca is not null and marca = agora then
    return base || jsonb_build_object('mudou', false);
  end if;

  return base || jsonb_build_object(
    'mudou', true,
    'mapa', coalesce((
      select jsonb_agg(jsonb_build_object(
        'turma', m.turma, 'codigo', m.codigo, 'disciplina', m.disciplina,
        'horario', m.horario, 'professor', m.professor,
        'sala', m.sala, 'sala_canon', m.sala_canon))
        from public.mapa_dia m where m.data = dia), '[]'::jsonb),
    'salas', coalesce((
      select jsonb_agg(jsonb_build_object(
        'sala', s.sala, 'predio', s.predio, 'andar', s.andar, 'codinome', s.codinome,
        'formato', s.formato, 'curso', s.curso, 'modalidade', s.modalidade)
        order by s.sala)
        from public.salas s where s.ativa), '[]'::jsonb),
    'pos', coalesce((
      select jsonb_agg(jsonb_build_object(
        'sala', coalesce(p.sala_canon, p.sala_raw), 'sala_canon', p.sala_canon,
        'curso', p.curso, 'disciplina', p.disciplina, 'professor', p.professor,
        'horario', p.horario, 'modalidade', p.modalidade,
        'data_fonte', p.data_fonte)
        order by p.data_fonte desc, p.id)
        from public.mapa_pos p), '[]'::jsonb)
  );
end;
$function$;

revoke all on function public.estado_publico(text) from public;
grant execute on function public.estado_publico(text) to anon, authenticated;
