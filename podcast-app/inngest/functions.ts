import { inngest } from './client';
import { createServerSupabase } from '@/lib/supabase-server';
import { extractArticle } from '@/lib/extraction';
import { generateSpeech, chunkText, preprocessForTTS } from '@/lib/elevenlabs';
import { generateSpeechOpenAI } from '@/lib/openai-tts';
import { generateSpeechInworld } from '@/lib/inworld-tts';
import { parseTranscript, getInterviewVoice } from '@/lib/transcript';
import {
  ruleClean,
  batchParagraphs,
  judgeBatch,
  finalizeTranscript,
  textLength,
  type JudgeResult,
} from '@/lib/cleanup';
import { cleanOpenSnow } from '@/lib/opensnow';

type FailureEvent = { data?: { event?: { data?: { episodeId?: string } } } };

interface ChunkInfo {
  text: string;
  voice?: string; // per-speaker override for interview mode
}

async function markFailed(episodeId: string, message: string) {
  const supabase = createServerSupabase();
  await supabase
    .from('episodes')
    .update({ status: 'failed', error_message: message, updated_at: new Date().toISOString() })
    .eq('id', episodeId);
}

/**
 * Write the extraction result. The review columns come from a migration that
 * may not have been run yet — rather than failing every episode, fall back to
 * the core columns (and skip review, since there'd be nowhere to show it).
 */
async function updateEpisodeWithReview(
  episodeId: string,
  core: Record<string, unknown>,
  review: Record<string, unknown>,
) {
  const supabase = createServerSupabase();
  const { error } = await supabase.from('episodes').update({ ...core, ...review }).eq('id', episodeId);
  if (!error) return;

  const missingColumn = error.code === 'PGRST204' || /column/i.test(error.message);
  if (!missingColumn) throw new Error(`Saving transcript failed: ${error.message}`);

  const fallback = { ...core, status: core.status === 'needs_review' ? 'awaiting_confirmation' : core.status };
  const retry = await supabase.from('episodes').update(fallback).eq('id', episodeId);
  if (retry.error) throw new Error(`Saving transcript failed: ${retry.error.message}`);
}

