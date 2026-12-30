-- ================================================================
-- Millán Academy — esquema de base de datos (versión con roles)
--
-- Cómo usarlo: Supabase → panel del proyecto → "SQL Editor" (menú
-- izquierdo) → "New query" → pegar TODO este archivo → "Run".
-- Se puede correr las veces que haga falta: no borra datos y deja
-- los permisos siempre en el estado de este archivo.
--
-- Roles:
--   dueño   → ve y hace todo (finanzas, altas/bajas, todos los datos)
--   profe   → ve SUS alumnos, agenda, asistencia, reportes, check-in/out
--   alumno  → ve solo lo suyo (o de sus hijos): evidencias, agenda,
--             reportes, suscripción. Se liga a su alumno con un código.
-- ================================================================

-- ---------------------------------------------------------------
-- 1. PERFILES (uno por cuenta de Authentication)
-- ---------------------------------------------------------------
create table if not exists public.perfiles (
  id uuid primary key references auth.users(id) on delete cascade,
  nombre text not null,
  telefono text,
  pais text,
  rol text not null default 'alumno',
  rol_solicitado text,
  creado_en timestamptz not null default now()
);
alter table public.perfiles add column if not exists telefono text;
alter table public.perfiles add column if not exists pais text;
alter table public.perfiles add column if not exists rol_solicitado text;
alter table public.perfiles drop constraint if exists perfiles_rol_check;
alter table public.perfiles add constraint perfiles_rol_check check (rol in ('dueño','profe','alumno'));
alter table public.perfiles alter column rol set default 'alumno';

-- Códigos secretos para elegir rol al registrarse. Esta tabla NO tiene
-- ningún permiso para la app (nadie puede leerla desde el navegador);
-- solo la lee el trigger de abajo. Los códigos se cargan una vez a mano
-- desde el SQL Editor (ver README) — NO se escriben en este archivo
-- porque el repositorio es público.
create table if not exists public.secretos (
  clave text primary key,
  valor text not null
);
alter table public.secretos enable row level security;
revoke all on public.secretos from anon, authenticated;

-- Crea el perfil apenas se registra alguien, según el rol que eligió:
--   alumno → entra como alumno/papá (liga a su alumno con un código).
--   profe  → si escribe el "código de profe" que le dio el dueño, entra
--            como profe al instante; si lo deja vacío, entra como alumno
--            y queda pendiente hasta que el dueño lo apruebe.
--   dueño  → solo entra si escribe el "código de dueño"; si no coincide
--            (o no está configurado) el registro se rechaza.
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer set search_path = public
as $$
declare
  v_pedido text := new.raw_user_meta_data->>'rol';
  v_codigo text := nullif(trim(coalesce(new.raw_user_meta_data->>'codigo', '')), '');
  v_rol text := 'alumno';
  v_esperado text;
begin
  if v_pedido = 'dueño' then
    select valor into v_esperado from public.secretos where clave = 'codigo_dueno';
    if v_esperado is null or v_codigo is distinct from v_esperado then
      raise exception 'Código de dueño incorrecto';
    end if;
    v_rol := 'dueño';
  elsif v_pedido = 'profe' then
    -- el código de profe ahora es obligatorio (igual que el de dueño): sin
    -- código correcto, el registro se rechaza. Ya no existe el "queda
    -- pendiente de aprobación" — así ningún alumno puede terminar con una
    -- cuenta a medio camino solo por dejar el código vacío.
    select valor into v_esperado from public.secretos where clave = 'codigo_profe';
    if v_esperado is null or v_codigo is distinct from v_esperado then
      raise exception 'Código de profe incorrecto';
    end if;
    v_rol := 'profe';
  end if;

  insert into public.perfiles (id, nombre, telefono, pais, rol)
  values (
    new.id,
    coalesce(new.raw_user_meta_data->>'nombre', split_part(new.email, '@', 1)),
    new.raw_user_meta_data->>'telefono',
    new.raw_user_meta_data->>'pais',
    v_rol
  )
  on conflict (id) do nothing;

  -- que el código no quede guardado en los datos de la cuenta
  update auth.users set raw_user_meta_data = raw_user_meta_data - 'codigo' where id = new.id;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- ---------------------------------------------------------------
-- 2. ALUMNOS y sus cuentas ligadas (papá / mamá / el propio alumno)
-- ---------------------------------------------------------------
create table if not exists public.alumnos (
  id uuid primary key default gen_random_uuid(),
  nombre text not null,
  categoria text,
  sede text,
  coach text,
  moneda text default 'MXN',
  telefono text,
  correo text,
  talla_playera text,
  activo boolean not null default true,
  avatar text,
  objetivos jsonb not null default '[]',
  evaluacion jsonb not null default '{"tactica":0,"tecnica":0,"fisico":0,"comentarios":""}',
  alta timestamptz not null default now()
);
alter table public.alumnos add column if not exists coach_id uuid references public.perfiles(id) on delete set null;
alter table public.alumnos add column if not exists codigo_vinculo text;

-- un alumno puede entrenar en más de una sede (ej. Polanco Y Metepec, con
-- la misma división en las dos) — "sede" (una sola) se reemplaza por
-- "sedes" (lista). Este bloque migra los datos viejos una sola vez: en
-- cuanto la columna "sede" ya no existe, no hace nada en las corridas
-- siguientes.
alter table public.alumnos add column if not exists sedes text[] not null default '{}';
do $$
begin
  if exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'alumnos' and column_name = 'sede'
  ) then
    update public.alumnos set sedes = array[sede] where sede is not null and sedes = '{}';
    alter table public.alumnos drop column sede;
  end if;
end $$;
alter table public.alumnos alter column codigo_vinculo set default upper(substr(md5(gen_random_uuid()::text), 1, 8));
update public.alumnos set codigo_vinculo = upper(substr(md5(gen_random_uuid()::text), 1, 8)) where codigo_vinculo is null;
create unique index if not exists alumnos_codigo_vinculo_key on public.alumnos (codigo_vinculo);

