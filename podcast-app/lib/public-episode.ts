/**
 * What someone with the link (not signed in) gets: enough to listen, nothing
 * from the source email. Position is zeroed so their phone keeps its own.
 */
export function publicEpisode(row: Record<string, unknown>) {
  return {
    id: row.id,
    title: row.title,
    source_url: row.source_url,
    source_type: row.source_type,
    audio_url: row.audio_url,
    duration_seconds: row.duration_seconds,
    is_interview: row.is_interview,
    speaker_count: row.speaker_count,
    status: row.status,
    created_at: row.created_at,
    listen_position_seconds: 0,
  };
}