// ── Step 1: Extract article content ────────────────────────────────────────
export const extractEpisode = inngest.createFunction(
  {
    id: 'extract-episode',
    name: 'Extract Episode',
    retries: 2,
    triggers: [{ event: 'episode/extract' }],
    onFailure: async ({ error, event }: { error: Error; event: FailureEvent }) => {
      const episodeId = event?.data?.event?.data?.episodeId;
      if (episodeId) await markFailed(episodeId, error.message);
    },
  },
  async ({ event, step }: { event: { data: { episodeId: string } }; step: import('inngest').GetStepTools<typeof inngest> }) => {
    const { episodeId } = event.data;
    const supabase = createServerSupabase();

    const episode = await step.run('fetch-episode', async () => {
      const { data, error } = await supabase
        .from('episodes')
        .select('*')
        .eq('id', episodeId)
        .single();
      if (error) throw new Error(`Episode not found: ${error.message}`);
      return data;
    });

    await step.run('mark-extracting', async () => {
      await supabase
        .from('episodes')
        .update({ status: 'extracting', updated_at: new Date().toISOString() })
        .eq('id', episodeId);
    });

    const raw = await step.run('extract-content', async () => {
      let content: string = episode.content as string;
      let title: string = episode.title as string;

      if (!content) {
        if (!episode.source_url) throw new Error('No content or URL to extract from');
        const extracted = await extractArticle(episode.source_url as string);
        content = extracted.content;
        if (title === 'Untitled') title = extracted.title;
      }
      return { content, title };
    });

    // A retry re-runs this job; start from the untouched text, not text an
    // earlier pass (or a manual edit) already trimmed.
    const source = (episode.original_content as string | null) || raw.content;

    // A recognised OpenSnow forecast is trimmed exactly: no rules, no judge,
    // no review hold.
    const forecast = cleanOpenSnow(source);

    const ruled = await step.run('clean-rules', async () =>
      forecast
        ? { paragraphs: forecast.split('\n\n'), removed: [] }
        : ruleClean(source, { isInterview: !!episode.is_interview }),
    );

    const apiKey = await step.run('fetch-judge-key', async () => {
      if (forecast) return null;
      const { data } = await supabase
        .from('settings')
        .select('openai_api_key')
        .eq('id', 'singleton')
        .single();
      return (data?.openai_api_key as string | null) ?? null;
    });

    // One step per batch keeps each LLM call inside the function time limit.
    const judged: JudgeResult[] = [];
    // Without an OpenAI key only the rule pass runs; that alone isn't a reason to flag.
    let judgeError: string | null = null;
    if (apiKey) {
      const batches = batchParagraphs(ruled.paragraphs);
      for (let b = 0; b < batches.length && !judgeError; b++) {
        const result = await step.run(`judge-batch-${b}`, async () => {
          try {
            return {
              ok: true as const,
              value: await judgeBatch({
                apiKey,
                title: raw.title,
                paragraphs: ruled.paragraphs,
                indices: batches[b],
                batchNumber: b + 1,
                batchCount: batches.length,
              }),
            };
          } catch (err) {
            // Never lose the episode over the checker — hold it for review instead.
            return { ok: false as const, error: err instanceof Error ? err.message : String(err) };
          }
        });
        if (result.ok) judged.push(result.value);
        else judgeError = result.error;
      }
    }

    const { characterCount, needsReview } = await step.run('finalize-transcript', async () => {
      const prepared = finalizeTranscript({
        // The header and footer we cut from a forecast aren't a warning sign.
        originalLength: textLength(forecast ?? source),
        paragraphs: ruled.paragraphs,
        ruleRemoved: ruled.removed,
        judged,
        judgeError,
        fromUrl: !episode.content && !!episode.source_url,
      });

      const cleanText = preprocessForTTS(prepared.content);
      const characterCount = cleanText.length;
      const needsReview = prepared.reviewNotes.length > 0;

      // For interview transcripts, detect speaker count
      let speakerCount: number | null = null;
      if (episode.is_interview) {
        speakerCount = parseTranscript(prepared.content).speakerCount;
      }

      await updateEpisodeWithReview(
        episodeId,
        {
          title: raw.title,
          content: prepared.content,
          character_count: characterCount,
          ...(speakerCount !== null ? { speaker_count: speakerCount } : {}),
          status: needsReview ? 'needs_review' : 'awaiting_confirmation',
          updated_at: new Date().toISOString(),
        },
        {
          original_content: source,
          removed_content: prepared.removed,
          review_notes: prepared.reviewNotes,
          unrelated_share: prepared.unrelatedShare,
        },
      );

      return { characterCount, needsReview };
    });

    // A flagged transcript waits for a human even if it was emailed in.
    if (needsReview) return { episodeId, status: 'needs_review' };

    // Emailed articles convert themselves, but only under the configured
    // ceiling — anything larger waits for a human to approve the spend.
    if (episode.auto_convert) {
      const decision = await step.run('check-auto-convert', async () => {
        const { data: settings } = await supabase
          .from('settings')
          .select('email_auto_convert_provider, email_auto_convert_max_chars')
          .eq('id', 'singleton')
          .single();

        const maxChars = settings?.email_auto_convert_max_chars ?? 40000;
        const provider = settings?.email_auto_convert_provider ?? 'inworld';
        return { convert: characterCount <= maxChars, provider, maxChars };
      });

      if (decision.convert) {
        await step.sendEvent('auto-generate', {
          name: 'episode/generate',
          data: { episodeId, provider: decision.provider },
        });
        return { episodeId, status: 'auto-converting', provider: decision.provider };
      }

      return {
        episodeId,
        status: 'awaiting_confirmation',
        reason: `${characterCount} chars exceeds the ${decision.maxChars} auto-convert ceiling`,
      };
    }

    return { episodeId, status: 'awaiting_confirmation' };
  },
);