-- Fecha de pago que el alumno/papá declara UNA sola vez (con qué
-- periodicidad paga y desde cuándo). Sirve para calcular la fecha de corte
-- incluso antes de que el dueño registre un pago a mano — ver
-- declarar_fecha_pago() abajo, que es la única forma de tocar estas dos
-- columnas y bloquea cualquier cambio si ya estaban puestas.
alter table public.alumnos add column if not exists fecha_pago_inicial date;
alter table public.alumnos add column if not exists periodicidad_pago text
  check (periodicidad_pago in ('mensual', '6meses', 'anual'));

-- Hábitos Premium: add-on pago aparte de la mensualidad (ver Evidencias/
-- Hábitos en app.js). Lo activa el dueño a mano cuando confirma el cobro
-- de la suscripción de Mercado Pago — igual que el resto de los pagos,
-- no hay webhook que lo prenda solo.
alter table public.alumnos add column if not exists habitos_premium boolean not null default false;

-- Coach IA: antes venía dentro de Hábitos Premium; ahora es su propio extra
-- ($449 cada uno, $649 los dos). La primera vez que se crea la columna se
-- copia Hábitos Premium, para que nadie que ya lo tenía pierda el Coach IA.
do $$
begin
  if not exists (select 1 from information_schema.columns
                 where table_schema = 'public' and table_name = 'alumnos' and column_name = 'coach_ia') then
    alter table public.alumnos add column coach_ia boolean not null default false;
    update public.alumnos set coach_ia = habitos_premium;
  end if;
end $$;

-- Hasta qué día está pagado cada extra. Los pone webhook-mp cuando se paga
-- con Mercado Pago (un mes más por pago); vacío = sin vencimiento (lo prendió
-- el dueño a mano, ej. alumnos de prueba). Vencido cuenta como apagado.
alter table public.alumnos add column if not exists habitos_vence date;
alter table public.alumnos add column if not exists coach_ia_vence date;

