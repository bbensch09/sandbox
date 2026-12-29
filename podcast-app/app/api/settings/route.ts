import { NextRequest, NextResponse } from 'next/server';
import { createServerSupabase } from '@/lib/supabase-server';
import { createServerClient } from '@supabase/ssr';
import { cookies } from 'next/headers';
import { isAllowedUser } from '@/lib/auth';

async function getAuthedUser() {
  const cookieStore = await cookies();
  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() { return cookieStore.getAll(); },
        setAll(list) { list.forEach(({ name, value, options }) => cookieStore.set(name, value, options)); },
      },
    },
  );
  const { data: { user } } = await supabase.auth.getUser();
  return user;
}

export async function GET() {
  const supabase = createServerSupabase();
  // Select * rather than naming columns: naming a column whose migration has
  // not been run yet fails the whole request. Keys are reduced to booleans
  // below, so nothing secret is returned.
  const { data, error } = await supabase
    .from('settings')
    .select('*')
    .eq('id', 'singleton')
    .single();

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  return NextResponse.json({
    elevenlabs_voice_id: data.elevenlabs_voice_id ?? '',
    elevenlabs_voice_name: data.elevenlabs_voice_name ?? '',
    openai_voice: data.openai_voice ?? 'onyx',
    inworld_voice: data.inworld_voice ?? 'Dennis',
    // The owner's addresses are not for anyone who merely has the link.
    allowed_emails: (await isAllowedUser()) ? (data.allowed_emails ?? []) : [],
    email_auto_convert_provider: data.email_auto_convert_provider ?? 'inworld',
    email_auto_convert_max_chars: data.email_auto_convert_max_chars ?? 40000,
    updated_at: data.updated_at,
    has_elevenlabs_key: !!data.elevenlabs_api_key,
    has_openai_key: !!data.openai_api_key,
    has_inworld_key: !!data.inworld_api_key,
    // Flags the UI can use to tell you a migration is still outstanding.
    missing_columns: ['inworld_api_key', 'inworld_voice'].filter(
      (c) => !(c in data),
    ),
  });
}

export async function POST(request: NextRequest) {
  const user = await getAuthedUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const supabase = createServerSupabase();
  const { data: settingsCheck } = await supabase
    .from('settings')
    .select('allowed_emails')
    .eq('id', 'singleton')
    .single();

  if (!settingsCheck?.allowed_emails?.includes(user.email ?? '')) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  const body = await request.json();
  const updates: Record<string, unknown> = { updated_at: new Date().toISOString() };

  if (body.elevenlabs_api_key !== undefined) updates.elevenlabs_api_key = body.elevenlabs_api_key.trim();
  if (body.elevenlabs_voice_id) updates.elevenlabs_voice_id = body.elevenlabs_voice_id;
  if (body.elevenlabs_voice_name) updates.elevenlabs_voice_name = body.elevenlabs_voice_name;
  if (body.openai_api_key !== undefined) updates.openai_api_key = body.openai_api_key.trim();
  if (body.openai_voice) updates.openai_voice = body.openai_voice;
  if (body.inworld_api_key !== undefined) updates.inworld_api_key = body.inworld_api_key.trim();
  if (body.inworld_voice) updates.inworld_voice = body.inworld_voice;
  if (Array.isArray(body.allowed_emails)) updates.allowed_emails = body.allowed_emails;
  if (body.email_auto_convert_provider) {
    updates.email_auto_convert_provider = body.email_auto_convert_provider;
  }
  if (body.email_auto_convert_max_chars !== undefined) {
    // Clamp: 0 disables auto-convert entirely, and an unbounded ceiling would
    // defeat the point of having one.
    const n = Number(body.email_auto_convert_max_chars);
    if (Number.isFinite(n)) {
      updates.email_auto_convert_max_chars = Math.max(0, Math.min(Math.round(n), 500_000));
    }
  }

  const { error } = await supabase
    .from('settings')
    .update(updates)
    .eq('id', 'singleton');

  if (error) {
    // PGRST204 = column missing from the schema cache, i.e. a pending migration.
    const hint =
      error.code === 'PGRST204'
        ? ' — run the ALTER TABLE statements in supabase/schema.sql, then reload the schema cache.'
        : '';
    return NextResponse.json({ error: `${error.message}${hint}` }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}