// ── Step 2: Generate audio (triggered by user choosing provider) ────────────
export const generateEpisode = inngest.createFunction(
  {
    id: 'generate-episode',
    name: 'Generate Episode',
    retries: 2,
    triggers: [{ event: 'episode/generate' }],
    onFailure: async ({ error, event }: { error: Error; event: FailureEvent }) => {
      const episodeId = event?.data?.event?.data?.episodeId;
      if (episodeId) await markFailed(episodeId, error.message);
    },
  },
  async ({
    event,
    step,
  }: {
    event: { data: { episodeId: string; provider: 'elevenlabs' | 'openai' | 'inworld' } };
    step: import('inngest').GetStepTools<typeof inngest>;
  }) => {
    const { episodeId, provider } = event.data;
    const supabase = createServerSupabase();

    const { episode, settings } = await step.run('fetch-data', async () => {
      const [episodeRes, settingsRes] = await Promise.all([
        supabase.from('episodes').select('*').eq('id', episodeId).single(),
        supabase.from('settings').select('*').eq('id', 'singleton').single(),
      ]);
      if (episodeRes.error) throw new Error(`Episode not found: ${episodeRes.error.message}`);
      if (settingsRes.error) throw new Error(`Settings not found: ${settingsRes.error.message}`);

      if (provider === 'elevenlabs' && !settingsRes.data.elevenlabs_api_key) {
        throw new Error('ElevenLabs API key not configured. Visit /settings to add it.');
      }
      if (provider === 'openai' && !settingsRes.data.openai_api_key) {
        throw new Error('OpenAI API key not configured. Visit /settings to add it.');
      }
      if (provider === 'inworld' && !settingsRes.data.inworld_api_key) {
        throw new Error('Inworld API key not configured. Visit /settings to add it.');
      }

      return { episode: episodeRes.data, settings: settingsRes.data };
    });

    await step.run('mark-processing', async () => {
      await supabase
        .from('episodes')
        .update({
          status: 'processing',
          tts_provider: provider,
          updated_at: new Date().toISOString(),
        })
        .eq('id', episodeId);
    });

    // Build chunk list — returns plain strings + optional voice overrides
    // so the result safely crosses Inngest step boundaries (no Buffers).
    const { chunks, wordCount } = await step.run('prepare-chunks', async () => {
      const content = episode.content as string;
      const maxChars = provider === 'openai' ? 4000 : provider === 'inworld' ? 1900 : 4500;

      if (episode.is_interview) {
        // Parse speaker turns and assign per-speaker voices
        const transcript = parseTranscript(content);
        const chunks: ChunkInfo[] = [];
        let wordCount = 0;

        for (const segment of transcript.segments) {
          const cleanText = preprocessForTTS(segment.text);
          if (!cleanText.trim()) continue;
          wordCount += cleanText.split(/\s+/).length;
          const voice = getInterviewVoice(segment.speakerIndex, provider);
          for (const chunk of chunkText(cleanText, maxChars)) {
            chunks.push({ text: chunk, voice });
          }
        }

        return { chunks, wordCount };
      }

      // Standard (non-interview) mode
      const cleanText = preprocessForTTS(content);
      const chunks: ChunkInfo[] = chunkText(cleanText, maxChars).map((text) => ({ text }));
      return { chunks, wordCount: cleanText.split(/\s+/).length };
    });

    // One Inngest step per chunk — each TTS call is ~3-5s, well within Vercel's
    // 10s limit. Inngest memoizes completed steps on replay so the loop is safe.
    // Buffers can't cross step boundaries (JSON), so each chunk MP3 is written
    // to temporary Supabase storage and combined in the final step.
    for (let i = 0; i < chunks.length; i++) {
      const idx = i;
      await step.run(`generate-chunk-${idx}`, async () => {
        const { text, voice } = chunks[idx];

        const buf =
          provider === 'openai'
            ? await generateSpeechOpenAI(
                text,
                voice ?? (settings.openai_voice as string) ?? 'onyx',
                settings.openai_api_key as string,
              )
            : provider === 'inworld'
              ? await generateSpeechInworld(
                  text,
                  voice ?? (settings.inworld_voice as string) ?? 'Dennis',
                  settings.inworld_api_key as string,
                )
              : await generateSpeech(
                  text,
                  voice ?? (settings.elevenlabs_voice_id as string),
                  settings.elevenlabs_api_key as string,
                );

        const { error } = await supabase.storage
          .from('audio')
          .upload(`${episodeId}-chunk-${idx}.mp3`, buf, {
            contentType: 'audio/mpeg',
            upsert: true,
          });
        if (error) throw new Error(`Chunk ${idx} upload failed: ${error.message}`);
      });
    }

    // Download all chunks in parallel, concatenate, upload final file
    await step.run('combine-and-finalize', async () => {
      const buffers = await Promise.all(
        Array.from({ length: chunks.length }, async (_, i) => {
          const { data, error } = await supabase.storage
            .from('audio')
            .download(`${episodeId}-chunk-${i}.mp3`);
          if (error) throw new Error(`Chunk ${i} download failed: ${error.message}`);
          return Buffer.from(await data.arrayBuffer());
        }),
      );

      const combined = Buffer.concat(buffers);
      const sizeMb = combined.length / (1024 * 1024);
      if (sizeMb > 50) {
        throw new Error(
          `Audio is ${sizeMb.toFixed(0)} MB, over Supabase's 50 MB per-file upload limit. ` +
            'Raise the limit in Supabase → Storage → Settings (Pro plan) or shorten the article.',
        );
      }
      const path = `${episodeId}.mp3`;

      const { error: uploadError } = await supabase.storage
        .from('audio')
        .upload(path, combined, { contentType: 'audio/mpeg', upsert: true });
      if (uploadError) throw new Error(`Final upload failed: ${uploadError.message}`);

      // Clean up temp chunk files (best-effort)
      await supabase.storage
        .from('audio')
        .remove(Array.from({ length: chunks.length }, (_, i) => `${episodeId}-chunk-${i}.mp3`));

      const { data: urlData } = supabase.storage.from('audio').getPublicUrl(path);

      await supabase
        .from('episodes')
        .update({
          audio_path: path,
          audio_url: urlData.publicUrl,
          word_count: wordCount,
          duration_seconds: Math.round((wordCount / 140) * 60),
          status: 'ready',
          updated_at: new Date().toISOString(),
        })
        .eq('id', episodeId);
    });

    return { episodeId, provider, status: 'ready' };
  },
);