create table if not exists public.alumno_usuarios (
  alumno_id uuid not null references public.alumnos(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  creado_en timestamptz not null default now(),
  primary key (alumno_id, user_id)
);

-- ---------------------------------------------------------------
-- 3. FUNCIONES DE AYUDA para los permisos
-- ---------------------------------------------------------------
create or replace function public.rol_actual()
returns text
language sql stable
security definer set search_path = public
as $$
  select rol from public.perfiles where id = auth.uid();
$$;

create or replace function public.es_dueno()
returns boolean
language sql stable
security definer set search_path = public
as $$
  select coalesce((select rol = 'dueño' from public.perfiles where id = auth.uid()), false);
$$;

create or replace function public.es_staff()
returns boolean
language sql stable
security definer set search_path = public
as $$
  select coalesce((select rol in ('dueño','profe') from public.perfiles where id = auth.uid()), false);
$$;

-- ¿Puede la cuenta actual ver a este alumno?
--   dueño → a todos · profe → a los suyos (o sin asignar)
--   alumno/papá → a los que ligó con su código
create or replace function public.puede_ver_alumno(p_alumno uuid)
returns boolean
language sql stable
security definer set search_path = public
as $$
  select
    exists (select 1 from public.perfiles p where p.id = auth.uid() and p.rol = 'dueño')
    or exists (
      select 1
      from public.perfiles p
      join public.alumnos a on a.id = p_alumno
      where p.id = auth.uid() and p.rol = 'profe'
        and (a.coach_id = p.id or a.coach_id is null)
    )
    or exists (
      select 1 from public.alumno_usuarios au
      where au.alumno_id = p_alumno and au.user_id = auth.uid()
    );
$$;

-- ¿La cuenta actual tiene algún alumno propio en esta sede + división?
-- Un alumno/papá puede tener más de uno (hermanos, o el mismo alumno
-- entrenando en dos sedes) — si cualquiera coincide, puede ver y escribir
-- en ese canal de chat. El staff no usa esta función: ve todos los canales.
create or replace function public.alumno_en_canal(p_sede text, p_categoria text)
returns boolean
language sql stable
security definer set search_path = public
as $$
  select exists (
    select 1
    from public.alumnos a
    join public.alumno_usuarios au on au.alumno_id = a.id
    where au.user_id = auth.uid() and p_sede = any(a.sedes) and a.categoria = p_categoria
  );
$$;

-- El papá / alumno escribe el código que le dio la academia y queda
-- ligado a ese alumno. Funciona aunque no tenga el correo confirmado.
create or replace function public.vincular_alumno(p_codigo text)
returns uuid
language plpgsql
security definer set search_path = public
as $$
declare
  v_id uuid;
begin
  if auth.uid() is null then
    raise exception 'Necesitas iniciar sesión';
  end if;
  select id into v_id from public.alumnos
   where upper(codigo_vinculo) = upper(trim(p_codigo));
  if v_id is null then
    raise exception 'Código no válido';
  end if;
  insert into public.alumno_usuarios (alumno_id, user_id)
  values (v_id, auth.uid())
  on conflict do nothing;
  return v_id;
end;
$$;
revoke execute on function public.vincular_alumno(text) from public, anon;
grant execute on function public.vincular_alumno(text) to authenticated;

-- El alumno/papá declara SU fecha de pago (desde cuándo y cada cuánto)
-- una sola vez: si ya estaba puesta, rechaza el cambio. Así el dueño ve la
-- fecha de corte aunque todavía no haya registrado un pago a mano.
create or replace function public.declarar_fecha_pago(p_alumno_id uuid, p_fecha date, p_periodicidad text)
returns void
language plpgsql
security definer set search_path = public
as $$
declare
  v_actual date;
begin
  if auth.uid() is null then
    raise exception 'Necesitas iniciar sesión';
  end if;
  if p_periodicidad not in ('mensual', '6meses', 'anual') then
    raise exception 'Periodicidad no válida';
  end if;
  if not exists (
    select 1 from public.alumno_usuarios au
    where au.alumno_id = p_alumno_id and au.user_id = auth.uid()
  ) then
    raise exception 'No puedes editar este alumno';
  end if;
  select fecha_pago_inicial into v_actual from public.alumnos where id = p_alumno_id;
  if v_actual is not null then
    raise exception 'La fecha de pago ya fue declarada y no se puede cambiar';
  end if;
  update public.alumnos
    set fecha_pago_inicial = p_fecha, periodicidad_pago = p_periodicidad
    where id = p_alumno_id;
end;
$$;
revoke execute on function public.declarar_fecha_pago(uuid, date, text) from public, anon;
grant execute on function public.declarar_fecha_pago(uuid, date, text) to authenticated;

-- ---------------------------------------------------------------
-- 4. DEMÁS TABLAS
-- ---------------------------------------------------------------

-- Bitácora / reportes que los profes escriben de cada alumno
create table if not exists public.bitacora (
  id uuid primary key default gen_random_uuid(),
  alumno_id uuid references public.alumnos(id) on delete cascade,
  tipo text,
  nota text,
  fecha timestamptz not null default now()
);
alter table public.bitacora add column if not exists autor text;

-- Agenda
create table if not exists public.reservas (
  id uuid primary key default gen_random_uuid(),
  alumno_id uuid references public.alumnos(id) on delete set null,
  fecha date not null,
  hora text not null,
  tipo text,
  duracion int,
  sede text,
  estado text not null default 'disponible'
);

-- Lista de asistencia: quién fue al entrenamiento de qué día y sede
create table if not exists public.asistencias (
  id uuid primary key default gen_random_uuid(),
  alumno_id uuid not null references public.alumnos(id) on delete cascade,
  fecha date not null,
  sede text,
  presente boolean not null default true,
  registrado_por text,
  creado_en timestamptz not null default now(),
  unique (alumno_id, fecha, sede)
);

-- Solicitudes de clase de prueba (las manda una cuenta con sesión)
create table if not exists public.solicitudes (
  id uuid primary key default gen_random_uuid(),
  nombre text not null,
  edad int,
  telefono text,
  pais text,
  zona text,
  sede text,
  mensaje text,
  estado text not null default 'pendiente',
  fecha timestamptz not null default now()
);
alter table public.solicitudes add column if not exists user_id uuid default auth.uid();

-- Inscripciones (botón "Inscribirme" del sitio)
create table if not exists public.inscripciones (
  id uuid primary key default gen_random_uuid(),
  nombre text not null,
  telefono text not null,
  plan_id text,
  duracion_id text,
  plan_nombre text,
  duracion_label text,
  monto numeric,
  moneda text,
  talla_playera text,
  estado text not null default 'pendiente de pago',
  fecha timestamptz not null default now()
);
alter table public.inscripciones add column if not exists user_id uuid default auth.uid();

-- Pagos y suscripciones
create table if not exists public.pagos (
  id uuid primary key default gen_random_uuid(),
  alumno_id uuid references public.alumnos(id) on delete set null,
  concepto text,
  metodo text,
  monto numeric not null,
  moneda text default 'MXN',
  periodicidad text,
  estado text not null default 'pendiente',
  fecha timestamptz not null default now()
);

-- Marca qué avisos de pago (3 días antes / vencido) ya se le mandaron a
-- Millán por email, para no mandarle el mismo aviso todos los días. Se
-- revisa cuando el dueño abre la app (ver revisarAvisosPagos en app.js).
create table if not exists public.recordatorios_enviados (
  id uuid primary key default gen_random_uuid(),
  alumno_id uuid not null references public.alumnos(id) on delete cascade,
  tipo text not null check (tipo in ('por_vencer', 'vencido')),
  fecha_venc date not null,
  enviado_en timestamptz not null default now(),
  unique (alumno_id, tipo, fecha_venc)
);
-- "alumno_5dias"/"alumno_3dias": avisos por email al propio alumno/papá
-- (al correo que registraron), aparte del resumen que recibe Millán.
alter table public.recordatorios_enviados drop constraint if exists recordatorios_enviados_tipo_check;
alter table public.recordatorios_enviados add constraint recordatorios_enviados_tipo_check
  check (tipo in ('por_vencer', 'vencido', 'alumno_5dias', 'alumno_3dias', 'alumno_hoy'));

-- Check-in (llegada, con foto) y check-out (salida, con resumen)
create table if not exists public.checkins (
  id uuid primary key default gen_random_uuid(),
  nombre text not null,
  sede text,
  foto_url text,
  estado text not null default 'guardado',
  fecha timestamptz not null default now()
);
alter table public.checkins add column if not exists tipo text not null default 'entrada';
alter table public.checkins add column if not exists resumen text;
alter table public.checkins add column if not exists foto_path text;
alter table public.checkins add column if not exists registrado_por uuid default auth.uid();

-- Objetivos por categoría (sección de profes)
create table if not exists public.objetivos_categoria (
  id uuid primary key default gen_random_uuid(),
  categoria text not null,
  profe text,
  titulo text not null,
  detalle text,
  fecha timestamptz not null default now()
);

-- Evidencias que sube el alumno (gym, comidas del plan de nutrición…)
create table if not exists public.evidencias (
  id uuid primary key default gen_random_uuid(),
  alumno_nombre text not null,
  tipo text not null,
  comentario text,
  foto_path text,
  fecha timestamptz not null default now()
);
alter table public.evidencias add column if not exists alumno_id uuid references public.alumnos(id) on delete cascade;
alter table public.evidencias add column if not exists user_id uuid default auth.uid();

-- Datos de Apple Salud / Health Connect que el alumno sincroniza desde su
-- reloj (calorías, sueño, pasos y entrenamientos) — parte de Hábitos
-- Premium, ver HealthKit en app.js. "calorias"/"sueno"/"pasos" son un
-- agregado por día (se pisa solo si ya existía ese día); "entrenamiento" es
-- una fila por sesión real. Toda fila lleva platform_id: en los
-- entrenamientos es el id que les da HealthKit/Health Connect, en los
-- diarios "tipo|fecha". Así un re-sync no duplica nada.
create table if not exists public.datos_salud (
  id uuid primary key default gen_random_uuid(),
  alumno_id uuid not null references public.alumnos(id) on delete cascade,
  user_id uuid not null default auth.uid(),
  tipo text not null check (tipo in ('calorias', 'sueno', 'pasos', 'entrenamiento')),
  fecha date not null,
  valor numeric not null,
  detalle text,
  platform_id text,
  fuente text not null default 'Apple Health',
  creado_en timestamptz not null default now()
);
-- "datos": el desglose de cada entrenamiento (horario, calorías, distancia,
-- pulso y vueltas). "peso" (kg) y "estatura" (cm) los anota la familia.
alter table public.datos_salud add column if not exists datos jsonb;
alter table public.datos_salud drop constraint if exists datos_salud_tipo_check;
alter table public.datos_salud add constraint datos_salud_tipo_check
  check (tipo in ('calorias', 'sueno', 'pasos', 'entrenamiento', 'peso', 'estatura'));
-- Índice SIN condición (where): con uno parcial, el upsert de la app
-- (on_conflict=alumno_id,platform_id) falla con "there is no unique or
-- exclusion constraint matching the ON CONFLICT specification".
drop index if exists public.datos_salud_diario_key;
drop index if exists public.datos_salud_entrenamiento_key;
create unique index if not exists datos_salud_platform_key
  on public.datos_salud (alumno_id, platform_id);

-- Chat: canales por categoría (1ra/2da/3ra/4ta división, abiertos a toda la
-- academia) y mensajes directos alumno/papá <-> profe (sobre un alumno puntual).
-- El nombre y rol del autor se guardan en el mensaje (igual que en checkins/
-- evidencias) porque un alumno no tiene permiso para leer los perfiles de
-- otras personas, así que no podría "buscar" el nombre de quien escribió.
create table if not exists public.mensajes (
  id uuid primary key default gen_random_uuid(),
  tipo text not null check (tipo in ('categoria', 'directo')),
  categoria text,
  profe_id uuid references public.perfiles(id) on delete cascade,
  alumno_id uuid references public.alumnos(id) on delete cascade,
  autor_id uuid not null references public.perfiles(id),
  autor_nombre text not null,
  autor_rol text not null,
  contenido text not null,
  creado_en timestamptz not null default now(),
  constraint mensajes_forma check (
    (tipo = 'categoria' and categoria is not null and profe_id is null and alumno_id is null)
    or
    (tipo = 'directo' and profe_id is not null and alumno_id is not null and categoria is null)
  )
);
-- el canal de categoría ahora es por sede + división (antes era una sola
-- división compartida entre Polanco y Metepec) — ver Chat()/ChatCategoria()
-- en app.js.
alter table public.mensajes add column if not exists sede text;
-- mensajes de categoría de antes de este cambio, sin sede (no hay forma de
-- saber a cuál pertenecían) — se borran para poder aplicar la regla nueva.
delete from public.mensajes where tipo = 'categoria' and sede is null;
alter table public.mensajes drop constraint if exists mensajes_forma;
alter table public.mensajes add constraint mensajes_forma check (
  (tipo = 'categoria' and sede is not null and categoria is not null and profe_id is null and alumno_id is null)
  or
  (tipo = 'directo' and sede is null and profe_id is not null and alumno_id is not null and categoria is null)
);

-- Contacto para plan personalizado y configuración
create table if not exists public.contactos (
  id uuid primary key default gen_random_uuid(),
  nombre text,
  contacto text,
  mensaje text,
  fecha timestamptz not null default now()
);
create table if not exists public.config (
  clave text primary key,
  valor jsonb
);
insert into public.config (clave, valor) values ('costos_fijos_mxn', '45000')
  on conflict (clave) do nothing;

-- Buckets de fotos (públicos: son fotos de bajo riesgo y las rutas
-- son al azar, así no hace falta armar links firmados)
insert into storage.buckets (id, name, public) values ('evidencias', 'evidencias', true)
  on conflict (id) do update set public = true;
insert into storage.buckets (id, name, public) values ('checkins', 'checkins', true)
  on conflict (id) do update set public = true;
-- fotos de perfil
insert into storage.buckets (id, name, public) values ('avatares', 'avatares', true)
  on conflict (id) do update set public = true;

-- perfil personalizable: foto y una bio corta (Mi cuenta)
alter table public.perfiles add column if not exists bio text;
alter table public.perfiles add column if not exists foto_path text;

-- comentario del profe sobre cada hábito que sube el alumno
alter table public.evidencias add column if not exists feedback text;
alter table public.evidencias add column if not exists feedback_autor text;
alter table public.evidencias add column if not exists feedback_fecha timestamptz;

-- ---------------------------------------------------------------
-- 5. PERMISOS (Row Level Security)
-- ---------------------------------------------------------------
alter table public.perfiles enable row level security;
alter table public.alumnos enable row level security;
alter table public.alumno_usuarios enable row level security;
alter table public.bitacora enable row level security;
alter table public.reservas enable row level security;
alter table public.asistencias enable row level security;
alter table public.solicitudes enable row level security;
alter table public.inscripciones enable row level security;
alter table public.pagos enable row level security;
alter table public.checkins enable row level security;
alter table public.objetivos_categoria enable row level security;
alter table public.evidencias enable row level security;
alter table public.contactos enable row level security;
alter table public.config enable row level security;
alter table public.recordatorios_enviados enable row level security;

-- Borra TODOS los permisos anteriores de las tablas de arriba: los
-- permisos se suman, así que uno viejo demasiado abierto anularía a
-- los nuevos. Acá abajo se vuelven a crear los correctos.
do $$
declare r record;
begin
  for r in select policyname, tablename from pg_policies where schemaname = 'public' loop
    execute format('drop policy if exists %I on public.%I', r.policyname, r.tablename);
  end loop;
end $$;

-- perfiles: cada quien ve el suyo; el staff ve a todos. Nadie puede
-- cambiarse su propio rol; el dueño sí puede cambiar el de cualquiera.
create policy "perfiles ver" on public.perfiles for select to authenticated
  using (id = auth.uid() or public.es_staff());
create policy "perfiles crear propio" on public.perfiles for insert to authenticated
  with check (id = auth.uid() and rol = 'alumno');
create policy "perfiles editar propio" on public.perfiles for update to authenticated
  using (id = auth.uid()) with check (id = auth.uid() and rol = public.rol_actual());
create policy "perfiles dueno edita" on public.perfiles for update to authenticated
  using (public.es_dueno()) with check (public.es_dueno());

-- alumnos: el staff (dueños y profes) ve a TODOS; el papá/alumno solo a
-- los suyos. Antes un profe solo veía a los alumnos asignados a él (o sin
-- asignar): en cuanto el dueño le ponía profe a un alumno, los demás
-- profes dejaban de verlo y no podían pasarle lista ni hacer el check-out,
-- aunque entrenaran juntos en la misma sede. Solo el dueño da de alta o baja.
create policy "alumnos ver" on public.alumnos for select to authenticated
  using (public.es_staff() or public.puede_ver_alumno(id));
create policy "alumnos alta" on public.alumnos for insert to authenticated
  with check (public.es_dueno());
create policy "alumnos editar" on public.alumnos for update to authenticated
  using (public.es_staff())
  with check (public.es_staff());
create policy "alumnos baja" on public.alumnos for delete to authenticated
  using (public.es_dueno());

create policy "vinculos ver" on public.alumno_usuarios for select to authenticated
  using (user_id = auth.uid() or public.es_dueno());
-- el dueño liga cuentas a alumnos directamente (por ejemplo al confirmar una
-- solicitud de clase de prueba); el código de vinculación sigue existiendo
-- para casos manuales, pero ya no hace falta para el flujo normal.
create policy "vinculos crear" on public.alumno_usuarios for insert to authenticated
  with check (public.es_dueno());
create policy "vinculos baja" on public.alumno_usuarios for delete to authenticated
  using (public.es_dueno());

-- bitácora / reportes: los ve quien puede ver al alumno; los escribe el staff
create policy "bitacora ver" on public.bitacora for select to authenticated
  using (alumno_id is not null and (public.es_staff() or public.puede_ver_alumno(alumno_id)));
create policy "bitacora escribir" on public.bitacora for insert to authenticated
  with check (public.es_staff());
create policy "bitacora editar" on public.bitacora for update to authenticated
  using (public.es_staff());
create policy "bitacora borrar" on public.bitacora for delete to authenticated
  using (public.es_staff());

-- agenda: el staff ve todo el calendario; el alumno solo sus sesiones
create policy "reservas ver" on public.reservas for select to authenticated
  using (public.es_staff() or (alumno_id is not null and public.puede_ver_alumno(alumno_id)));
create policy "reservas crear" on public.reservas for insert to authenticated
  with check (public.es_staff());
create policy "reservas editar" on public.reservas for update to authenticated
  using (public.es_staff());
create policy "reservas borrar" on public.reservas for delete to authenticated
  using (public.es_staff());

-- asistencia
create policy "asistencias ver" on public.asistencias for select to authenticated
  using (public.es_staff() or public.puede_ver_alumno(alumno_id));
create policy "asistencias crear" on public.asistencias for insert to authenticated
  with check (public.es_staff());
create policy "asistencias editar" on public.asistencias for update to authenticated
  using (public.es_staff())
  with check (public.es_staff());
create policy "asistencias borrar" on public.asistencias for delete to authenticated
  using (public.es_staff());

-- solicitudes de clase de prueba: cualquiera con sesión manda la suya
-- y ve solo las suyas; el staff ve y gestiona todas.
create policy "solicitudes ver" on public.solicitudes for select to authenticated
  using (public.es_staff() or user_id = auth.uid());
create policy "solicitudes crear" on public.solicitudes for insert to authenticated
  with check (user_id = auth.uid());
create policy "solicitudes editar" on public.solicitudes for update to authenticated
  using (public.es_staff());

-- inscripciones: igual, pero las gestiona solo el dueño (es plata)
create policy "inscripciones ver" on public.inscripciones for select to authenticated
  using (public.es_dueno() or user_id = auth.uid());
create policy "inscripciones crear" on public.inscripciones for insert to authenticated
  with check (user_id = auth.uid());
create policy "inscripciones editar" on public.inscripciones for update to authenticated
  using (public.es_dueno());

-- pagos: los ve y maneja el dueño; el alumno/papá ve los de su alumno
create policy "pagos ver" on public.pagos for select to authenticated
  using (
    public.es_dueno()
    or (alumno_id is not null and exists (
      select 1 from public.alumno_usuarios au
      where au.alumno_id = pagos.alumno_id and au.user_id = auth.uid()
    ))
  );
create policy "pagos crear" on public.pagos for insert to authenticated
  with check (public.es_dueno());
create policy "pagos editar" on public.pagos for update to authenticated
  using (public.es_dueno());
create policy "pagos borrar" on public.pagos for delete to authenticated
  using (public.es_dueno());

-- check-in / check-out: el dueño ve todos; cada profe los suyos
create policy "checkins ver" on public.checkins for select to authenticated
  using (public.es_dueno() or registrado_por = auth.uid());
create policy "checkins crear" on public.checkins for insert to authenticated
  with check (public.es_staff() and registrado_por = auth.uid());
create policy "checkins editar" on public.checkins for update to authenticated
  using (public.es_dueno() or registrado_por = auth.uid());

-- objetivos por categoría: los ve cualquiera con sesión; los publica el staff
create policy "objetivos ver" on public.objetivos_categoria for select to authenticated
  using (true);
create policy "objetivos crear" on public.objetivos_categoria for insert to authenticated
  with check (public.es_staff());
create policy "objetivos editar" on public.objetivos_categoria for update to authenticated
  using (public.es_staff());
create policy "objetivos borrar" on public.objetivos_categoria for delete to authenticated
  using (public.es_staff());

-- evidencias: las sube el alumno/papá (o el staff a nombre de un alumno).
-- "es_staff()" además de puede_ver_alumno(): cualquier profe ve los hábitos
-- de cualquier alumno, no solo los suyos asignados (mismo criterio que
-- alumnos/bitácora/asistencia — ver el comentario arriba de "alumnos ver").
create policy "evidencias ver" on public.evidencias for select to authenticated
  using (user_id = auth.uid() or public.es_staff() or (alumno_id is not null and public.puede_ver_alumno(alumno_id)));
create policy "evidencias crear" on public.evidencias for insert to authenticated
  with check (user_id = auth.uid() and (alumno_id is null or public.puede_ver_alumno(alumno_id)));
create policy "evidencias borrar" on public.evidencias for delete to authenticated
  using (public.es_staff());
-- el staff le deja su comentario a un hábito
create policy "evidencias comentar" on public.evidencias for update to authenticated
  using (public.es_staff()) with check (public.es_staff());

-- datos de salud: los sincroniza el propio alumno/papá desde su reloj; los
-- ve ese mismo alumno/papá o cualquiera del staff (igual criterio que
-- evidencias — ver arriba).
alter table public.datos_salud enable row level security;
create policy "datos_salud ver" on public.datos_salud for select to authenticated
  using (public.es_staff() or public.puede_ver_alumno(alumno_id));
create policy "datos_salud escribir" on public.datos_salud for insert to authenticated
  with check (user_id = auth.uid() and public.puede_ver_alumno(alumno_id));
create policy "datos_salud actualizar" on public.datos_salud for update to authenticated
  using (user_id = auth.uid() and public.puede_ver_alumno(alumno_id))
  with check (user_id = auth.uid() and public.puede_ver_alumno(alumno_id));

-- chat: los canales por categoría los ve y escribe el staff (todos) o un
-- alumno/papá que tenga un alumno propio en esa sede+división exacta —
-- los mensajes directos solo los ve el profe del hilo, el dueño, o quien
-- pueda ver a ese alumno (el papá/alumno ligado, o su profe asignado).
alter table public.mensajes enable row level security;
create policy "mensajes categoria ver" on public.mensajes for select to authenticated
  using (tipo = 'categoria' and (public.es_staff() or public.alumno_en_canal(sede, categoria)));
create policy "mensajes categoria escribir" on public.mensajes for insert to authenticated
  with check (
    tipo = 'categoria' and autor_id = auth.uid()
    and (public.es_staff() or public.alumno_en_canal(sede, categoria))
  );
create policy "mensajes directo ver" on public.mensajes for select to authenticated
  using (
    tipo = 'directo'
    and (public.es_dueno() or profe_id = auth.uid() or public.puede_ver_alumno(alumno_id))
  );
create policy "mensajes directo escribir" on public.mensajes for insert to authenticated
  with check (
    tipo = 'directo' and autor_id = auth.uid()
    and (profe_id = auth.uid() or public.puede_ver_alumno(alumno_id))
  );

-- solo el dueño toca contactos y configuración
create policy "contactos dueno" on public.contactos for all to authenticated
  using (public.es_dueno()) with check (public.es_dueno());
create policy "config dueno" on public.config for all to authenticated
  using (public.es_dueno()) with check (public.es_dueno());

create policy "recordatorios dueno" on public.recordatorios_enviados for all to authenticated
  using (public.es_dueno()) with check (public.es_dueno());

-- fotos: subir requiere sesión
drop policy if exists "logueado sube evidencias" on storage.objects;
drop policy if exists "logueado sube fotos" on storage.objects;
create policy "logueado sube fotos" on storage.objects for insert to authenticated
  with check (bucket_id in ('evidencias', 'checkins', 'avatares'));

-- ---------------------------------------------------------------
-- NOTIFICACIONES PUSH — teléfonos donde cada cuenta tiene la app
-- ---------------------------------------------------------------
-- Un renglón por teléfono (el "token" lo da Apple/Google al instalar la
-- app y aceptar notificaciones). La app lo registra al iniciar sesión y lo
-- quita al cerrarla. Quien manda las notificaciones es la Edge Function
-- enviar-push (con la service role), nunca el navegador: por eso la tabla
-- no tiene ninguna política de lectura ni de escritura directa.
create table if not exists public.dispositivos (
  token text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  plataforma text not null default 'ios',
  actualizado_en timestamptz not null default now()
);
create index if not exists dispositivos_user_id_idx on public.dispositivos (user_id);
alter table public.dispositivos enable row level security;

-- Va por función (y no por un insert normal) porque el mismo teléfono
-- puede cambiar de cuenta: el token ya existe a nombre de la cuenta
-- anterior y RLS no dejaría "pisar" un renglón ajeno.
create or replace function public.registrar_dispositivo(p_token text, p_plataforma text)
returns void
language plpgsql
security definer set search_path = public
as $$
begin
  if auth.uid() is null then
    raise exception 'Necesitas iniciar sesión';
  end if;
  insert into public.dispositivos (token, user_id, plataforma)
  values (p_token, auth.uid(), coalesce(p_plataforma, 'ios'))
  on conflict (token) do update
    set user_id = excluded.user_id, plataforma = excluded.plataforma, actualizado_en = now();
end;
$$;
revoke execute on function public.registrar_dispositivo(text, text) from public, anon;
grant execute on function public.registrar_dispositivo(text, text) to authenticated;

-- al cerrar sesión: ese teléfono deja de recibir avisos de esta cuenta
create or replace function public.quitar_dispositivo(p_token text)
returns void
language sql
security definer set search_path = public
as $$
  delete from public.dispositivos where token = p_token and user_id = auth.uid();
$$;
revoke execute on function public.quitar_dispositivo(text) from public, anon;
grant execute on function public.quitar_dispositivo(text) to authenticated;

-- ---------------------------------------------------------------
-- MODERACIÓN DEL CHAT — reportar mensajes y bloquear usuarios
-- ---------------------------------------------------------------
-- Apple exige que cualquier app donde los usuarios se escriben entre sí
-- deje reportar contenido y bloquear a quien abusa, y que la academia
-- pueda borrar el mensaje y sacar a la persona.

-- un reporte guarda copia del mensaje (por si el autor o el dueño lo borra
-- antes de que alguien lo revise)
create table if not exists public.reportes_mensajes (
  id uuid primary key default gen_random_uuid(),
  mensaje_id uuid references public.mensajes(id) on delete set null,
  autor_id uuid,
  autor_nombre text,
  contenido text,
  reportado_por uuid not null default auth.uid() references auth.users(id) on delete cascade,
  reportado_por_nombre text,
  motivo text,
  estado text not null default 'pendiente',
  creado_en timestamptz not null default now()
);
alter table public.reportes_mensajes enable row level security;
-- cualquiera con sesión puede reportar; solo el dueño los ve y los cierra
create policy "reportes crear" on public.reportes_mensajes for insert to authenticated
  with check (reportado_por = auth.uid());
create policy "reportes dueno ver" on public.reportes_mensajes for select to authenticated
  using (public.es_dueno());
create policy "reportes dueno editar" on public.reportes_mensajes for update to authenticated
  using (public.es_dueno()) with check (public.es_dueno());
create policy "reportes dueno borrar" on public.reportes_mensajes for delete to authenticated
  using (public.es_dueno());

-- a quién bloqueó cada cuenta: deja de ver sus mensajes (cada quien
-- maneja solo su propia lista)
create table if not exists public.bloqueos (
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  bloqueado_id uuid not null,
  bloqueado_nombre text,
  creado_en timestamptz not null default now(),
  primary key (user_id, bloqueado_id)
);
alter table public.bloqueos enable row level security;
create policy "bloqueos propios" on public.bloqueos for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

-- borrar mensajes: el dueño cualquiera (moderación), cada quien los suyos
create policy "mensajes borrar" on public.mensajes for delete to authenticated
  using (public.es_dueno() or autor_id = auth.uid());

-- ---------------------------------------------------------------
-- PAGOS AUTOMÁTICOS DE MERCADO PAGO
-- ---------------------------------------------------------------
-- Cuando Mercado Pago aprueba un cobro, la función webhook-mp inserta el
-- pago ya como "pagado". Esta columna guarda el número de operación de
-- Mercado Pago para que el mismo cobro nunca se registre dos veces (MP
-- puede avisar varias veces del mismo pago).
alter table public.pagos add column if not exists mp_payment_id text;
create unique index if not exists pagos_mp_payment_id_key on public.pagos (mp_payment_id) where mp_payment_id is not null;

-- ---------------------------------------------------------------
-- AGENDA — recordatorio de la clase de mañana
-- ---------------------------------------------------------------
-- La función programada (revisar-avisos-pago, una vez al día) manda una
-- notificación a quien tiene clase al día siguiente y marca la reserva,
-- para no avisar dos veces de la misma clase.
alter table public.reservas add column if not exists recordado boolean not null default false;

-- ---------------------------------------------------------------
-- FECHA DE PAGO FIJADA POR EL DUEÑO
-- ---------------------------------------------------------------
-- Cuando el dueño corrige la fecha de pago de un alumno, esa fecha manda
-- sobre los pagos cargados antes. Para saber qué pagos son "de antes" se
-- guarda cuándo la fijó, y cuándo se registró cada pago (que no siempre es
-- la fecha del pago: un pago se puede cargar con fecha atrasada).
alter table public.alumnos add column if not exists fecha_pago_fijada_en timestamptz;
alter table public.pagos add column if not exists registrado_en timestamptz;
update public.pagos set registrado_en = fecha where registrado_en is null;
alter table public.pagos alter column registrado_en set default now();

-- ----------------------------------------------------------------
-- COACH IA — registro de consultas
-- ----------------------------------------------------------------
-- Solo para el límite diario y para saber cuánto se gasta: no guarda ni la
-- pregunta ni las imágenes. La escribe la función coach-ia con la llave de
-- servicio; desde el panel solo los dueños la pueden leer.
create table if not exists public.ia_consultas (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  dia date not null,
  fotogramas int not null default 0,
  tokens_entrada int not null default 0,
  tokens_salida int not null default 0,
  creado_en timestamptz not null default now()
);
create index if not exists ia_consultas_user_dia on public.ia_consultas (user_id, dia);
alter table public.ia_consultas enable row level security;
drop policy if exists "ia_consultas dueno ve" on public.ia_consultas;
create policy "ia_consultas dueno ve" on public.ia_consultas for select to authenticated
  using (public.es_dueno());

-- ----------------------------------------------------------------
-- CREDENCIAL Y APPLE WALLET — folio, foto y pases guardados
-- ----------------------------------------------------------------
-- Folio del alumno (se muestra como MA-0001). La primera vez se numera a
-- los que ya están por fecha de alta; los nuevos toman el que sigue solos.
create sequence if not exists public.alumnos_folio_seq;
alter table public.alumnos add column if not exists folio int;
with nuevos as (
  select id, (select coalesce(max(folio), 0) from public.alumnos) + row_number() over (order by alta, id) as n
  from public.alumnos where folio is null
)
update public.alumnos a set folio = nuevos.n from nuevos where a.id = nuevos.id;
select setval('public.alumnos_folio_seq',
  greatest((select coalesce(max(folio), 0) from public.alumnos), (select last_value from public.alumnos_folio_seq), 1),
  exists (select 1 from public.alumnos) or (select is_called from public.alumnos_folio_seq));
alter table public.alumnos alter column folio set default nextval('public.alumnos_folio_seq');
create unique index if not exists alumnos_folio_key on public.alumnos (folio);
grant usage on sequence public.alumnos_folio_seq to authenticated, service_role;

-- Foto del alumno para su credencial. El bucket es PRIVADO (son menores):
-- solo la función wallet-pase la guarda y la entrega.
alter table public.alumnos add column if not exists foto_path text;
insert into storage.buckets (id, name, public) values ('fotos-alumnos', 'fotos-alumnos', false)
  on conflict (id) do update set public = false;

-- Un renglón por alumno que ya abrió su credencial. auth_token es la clave
-- con la que el iPhone pide su pase; qr_token es lo que lleva el QR; huella
-- sirve para saber si el pase cambió desde el último aviso.
-- Las dos tablas van SIN políticas: solo las usa la función wallet-pase.
create table if not exists public.wallet_pases (
  alumno_id uuid primary key references public.alumnos(id) on delete cascade,
  auth_token text not null unique,
  qr_token text not null unique,
  huella text,
  actualizado_en timestamptz not null default now()
);
alter table public.wallet_pases enable row level security;

-- qué teléfonos tienen guardado el pase de cada alumno (los registra iOS)
create table if not exists public.wallet_registros (
  dispositivo text not null,
  alumno_id uuid not null references public.wallet_pases(alumno_id) on delete cascade,
  push_token text not null,
  creado_en timestamptz not null default now(),
  primary key (dispositivo, alumno_id)
);
create index if not exists wallet_registros_alumno on public.wallet_registros (alumno_id);
alter table public.wallet_registros enable row level security;

-- ----------------------------------------------------------------
-- RESERVAR CLASE DE PRUEBA SIN CUENTA — formulario de la página
-- ----------------------------------------------------------------
-- La página pide la clase sin iniciar sesión y recibe un token; al crear la
-- cuenta después, ese token liga la solicitud (y al alumno, si el dueño ya la
-- había confirmado) con la cuenta nueva.
alter table public.solicitudes add column if not exists correo text;
alter table public.solicitudes add column if not exists token uuid not null default gen_random_uuid();
alter table public.solicitudes add column if not exists alumno_id uuid references public.alumnos(id) on delete set null;

-- Es la única puerta sin sesión: la tabla sigue cerrada para anon. Los topes
-- son para que nadie la llene de solicitudes falsas.
create or replace function public.pedir_clase_prueba(
  p_nombre text, p_edad int, p_telefono text, p_correo text, p_sede text, p_mensaje text)
returns uuid
language plpgsql security definer set search_path = public
as $$
declare
  v_nombre text := trim(coalesce(p_nombre, ''));
  v_tel text := trim(coalesce(p_telefono, ''));
  v_digitos text := regexp_replace(coalesce(p_telefono, ''), '\D', '', 'g');
  v_correo text := nullif(lower(trim(coalesce(p_correo, ''))), '');
  v_token uuid;
begin
  if length(v_nombre) not between 2 and 100 then raise exception 'Escribe el nombre del jugador'; end if;
  if p_edad is null or p_edad not between 4 and 23 then raise exception 'La edad debe ser de 4 a 23 años'; end if;
  if length(v_digitos) not between 10 and 15 or length(v_tel) > 30 then raise exception 'Escribe un teléfono de 10 dígitos'; end if;
  if v_correo is not null and (length(v_correo) > 200 or v_correo !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$') then raise exception 'Revisa el correo'; end if;
  if p_sede is null or p_sede not in ('Polanco', 'Metepec') then raise exception 'Elige una sede'; end if;

  -- tocó dos veces "Reservar": devuelve la misma en vez de duplicarla
  select token into v_token from public.solicitudes
  where user_id is null and estado = 'pendiente' and lower(nombre) = lower(v_nombre)
    and regexp_replace(coalesce(telefono, ''), '\D', '', 'g') = v_digitos and fecha > now() - interval '10 minutes'
  limit 1;
  if v_token is not null then return v_token; end if;

  if (select count(*) from public.solicitudes where fecha > now() - interval '1 day'
      and regexp_replace(coalesce(telefono, ''), '\D', '', 'g') = v_digitos) >= 5
    or (select count(*) from public.solicitudes where user_id is null and fecha > now() - interval '1 hour') >= 60 then
    raise exception 'Demasiadas solicitudes por ahora. Llámanos y te ayudamos';
  end if;

  insert into public.solicitudes (nombre, edad, telefono, correo, sede, mensaje, user_id)
  values (v_nombre, p_edad, v_tel, v_correo, p_sede, left(trim(coalesce(p_mensaje, '')), 1000), null)
  returning token into v_token;
  return v_token;
end;
$$;
revoke execute on function public.pedir_clase_prueba(text, int, text, text, text, text) from public;
grant execute on function public.pedir_clase_prueba(text, int, text, text, text, text) to anon, authenticated;

create or replace function public.ligar_solicitud(p_token uuid)
returns boolean
language plpgsql security definer set search_path = public
as $$
declare v_alumno uuid;
begin
  if auth.uid() is null or public.rol_actual() is distinct from 'alumno' then return false; end if;
  update public.solicitudes set user_id = auth.uid()
  where token = p_token and user_id is null
  returning alumno_id into v_alumno;
  if not found then return false; end if;
  if v_alumno is not null then
    insert into public.alumno_usuarios (alumno_id, user_id) values (v_alumno, auth.uid()) on conflict do nothing;
  end if;
  return true;
end;
$$;
revoke execute on function public.ligar_solicitud(uuid) from public, anon;
grant execute on function public.ligar_solicitud(uuid) to authenticated;

-- Datos de contacto de las cuentas ligadas a un alumno (papá, mamá o él
-- mismo). El correo vive en auth.users, que la app no puede leer; solo el dueño.
create or replace function public.contacto_alumno(p_alumno uuid)
returns table (nombre text, correo text, telefono text, pais text)
language sql stable security definer set search_path = public
as $$
  select p.nombre, u.email::text, p.telefono, p.pais
  from public.alumno_usuarios au
  join auth.users u on u.id = au.user_id
  left join public.perfiles p on p.id = au.user_id
  where au.alumno_id = p_alumno and public.es_dueno()
  order by au.creado_en;
$$;
revoke execute on function public.contacto_alumno(uuid) from public, anon;
grant execute on function public.contacto_alumno(uuid) to authenticated;
